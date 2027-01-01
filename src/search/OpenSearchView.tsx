// The search view (`:search` / `:os`, right-click → "open OpenSearch", docs/tools.md#opensearch): an
// OpenSearch or Elasticsearch cluster in a pod, or the one an app's env points at (Amazon OpenSearch
// Service, Serverless, a Service, another host). Rust finds it and its credentials (search.rs);
// a remote endpoint is opened through a relay pod (asked first: it is a cluster write) or directly.
// Left: indices with health, docs and size. Right: documents (query box or JSON DSL, paging,
// sorting, the document's JSON), the mapping, and a request console. Read-only unless writes are on.
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  Button, EmptyState, Tabs, backend, confirm, contextFlags, engine, flash, LAYERS, objectFacts, toObjRef, usePaneContext, type ViewProps,
} from "../foundation";
import type { BackendError, SearchCandidate, SearchHits, SearchIndexInfo, SearchIndices, SearchMode, SearchRawResponse, SearchSession, SearchTarget } from "../ipc/types";
import { setSearchControls } from "./actions";
import { exposeTraceIndex } from "../views/logs/trace-indices";
import { JsonEditor, type JsonEditorHandle } from "./JsonEditor";
import {
  authLabel, candidateLabel, preferredCandidate, consoleTemplate, defaultMode, filterIndices, formatBytes, formatCount, healthTone, hitsSummary, hitsTsv, isReadRequest, needsAsk, parseConsole,
  providerLabel,
} from "./model";
import "./search.css";

const PAGE = 50;
type Tab = "docs" | "mapping" | "console";
type Phase =
  | { k: "detecting" }
  | { k: "choose" }
  | { k: "connecting"; label: string }
  | { k: "login"; error?: string }
  | { k: "ready" }
  | { k: "failed"; message: string; reason: string };

const errOf = (e: unknown): { message: string; reason: string } => {
  const b = e as Partial<BackendError> | null;
  return { message: b?.message ?? String(e), reason: b?.reason ?? "" };
};

/** What was typed in the console, per pane, so a reopened pane keeps it. */
const drafts = new Map<string, string>();

function engineLabel(s: SearchSession): string {
  const c = s.cluster;
  const name = c.distribution === "serverless" ? "OpenSearch Serverless" : c.distribution === "opensearch" ? "OpenSearch" : "Elasticsearch";
  return c.version ? `${name} ${c.version}` : name;
}

function modeLabel(c: SearchCandidate, m: SearchMode): string {
  if (m === "relay") return "relay pod in the app's namespace";
  if (m === "direct") return "direct from this machine (VPN or public endpoint)";
  return c.route === "cluster" ? "port-forward to a pod behind the Service" : "port-forward to the pod";
}

// ── the documents grid ──────────────────────────────────────────────────────

function HitsGrid({ hits, sort, onSort, selected, onPick, types }: {
  hits: SearchHits;
  sort: { field?: string; desc: boolean };
  onSort(field: string): void;
  selected: string | null;
  onPick(id: string): void;
  types: ReadonlyMap<string, string>;
}) {
  if (!hits.hits.length) return <EmptyState compact>No documents match.</EmptyState>;
  return (
    <div className="os-grid-scroll">
      <table className="os-grid t-mono">
        <thead>
          <tr>
            <th className="os-id">_id</th>
            {hits.columns.map((c) => {
              const t = types.get(c);
              return (
                <th key={c} title={t ? `${c} · ${t}${t === "text" ? " (sort by its .keyword)" : ""}` : c} data-sortable="" onClick={() => onSort(c)}>
                  {c}
                  {sort.field === c && <span className="os-sort">{sort.desc ? "▼" : "▲"}</span>}
                  {t && <span className="os-coltype">{t}</span>}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {hits.hits.map((h) => (
            <tr key={`${h.index}/${h.id}`} aria-selected={selected === `${h.index}/${h.id}`} onClick={() => onPick(`${h.index}/${h.id}`)}>
              <td className="os-id" title={`${h.index}/${h.id}${h.score !== undefined ? ` · score ${h.score}` : ""}`}>{h.id}</td>
              {h.values.map((v, i) => (
                <td key={i} data-null={v === null ? "" : undefined}>{v === null ? "" : v.length > 200 ? `${v.slice(0, 200)}…` : v}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ── the view ────────────────────────────────────────────────────────────────

export default function OpenSearchView({ pane, view, focused }: ViewProps<"opensearch">) {
  const context = usePaneContext(pane);
  const refKey = `${context}/${view.ref.gvr.group}/${view.ref.gvr.resource}/${view.ref.namespace ?? ""}/${view.ref.name}${view.prefer ? `@${view.prefer.host}:${view.prefer.port}` : ""}`;
  const [phase, setPhase] = useState<Phase>({ k: "detecting" });
  const [target, setTarget] = useState<SearchTarget | null>(null);
  const [cand, setCand] = useState<SearchCandidate | null>(null);
  const [mode, setMode] = useState<SearchMode>("auto");
  const [session, setSession] = useState<SearchSession | null>(null);
  const [indices, setIndices] = useState<SearchIndices | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [showSystem, setShowSystem] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("docs");
  const [query, setQuery] = useState("");
  const [applied, setApplied] = useState<{ query: string; dsl?: string }>({ query: "" });
  const [dslMode, setDslMode] = useState(false);
  const [from, setFrom] = useState(0);
  const [sort, setSort] = useState<{ field?: string; desc: boolean }>({ desc: false });
  const [hits, setHits] = useState<SearchHits | null>(null);
  const [hitsError, setHitsError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [doc, setDoc] = useState<string | null>(null);
  const [info, setInfo] = useState<SearchIndexInfo | null>(null);
  const [infoError, setInfoError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [resp, setResp] = useState<SearchRawResponse | null>(null);
  const [respError, setRespError] = useState<{ message: string; reason: string } | null>(null);
  const [running, setRunning] = useState(false);
  const [writes, setWrites] = useState(false);
  const [login, setLogin] = useState({ user: "", password: "" });
  const sessionRef = useRef<SearchSession | null>(null);
  const sessionContext = useRef("");
  /** False once the view is gone: a connection that opens after that is closed at once (its relay pod with it). */
  const mounted = useRef(true);
  const consoleEd = useRef<JsonEditorHandle | null>(null);
  const dslEd = useRef<JsonEditorHandle | null>(null);
  const draftKey = `${pane}/${refKey}`;
  const readOnly = context ? contextFlags(context).readOnly : false;

  // ── connect ──
  const connect = useCallback(
    async (t: SearchTarget, c: SearchCandidate, m: SearchMode, typed?: { user: string; password: string }) => {
      if (!context) return;
      if (needsAsk(c, m)) {
        const flags = contextFlags(context);
        const ok = await confirm({
          tier: 1,
          title: "Start a relay pod",
          body: `The cluster reaches ${c.host} and this machine may not. kns creates a small pod (socat, non-root, no service account, 8 h deadline) in namespace ${t.namespace} that forwards to ${c.host}:${c.port}, port-forwards to it, and deletes it when this view closes. TLS runs end to end to ${c.host}.`,
          facts: [...objectFacts({ kind: "Pod", name: "kns-relay-…", namespace: t.namespace, context, protected: flags.protected }), { label: "target", value: `${c.host}:${c.port}` }],
          confirmLabel: "Start relay",
        });
        if (!ok) return setPhase({ k: "choose" });
      }
      setPhase({ k: "connecting", label: m === "relay" ? `Starting a relay pod in ${t.namespace} to ${c.host}…` : `Connecting to ${c.url}…` });
      try {
        const s = await backend.searchConnect({ ref: toObjRef(view.ref, context), candidate: c.id, mode: m, user: typed?.user || undefined, password: typed ? typed.password : undefined });
        if (!mounted.current) return void backend.searchClose(s.id);
        if (sessionRef.current) void backend.searchClose(sessionRef.current.id);
        sessionRef.current = s;
        sessionContext.current = context;
        setSession(s);
        setIndices(null);
        setPhase({ k: "ready" });
      } catch (e) {
        const err = errOf(e);
        if (err.reason === "SearchAuth") {
          setLogin((l) => ({ user: l.user || typed?.user || c.auth.user || (c.flavor === "elasticsearch" ? "elastic" : "admin"), password: "" }));
          setPhase({ k: "login", error: typed ? err.message : c.auth.kind === "none" ? "the cluster asks for a user and password" : err.message });
          return;
        }
        setPhase({ k: "failed", ...err });
      }
    },
    [context, view.ref],
  );

  useEffect(() => {
    if (!context) return;
    let stopped = false;
    setPhase({ k: "detecting" });
    setTarget(null);
    setSession(null);
    setIndices(null);
    setSelected(null);
    backend
      .searchDetect({ ref: toObjRef(view.ref, context) })
      .then((t) => {
        if (stopped) return;
        setTarget(t);
        // `:datastores` names the endpoint it opened the object for
        const first = preferredCandidate(t.candidates, view.prefer) ?? t.candidates[0];
        if (!first) return setPhase({ k: "failed", message: "no endpoint found", reason: "NoSearch" });
        const m = defaultMode(first, contextFlags(context).readOnly);
        setCand(first);
        setMode(m);
        // a pod or Service in the cluster opens by itself; a remote one is chosen first
        if (t.candidates.length === 1 && first.route !== "remote") void connect(t, first, m);
        else setPhase({ k: "choose" });
      })
      .catch((e) => !stopped && setPhase({ k: "failed", ...errOf(e) }));
    return () => {
      stopped = true;
    };
  }, [refKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // the connection (and its relay pod) goes with the view
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (sessionRef.current) void backend.searchClose(sessionRef.current.id);
      sessionRef.current = null;
    };
  }, []);

  // ── indices ──
  useEffect(() => {
    if (!session) return;
    let stopped = false;
    setListError(null);
    backend
      .searchIndices(session.id)
      .then((r) => {
        if (stopped) return;
        setIndices(r);
        setSelected((cur) => {
          if (cur && (r.indices.some((i) => i.name === cur || i.aliases?.includes(cur)) || r.dataStreams?.includes(cur))) return cur;
          return r.indices.find((i) => !i.system && i.status !== "close")?.name ?? r.indices[0]?.name ?? null;
        });
      })
      .catch((e) => !stopped && setListError(errOf(e).message));
    return () => {
      stopped = true;
    };
  }, [session, tick]);

  // ── the selected index: documents and mapping ──
  useEffect(() => {
    if (!session || !selected || !context || context !== sessionContext.current || phase.k !== "ready") return;
    return exposeTraceIndex({ session: session.id, context, name: session.cluster.name || session.url, index: selected });
  }, [session, selected, context, phase.k]);

  useEffect(() => {
    if (!session || !selected) return;
    let stopped = false;
    setLoading(true);
    setHitsError(null);
    backend
      .searchDocs({ session: session.id, index: selected, query: applied.dsl ? undefined : applied.query || undefined, dsl: applied.dsl, from, size: PAGE, sort: sort.field, desc: sort.desc })
      .then((r) => !stopped && setHits(r))
      .catch((e) => {
        if (stopped) return;
        setHits(null);
        setHitsError(errOf(e).message);
      })
      .finally(() => !stopped && setLoading(false));
    return () => {
      stopped = true;
    };
  }, [session, selected, applied, from, sort, tick]);

  useEffect(() => {
    if (!session || !selected) return setInfo(null);
    let stopped = false;
    setInfoError(null);
    backend
      .searchIndex({ session: session.id, index: selected })
      .then((i) => !stopped && setInfo(i))
      .catch((e) => {
        if (stopped) return;
        setInfo(null);
        setInfoError(errOf(e).message);
      });
    return () => {
      stopped = true;
    };
  }, [session, selected, tick]);

  const pick = (name: string) => {
    if (name === selected) return;
    setSelected(name);
    setFrom(0);
    setSort({ desc: false });
    setDoc(null);
  };

  const runSearch = useCallback(() => {
    setFrom(0);
    setDoc(null);
    if (dslMode) {
      const dsl = dslEd.current?.text().trim() ?? "";
      setApplied({ query: "", dsl: dsl || undefined });
    } else setApplied({ query: query.trim() });
  }, [dslMode, query]);

  // ── console ──
  const send = useCallback(async () => {
    if (!session) return;
    if (tab !== "console") setTab("console");
    const req = parseConsole(consoleEd.current?.text() ?? "");
    if (!req) return flash("write `GET /path` on the first line, the body below", "warn");
    setRunning(true);
    setRespError(null);
    try {
      const prot = context ? contextFlags(context).protected : false;
      const r = await backend.searchRequest({ session: session.id, method: req.method, path: req.path, body: req.body, write: writes, confirmText: writes && prot ? session.confirmName : undefined });
      setResp(r);
      // a write may have changed the indices and documents
      if (writes && !isReadRequest(req.method, req.path)) setTick((t) => t + 1);
    } catch (e) {
      setResp(null);
      setRespError(errOf(e));
    } finally {
      setRunning(false);
    }
  }, [session, tab, writes, context]);

  const toggleWrites = useCallback(async () => {
    if (writes) return setWrites(false);
    if (!context || !session || !target) return;
    const flags = contextFlags(context);
    if (flags.readOnly) return flash(`${context} is read-only: writes to the cluster stay off`, "warn");
    const ok = await confirm({
      tier: flags.protected ? 2 : 1,
      title: "Allow writes to the search cluster",
      body: `Requests in the console of this view may change data (PUT, DELETE, POST to an index, _bulk, _update_by_query, ...) on ${session.confirmName}. Turn it off again with the same button.`,
      facts: [...objectFacts({ kind: "Cluster", name: session.confirmName, namespace: target.namespace, context, protected: flags.protected }), { label: "url", value: session.url }],
      typeToConfirm: flags.protected ? session.confirmName : undefined,
      confirmLabel: "Allow writes",
    });
    if (ok) setWrites(true);
  }, [writes, context, session, target]);

  // the keys (os.run, view.refresh, os.writes) reach the view through these
  const live = useRef({ send, runSearch, toggleWrites, session, running, tab });
  live.current = { send, runSearch, toggleWrites, session, running, tab };
  useEffect(
    () =>
      setSearchControls(pane, {
        run: () => (live.current.tab === "console" ? void live.current.send() : live.current.runSearch()),
        refresh: () => setTick((t) => t + 1),
        toggleWrites: () => void live.current.toggleWrites(),
        canRun: () => (!live.current.session ? "not connected" : live.current.running ? "running" : true),
      }),
    [pane],
  );
  useEffect(() => engine.invalidate(), [session, running, writes, tab]);

  const submitLogin = (e: FormEvent) => {
    e.preventDefault();
    if (!target || !cand) return;
    void connect(target, cand, mode, { user: login.user.trim(), password: login.password });
  };

  const shown = useMemo(() => filterIndices(indices?.indices ?? [], filter, showSystem), [indices, filter, showSystem]);
  const types = useMemo(() => new Map((info?.fields ?? []).map((f) => [f.name, f.type])), [info]);
  const filterLayer = useRef<(() => void) | null>(null);
  const queryLayer = useRef<(() => void) | null>(null);
  const textLayer = (slot: { current: (() => void) | null }) => ({
    onFocus: () => {
      slot.current?.();
      slot.current = engine.pushScope(LAYERS.filterInput);
    },
    onBlur: () => {
      slot.current?.();
      slot.current = null;
    },
  });

  // ── render ──
  if (phase.k === "detecting" || phase.k === "connecting") {
    return (
      <div className="os-view">
        <EmptyState compact>{phase.k === "detecting" ? "Looking for OpenSearch / Elasticsearch in the pod and its env…" : phase.label}</EmptyState>
      </div>
    );
  }
  if (phase.k === "failed") {
    return (
      <div className="os-view">
        <EmptyState
          title={phase.reason === "NoSearch" ? "No search cluster here" : "Could not open the search cluster"}
          actions={
            target && cand ? (
              <>
                <Button variant="primary" onClick={() => void connect(target, cand, mode)}>Try again</Button>
                {cand.route === "remote" && mode === "relay" && <Button onClick={() => { setMode("direct"); void connect(target, cand, "direct"); }}>Connect directly</Button>}
                {cand.route === "remote" && mode === "direct" && !readOnly && <Button onClick={() => { setMode("relay"); void connect(target, cand, "relay"); }}>Use a relay pod</Button>}
                <Button onClick={() => setPhase({ k: "choose" })}>Choose…</Button>
                <Button onClick={() => setPhase({ k: "login" })}>Log in as…</Button>
              </>
            ) : undefined
          }
        >
          {phase.message}
        </EmptyState>
      </div>
    );
  }
  if (phase.k === "choose" && target && cand) {
    return (
      <div className="os-view">
        <div className="os-connect">
          <h2 className="t-title">Open a search cluster</h2>
          <p className="t-body os-muted">
            {target.found === "server" ? `${target.pod} runs ${cand.flavor === "opensearch" ? "OpenSearch" : "Elasticsearch"}` : `${target.namespace}/${target.pod} uses ${target.candidates.length === 1 ? "this cluster" : `${target.candidates.length} clusters`}`}
          </p>
          <div className="os-cands" role="group" aria-label="Endpoints">
            {target.candidates.map((c) => (
              <button
                key={c.id}
                type="button"
                className="os-cand t-ui"
                aria-pressed={c.id === cand.id}
                onClick={() => {
                  setCand(c);
                  setMode(defaultMode(c, readOnly));
                }}
              >
                <span className="os-cand-url t-mono">{c.url}</span>
                <span className="os-muted">
                  {providerLabel(c.provider)}
                  {c.inVpc === true ? " · in a VPC" : c.inVpc === false ? " · public endpoint" : ""} · {authLabel(c.auth)}
                </span>
                {c.keys.length > 0 && <span className="os-muted">from {c.container}: {c.keys.join(", ")}</span>}
              </button>
            ))}
          </div>
          {cand.route === "remote" ? (
            <fieldset className="os-field">
              <legend className="t-label">How to reach it</legend>
              {(["relay", "direct"] as const).map((m) => (
                <label key={m} className="k-radio t-body" title={m === "relay" && readOnly ? `${context} is read-only: kns starts no pods there` : undefined}>
                  <input type="radio" name="os-mode" value={m} checked={mode === m} disabled={m === "relay" && readOnly} onChange={() => setMode(m)} />
                  {modeLabel(cand, m)}
                </label>
              ))}
            </fieldset>
          ) : (
            <p className="t-ui os-muted">{modeLabel(cand, "auto")}</p>
          )}
          {cand.auth.kind === "sigv4" && <p className="t-ui os-muted">Requests are signed with SigV4 ({cand.auth.service}, {cand.auth.region}) using {cand.auth.profile ? `the AWS profile ${cand.auth.profile}` : "your default AWS credentials"} from the AWS CLI.</p>}
          {target.notes && target.notes.length > 0 && <p className="t-ui os-warn">{target.notes.join(" · ")}</p>}
          <div className="os-actions">
            <Button onClick={() => setPhase({ k: "login" })}>Log in as…</Button>
            <Button variant="primary" onClick={() => void connect(target, cand, mode)}>{needsAsk(cand, mode) ? "Start relay and connect" : "Connect"}</Button>
          </div>
        </div>
      </div>
    );
  }
  if (phase.k === "login" && target && cand) {
    return (
      <div className="os-view">
        <form className="os-connect" onSubmit={submitLogin}>
          <h2 className="t-title">Log in to {cand.flavor === "opensearch" ? "OpenSearch" : "Elasticsearch"}</h2>
          <p className="t-body os-muted t-mono">{candidateLabel(cand)}</p>
          {phase.error && <p className="t-body os-error">{phase.error}</p>}
          <label className="os-field">
            <span className="t-label">User</span>
            <input className="t-input" value={login.user} autoFocus spellCheck={false} autoComplete="off" onChange={(e) => setLogin({ ...login, user: e.target.value })} />
          </label>
          <label className="os-field">
            <span className="t-label">Password</span>
            <input className="t-input" type="password" value={login.password} autoComplete="off" onChange={(e) => setLogin({ ...login, password: e.target.value })} />
          </label>
          {cand.auth.kind !== "none" && <p className="t-ui os-muted">Tried: {authLabel(cand.auth)}</p>}
          <div className="os-actions">
            {target.candidates.length > 1 || cand.route === "remote" ? <Button onClick={() => setPhase({ k: "choose" })}>Back</Button> : null}
            <Button variant="primary" type="submit" disabled={!login.user.trim()}>Connect</Button>
          </div>
        </form>
      </div>
    );
  }
  if (!session || !target) return null;

  const sortBy = (field: string) => {
    setFrom(0);
    setSort((s) => (s.field !== field ? { field, desc: false } : s.desc ? { desc: false } : { field, desc: true }));
  };
  const docHit = doc ? hits?.hits.find((h) => `${h.index}/${h.id}` === doc) : undefined;
  const c = session.cluster;

  return (
    <div className="os-view" data-pane-focused={focused || undefined}>
      <div className="os-bar t-ui">
        <span className="os-dot" data-tone={healthTone(c.health)} title={c.health ? `health ${c.health}` : "health unknown"} />
        <span className="os-engine">{engineLabel(session)}</span>
        <span className="os-strong os-where" title={session.url}>{c.name ?? session.url}</span>
        <span className="os-muted os-where" title={`${session.url} · ${session.via}`}>{session.via}</span>
        <span className="os-muted os-where" title={authLabel(session.auth)}>{authLabel(session.auth)}</span>
        {c.nodes !== undefined && <span className="os-muted">{c.nodes} {c.nodes === 1 ? "node" : "nodes"}{c.unassignedShards ? ` · ${c.unassignedShards} unassigned` : ""}</span>}
        <span className="os-spacer" />
        <button type="button" className="os-mode" data-on={writes || undefined} onClick={() => void toggleWrites()} title="os.writes: turn writes on or off for this view">
          {writes ? "writes on" : "read-only"}
        </button>
      </div>
      {target.notes && target.notes.length > 0 && <div className="os-notes t-ui">{target.notes.join(" · ")}</div>}
      <div className="os-body">
        <aside className="os-side">
          <div className="os-side-head">
            <input
              className="os-filter t-input"
              placeholder="filter indices"
              value={filter}
              spellCheck={false}
              onChange={(e) => setFilter(e.target.value)}
              {...textLayer(filterLayer)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setFilter("");
                  (e.target as HTMLInputElement).blur();
                }
              }}
            />
            <button type="button" className="os-toggle t-ui" aria-pressed={showSystem} title="show system and hidden indices (names starting with .)" onClick={() => setShowSystem((v) => !v)}>
              .*
            </button>
          </div>
          <div className="os-list" role="listbox" aria-label="Indices">
            {listError && <div className="os-error os-pad t-ui">{listError}</div>}
            {!indices && !listError && <div className="os-muted os-pad t-ui">loading…</div>}
            {indices && shown.length === 0 && <div className="os-muted os-pad t-ui">{filter ? "no index matches" : "no indices"}</div>}
            {shown.map((i) => (
              <button
                type="button"
                role="option"
                key={i.name}
                className="os-index t-ui"
                aria-selected={selected === i.name}
                data-system={i.system || undefined}
                data-closed={i.status === "close" || undefined}
                onClick={() => pick(i.name)}
                onDoubleClick={() => {
                  consoleEd.current?.set(consoleTemplate(i.name));
                  setTab("console");
                }}
                title={`${i.name}${i.health ? ` · ${i.health}` : ""}${i.status ? ` · ${i.status}` : ""}${i.primaries !== undefined ? ` · ${i.primaries} primary, ${i.replicas ?? 0} replica` : ""}`}
              >
                <span className="os-dot" data-tone={healthTone(i.health)} />
                <span className="os-iname">{i.name}</span>
                <span className="os-count" title={i.docs !== undefined ? `${i.docs.toLocaleString("en-US")} documents` : undefined}>{formatCount(i.docs)}</span>
                {(i.bytes !== undefined || i.aliases?.length || i.dataStream) && (
                  <span className="os-sub">{[formatBytes(i.bytes), i.dataStream ? `stream ${i.dataStream}` : "", i.aliases?.length ? `alias ${i.aliases.join(", ")}` : ""].filter(Boolean).join(" · ")}</span>
                )}
              </button>
            ))}
          </div>
        </aside>
        <section className="os-main">
          <div className="os-tabs">
            <Tabs
              label="Search"
              active={tab}
              onSelect={(id) => setTab(id as Tab)}
              items={[
                { id: "docs", label: selected ?? "documents" },
                { id: "mapping", label: "mapping" },
                { id: "console", label: "console" },
              ]}
            />
          </div>
          {tab === "docs" && (
            <div className="os-pane">
              {!selected && <EmptyState compact>Pick an index on the left.</EmptyState>}
              {selected && (
                <>
                  <div className="os-query t-ui">
                    {!dslMode && (
                      <input
                        className="t-input t-mono"
                        placeholder="query_string: status:paid AND total:>100 — empty shows everything"
                        value={query}
                        spellCheck={false}
                        onChange={(e) => setQuery(e.target.value)}
                        {...textLayer(queryLayer)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") runSearch();
                          if (e.key === "Escape") (e.target as HTMLInputElement).blur();
                        }}
                      />
                    )}
                    {dslMode && <span className="os-muted os-spacer">JSON query DSL (a whole body or one query clause); from, size and the sort below win</span>}
                    <Button variant="tertiary" onClick={() => setDslMode((v) => !v)} title="switch between a query_string box and a JSON body">{dslMode ? "query box" : "JSON"}</Button>
                    <Button variant="primary" action="os.run" onClick={runSearch}>Search</Button>
                  </div>
                  <div className="os-dsl" hidden={!dslMode}>
                    <JsonEditor
                      className="os-fill"
                      initial={'{\n  "query": {\n    "match_all": {}\n  }\n}\n'}
                      hint={'{ "query": { … } } — Mod+Enter searches'}
                      label="Query DSL"
                      handle={dslEd}
                    />
                  </div>
                  {hitsError && <div className="os-error os-pad t-body">{hitsError}</div>}
                  {hits && !hitsError && <HitsGrid hits={hits} sort={sort} onSort={sortBy} selected={doc} onPick={(id) => setDoc((d) => (d === id ? null : id))} types={types} />}
                  <div className="os-pager t-ui">
                    <span className="os-muted">
                      {hits ? hitsSummary(hits, from) : ""}
                      {loading ? " · loading…" : ""}
                    </span>
                    <span className="os-spacer" />
                    {hits && (
                      <Button
                        variant="tertiary"
                        onClick={() => {
                          consoleEd.current?.set(`POST /${selected}/_search\n${hits.request}\n`);
                          setTab("console");
                        }}
                        title="the request behind this page, in the console"
                      >
                        as request
                      </Button>
                    )}
                    <Button variant="tertiary" disabled={from === 0 || loading} onClick={() => setFrom((f) => Math.max(0, f - PAGE))}>‹ prev</Button>
                    <Button variant="tertiary" disabled={!hits || loading || hits.hits.length < PAGE || (hits.total !== undefined && hits.totalExact && from + PAGE >= hits.total)} onClick={() => setFrom((f) => f + PAGE)}>next ›</Button>
                    <Button
                      variant="tertiary"
                      disabled={!hits?.hits.length}
                      onClick={() => hits && void navigator.clipboard?.writeText(hitsTsv(hits)).then(() => flash(`copied ${hits.hits.length} documents`))}
                    >
                      copy
                    </Button>
                  </div>
                  {docHit && (
                    <div className="os-doc">
                      <div className="os-doc-head t-ui">
                        <span className="os-strong">{docHit.id}</span>
                        <span className="os-muted">{docHit.index}{docHit.score !== undefined ? ` · score ${docHit.score}` : ""}</span>
                        <span className="os-spacer" />
                        <Button variant="tertiary" onClick={() => void navigator.clipboard?.writeText(docHit.source).then(() => flash("copied"))}>copy</Button>
                        <Button variant="tertiary" onClick={() => setDoc(null)}>close</Button>
                      </div>
                      <pre className="os-json t-mono">{docHit.source}</pre>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
          {tab === "mapping" && (
            <div className="os-pane">
              {!selected && <EmptyState compact>Pick an index on the left.</EmptyState>}
              {selected && infoError && <div className="os-error os-pad t-body">{infoError}</div>}
              {selected && !info && !infoError && <div className="os-muted os-pad t-ui">loading…</div>}
              {selected && info && (
                <div className="os-mapping">
                  <div className="os-facts t-ui os-muted">
                    {info.shards !== undefined && <span>{info.shards} {info.shards === 1 ? "shard" : "shards"}</span>}
                    {info.replicas !== undefined && <span>{info.replicas} {info.replicas === 1 ? "replica" : "replicas"}</span>}
                    {info.created && <span>created {info.created.slice(0, 10)}</span>}
                    <span>{info.fields.length} fields</span>
                  </div>
                  <table className="os-grid t-mono">
                    <thead>
                      <tr>
                        <th>field</th>
                        <th>type</th>
                      </tr>
                    </thead>
                    <tbody>
                      {info.fields.map((f) => (
                        <tr key={f.name}>
                          <td className="os-strong">{f.name}</td>
                          <td>{f.type}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <div className="os-section t-label">mapping</div>
                  <pre className="os-json t-mono">{info.mapping}</pre>
                  <div className="os-section t-label">settings</div>
                  <pre className="os-json t-mono">{info.settings}</pre>
                </div>
              )}
            </div>
          )}
          <div className="os-pane os-console" hidden={tab !== "console"}>
            <JsonEditor
              initial={drafts.get(draftKey) ?? consoleTemplate(selected)}
              hint="GET /_cat/indices?v — the body below the first line; Mod+Enter sends"
              label="Request"
              onChange={(t) => drafts.set(draftKey, t)}
              handle={consoleEd}
            />
            <div className="os-runbar t-ui">
              <Button variant="primary" action="os.run" disabled={running} onClick={() => void send()}>{running ? "sending…" : "Send"}</Button>
              <span className="os-muted">{writes ? "writes on: any request is sent" : "read-only: GET, and POST to _search, _count, _msearch, _mget, _sql…"}</span>
              <span className="os-spacer" />
              {resp && (
                <span className="os-status" data-tone={resp.status < 400 ? "ok" : "error"}>
                  {resp.status} · {resp.elapsedMs} ms{resp.truncated ? " · cut" : ""}
                </span>
              )}
            </div>
            {respError && (
              <div className="os-error os-pad t-body">
                {respError.message}
                {respError.reason === "SearchReadOnly" && (
                  <>
                    {" "}
                    <Button variant="tertiary" onClick={() => void toggleWrites()}>turn writes on</Button>
                  </>
                )}
              </div>
            )}
            {resp && <pre className="os-json t-mono">{resp.body || "(empty body)"}</pre>}
          </div>
        </section>
      </div>
    </div>
  );
}
