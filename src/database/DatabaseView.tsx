// The database view (`:db`, right-click → "open database", docs/tools.md#database): a Postgres or
// MySQL/MariaDB server in a pod, or a database an app's env names (Aurora, RDS, RDS Proxy, another
// host, a Service). Rust finds the server and its credentials (database.rs), the view tries them in
// order and asks for a user and password only when none works. A database outside the pod is
// opened the way the human picks: a relay pod in the app's namespace (asked first: it is a cluster
// write; not offered in a read-only context), straight from this machine, or a port-forward. Left: schemas and
// tables. Right: the table's rows page by page (click a header to sort), its columns and indexes,
// and a SQL editor. Read-only unless writes are turned on for this connection.
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  Button, EmptyState, Tabs, backend, confirm, contextFlags, engine, flash, LAYERS, objectFacts, toObjRef, usePaneContext, type ViewProps,
} from "../foundation";
import type { BackendError, DbCredential, DbResult, DbSchema, DbSession, DbTableInfo, DbTarget, DbVia } from "../ipc/types";
import { connectionEffect, endpointRole } from "./endpoint";
import { setDatabaseControls } from "./actions";
import {
  allTargets, approxRows, credentialLabel, defaultVia, filterTree, hostPort, preferredTarget, resultSummary, routeLabel, selectSql, targetKey, targetLabel, toTsv, viaLabel,
} from "./model";
import { SqlEditor, type SqlEditorHandle } from "./SqlEditor";
import "./database.css";

const PAGE = 100;
type Tab = "data" | "structure" | "sql";
type Phase =
  | { k: "detecting" }
  | { k: "choose" }
  | { k: "connecting"; user: string; via?: DbVia }
  | { k: "login"; error?: string }
  | { k: "ready" }
  | { k: "failed"; message: string; reason: string };

const errOf = (e: unknown): { message: string; reason: string } => {
  const b = e as Partial<BackendError> | null;
  return { message: b?.message ?? String(e), reason: b?.reason ?? "" };
};

/** What was typed in the SQL tab, per pane, so a pane that is reopened keeps it. */
const drafts = new Map<string, string>();

function engineLabel(s: DbSession): string {
  const v = s.serverVersion.split(" ")[0] ?? "";
  if (/mariadb/i.test(s.serverVersion)) return `MariaDB ${v.replace(/-.*$/, "")}`;
  return s.engine === "postgres" ? `PostgreSQL ${v}` : `MySQL ${v.replace(/-.*$/, "")}`;
}

// ── the result grid ─────────────────────────────────────────────────────────

function ResultGrid({ result, sort, onSort, onCell, offset = 0 }: {
  result: DbResult;
  sort?: { column?: string; desc: boolean };
  onSort?: (column: string) => void;
  onCell(value: string | null, column: string): void;
  offset?: number;
}) {
  if (!result.columns.length) return null;
  return (
    <div className="db-grid-scroll">
      <table className="db-grid t-mono">
        <thead>
          <tr>
            <th className="db-rownum" />
            {result.columns.map((c, i) => (
              <th key={i} title={c.type ? `${c.name} · ${c.type}` : c.name} data-sortable={onSort ? "" : undefined} onClick={onSort ? () => onSort(c.name) : undefined}>
                <span className="db-colname">{c.name}</span>
                {sort?.column === c.name && <span className="db-sort">{sort.desc ? "▼" : "▲"}</span>}
                {c.type && <span className="db-coltype">{c.type}</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {result.rows.map((row, r) => (
            <tr key={r}>
              <td className="db-rownum">{offset + r + 1}</td>
              {row.map((v, i) => (
                <td key={i} data-null={v === null ? "" : undefined} onClick={() => onCell(v, result.columns[i]?.name ?? "")}>
                  {v === null ? "NULL" : v.length > 200 ? `${v.slice(0, 200)}…` : v}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ── the view ────────────────────────────────────────────────────────────────

export default function DatabaseView({ pane, view, focused }: ViewProps<"database">) {
  const context = usePaneContext(pane);
  const refKey = `${context}/${view.ref.gvr.group}/${view.ref.gvr.resource}/${view.ref.namespace ?? ""}/${view.ref.name}${view.prefer ? `@${view.prefer.host}:${view.prefer.port}` : ""}`;
  const [phase, setPhase] = useState<Phase>({ k: "detecting" });
  /** everything behind the object (`others` included) */
  const [detected, setDetected] = useState<DbTarget | null>(null);
  /** the one opened or about to be */
  const [target, setTarget] = useState<DbTarget | null>(null);
  const [via, setVia] = useState<DbVia | undefined>(undefined);
  /** targets whose relay pod the human allowed in this view */
  const relayOk = useRef(new Set<string>());
  const [session, setSession] = useState<DbSession | null>(null);
  const [schema, setSchema] = useState<DbSchema | null>(null);
  const [filter, setFilter] = useState("");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<{ schema: string; table: string } | null>(null);
  const [tab, setTab] = useState<Tab>("data");
  const [offset, setOffset] = useState(0);
  const [sort, setSort] = useState<{ column?: string; desc: boolean }>({ desc: false });
  const [data, setData] = useState<DbResult | null>(null);
  const [dataError, setDataError] = useState<string | null>(null);
  const [info, setInfo] = useState<DbTableInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const [sqlResult, setSqlResult] = useState<DbResult | null>(null);
  const [sqlError, setSqlError] = useState<{ message: string; reason: string } | null>(null);
  const [running, setRunning] = useState(false);
  const [writes, setWrites] = useState(false);
  const [cell, setCell] = useState<{ value: string | null; column: string } | null>(null);
  // passwordKey: an env password with no user (DbTarget.envPasswords) instead of a typed one; "" = typed
  const [login, setLogin] = useState({ user: "", password: "", database: "", passwordKey: "" });
  const sessionRef = useRef<DbSession | null>(null);
  /** False once the view is gone: a connection that opens after that is closed at once (its relay pod with it). */
  const mounted = useRef(true);
  const editor = useRef<SqlEditorHandle | null>(null);
  const draftKey = `${pane}/${refKey}`;

  // ── connect ──
  const open = useCallback(
    async (t: DbTarget, creds: readonly (DbCredential & { password?: string; passwordKey?: string })[], how?: DbVia) => {
      if (!context) return;
      // a relay pod is a cluster write: asked once per target in this view
      if (t.external && how === "relay" && !relayOk.current.has(targetKey(t))) {
        const flags = contextFlags(context);
        if (flags.readOnly) {
          setPhase({ k: "choose" });
          return flash(`${context} is read-only: kns does not start a relay pod there`, "warn");
        }
        const ok = await confirm({
          tier: 1,
          title: "Start a relay pod",
          body:
            `kns starts a small pod (socat, non-root, ends itself after 8 hours) in ${t.namespace} that forwards to ${hostPort(t.external.host, t.port)}, ` +
            "and deletes it when the connection closes. It does not carry the app's labels or service account: a NetworkPolicy or security group may block it.",
          facts: [...objectFacts({ kind: "Pod", name: "kns-relay-…", namespace: t.namespace, context, protected: flags.protected }), { label: "target", value: hostPort(t.external.host, t.port) }],
          confirmLabel: "Start relay pod",
        });
        if (!ok) return setPhase({ k: "choose" });
        relayOk.current.add(targetKey(t));
      }
      // the pod the server or the app's env is in; an ExternalName Service has none
      const ref = t.pod ? { context, gvr: { group: "", version: "v1", resource: "pods" }, namespace: t.namespace, name: t.pod } : toObjRef(view.ref, context);
      let lastAuth: string | undefined;
      for (const c of creds) {
        setPhase({ k: "connecting", user: c.user, via: how });
        try {
          const s = await backend.dbConnect({
            ref, engine: t.engine, container: t.container, port: t.port, user: c.user, password: c.password, passwordKey: c.password === undefined ? c.passwordKey : undefined,
            database: c.database || undefined,
            external: t.external && how ? { host: t.external.host, via: how, engineGuessed: t.external.engineGuessed || undefined } : undefined,
          });
          if (!mounted.current) return void backend.dbClose(s.id);
          if (sessionRef.current) void backend.dbClose(sessionRef.current.id);
          setWrites(false);
          sessionRef.current = s;
          setSession(s);
          setPhase({ k: "ready" });
          return;
        } catch (e) {
          const err = errOf(e);
          if (err.reason === "DbAuth") {
            lastAuth = err.message;
            continue;
          }
          setPhase({ k: "failed", ...err });
          return;
        }
      }
      // no user in the env: the human types one; the password can still come from the env
      const envPw = t.envPasswords?.[0]?.key ?? "";
      const guessUser = t.external?.engineGuessed || envPw ? "" : t.engine === "postgres" ? "postgres" : "root";
      setLogin((l) => ({ user: l.user || creds[0]?.user || guessUser, password: "", database: l.database || creds[0]?.database || "", passwordKey: t.envPasswords?.some((p) => p.key === l.passwordKey) ? l.passwordKey : envPw }));
      setPhase({
        k: "login",
        error: lastAuth ?? (creds.length ? undefined : envPw ? "the env names no user for this database: type the user" : "no credentials found: type a user and password"),
      });
    },
    [context, view.ref],
  );

  /** Opens a target: a server in a pod or a port-forward right away, a relay or a direct connection after the human picked it. */
  const pick = useCallback(
    (t: DbTarget, ask: boolean) => {
      const how = t.external ? defaultVia(t.external, context ? contextFlags(context).readOnly : false) : undefined;
      setWrites(false);
      setTarget(t);
      setVia(how);
      if (sessionRef.current) {
        void backend.dbClose(sessionRef.current.id);
        sessionRef.current = null;
        setSession(null);
        setSchema(null);
        setSelected(null);
      }
      if (!t.external || how === "service" || how === "pod" || (!ask && how && relayOk.current.has(targetKey(t)))) void open(t, t.credentials, how);
      else setPhase({ k: "choose" });
    },
    [context, open],
  );

  useEffect(() => {
    if (!context) return;
    let stopped = false;
    setPhase({ k: "detecting" });
    setDetected(null);
    setTarget(null);
    setSession(null);
    setSchema(null);
    setSelected(null);
    backend
      .dbDetect({ ref: toObjRef(view.ref, context) })
      .then((t) => {
        if (stopped) return;
        setDetected(t);
        // `:datastores` names the endpoint it opened the object for
        pick(preferredTarget(allTargets(t), view.prefer) ?? allTargets(t)[0], true);
      })
      .catch((e) => !stopped && setPhase({ k: "failed", ...errOf(e) }));
    return () => {
      stopped = true;
    };
  }, [refKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // the connection goes with the view
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (sessionRef.current) void backend.dbClose(sessionRef.current.id);
      sessionRef.current = null;
    };
  }, []);

  // ── the tables ──
  useEffect(() => {
    if (!session) return;
    let stopped = false;
    backend
      .dbSchema(session.id)
      .then((s) => {
        if (stopped) return;
        setSchema(s);
        // open the first table of the app's schema
        setSelected((cur) => {
          if (cur && s.schemas.some((x) => x.name === cur.schema && x.tables.some((t) => t.name === cur.table))) return cur;
          const home = s.schemas.find((x) => x.name === "public" || x.name === session.database) ?? s.schemas.find((x) => x.tables.length);
          const t = home?.tables[0];
          return home && t ? { schema: home.name, table: t.name } : null;
        });
      })
      .catch((e) => !stopped && setDataError(errOf(e).message));
    return () => {
      stopped = true;
    };
  }, [session, tick]);

  // ── the selected table: rows and structure ──
  useEffect(() => {
    if (!session || !selected) return;
    let stopped = false;
    setLoading(true);
    setDataError(null);
    backend
      .dbRows({ session: session.id, schema: selected.schema, table: selected.table, offset, limit: PAGE, orderBy: sort.column, desc: sort.desc })
      .then((r) => !stopped && setData(r))
      .catch((e) => {
        if (stopped) return;
        setData(null);
        setDataError(errOf(e).message);
      })
      .finally(() => !stopped && setLoading(false));
    return () => {
      stopped = true;
    };
  }, [session, selected, offset, sort, tick]);

  useEffect(() => {
    if (!session || !selected) return setInfo(null);
    let stopped = false;
    backend
      .dbTable({ session: session.id, schema: selected.schema, table: selected.table })
      .then((i) => !stopped && setInfo(i))
      .catch(() => !stopped && setInfo(null));
    return () => {
      stopped = true;
    };
  }, [session, selected, tick]);

  const pickTable = (schemaName: string, table: string) => {
    setSelected({ schema: schemaName, table });
    setOffset(0);
    setSort({ desc: false });
    setCell(null);
    if (tab === "sql" && session && !editor.current?.text().trim()) editor.current?.set(selectSql(session.engine, schemaName, table));
  };

  const switchDb = async (db: string) => {
    if (!session || db === session.database) return;
    try {
      const s = await backend.dbUse(session.id, db);
      setWrites(false);
      setSession(s);
      sessionRef.current = s;
      setSelected(null);
    } catch (e) {
      flash(errOf(e).message, "warn");
    }
  };

  // ── SQL ──
  const runSql = useCallback(async () => {
    if (!session) return;
    if (tab !== "sql") setTab("sql");
    const stmt = editor.current?.statement() ?? "";
    if (!stmt) return flash("no statement to run", "warn");
    setRunning(true);
    setSqlError(null);
    try {
      const prot = context ? contextFlags(context).protected : false;
      const r = await backend.dbQuery({ session: session.id, sql: stmt, write: writes, confirmText: writes && prot ? session.database : undefined });
      setSqlResult(r);
      // a write may have changed what the tree and the data tab show
      if (writes && !r.columns.length) setTick((t) => t + 1);
    } catch (e) {
      setSqlResult(null);
      setSqlError(errOf(e));
    } finally {
      setRunning(false);
    }
  }, [session, tab, writes, context]);

  const toggleWrites = useCallback(async () => {
    if (writes) return setWrites(false);
    if (!context || !session || !target) return;
    const flags = contextFlags(context);
    if (flags.readOnly) return flash(`${context} is read-only: writes to the database stay off`, "warn");
    const ok = await confirm({
      tier: flags.protected ? 2 : 1,
      title: "Allow writes to the database",
      body: `SQL statements on this connection can commit changes as ${session.user} in ${session.database || "the server"}. Server permissions still apply.${target.external?.provider === "auroraReader" ? " A reader endpoint may reject writes." : ""} Switching connections turns writes off.`,
      facts: target.external
        ? [{ label: "database", value: `${target.external.label} · ${hostPort(target.external.host, target.port)}` }, ...objectFacts({ kind: "Pod", name: target.pod || "(none)", namespace: target.namespace, context, protected: flags.protected }).slice(2)]
        : objectFacts({ kind: "Pod", name: target.pod, namespace: target.namespace, context, protected: flags.protected }),
      typeToConfirm: flags.protected ? session.database : undefined,
      confirmLabel: "Allow writes",
    });
    if (ok && sessionRef.current === session) setWrites(true);
  }, [writes, context, session, target]);

  // the keys (db.run, db.refresh, db.writes) reach the view through these
  const live = useRef({ runSql, toggleWrites, session, running });
  live.current = { runSql, toggleWrites, session, running };
  useEffect(
    () =>
      setDatabaseControls(pane, {
        run: () => void live.current.runSql(),
        refresh: () => setTick((t) => t + 1),
        toggleWrites: () => void live.current.toggleWrites(),
        canRun: () => (!live.current.session ? "not connected" : live.current.running ? "running" : true),
      }),
    [pane],
  );
  useEffect(() => engine.invalidate(), [session, running, writes]);

  const submitLogin = (e: FormEvent) => {
    e.preventDefault();
    if (!target) return;
    const fromEnv = login.passwordKey && target.envPasswords?.some((p) => p.key === login.passwordKey) ? login.passwordKey : undefined;
    void open(target, [{ user: login.user.trim(), password: fromEnv ? undefined : login.password, passwordKey: fromEnv, database: login.database.trim() || undefined }], via);
  };

  const tree = useMemo(() => filterTree(schema?.schemas ?? [], filter), [schema, filter]);
  const filterLayer = useRef<(() => void) | null>(null);

  // ── render ──
  if (phase.k === "detecting" || phase.k === "connecting") {
    return (
      <div className="db-view">
        <EmptyState compact>
          {phase.k === "detecting"
            ? "Looking for a database…"
            : phase.via === "relay" && target
              ? `Starting a relay pod in ${target.namespace} and connecting as ${phase.user}… (pulling its image can take a minute)`
              : `Connecting as ${phase.user}${phase.via ? ` (${viaLabel(phase.via)})` : ""}…`}
        </EmptyState>
      </div>
    );
  }
  if (phase.k === "choose" && target?.external && detected) {
    const ext = target.external;
    const readOnly = context ? contextFlags(context).readOnly : false;
    const choices = allTargets(detected);
    const explain: Record<DbVia, string> = {
      relay: `kns starts a short-lived pod in ${target.namespace} that forwards to the database, and deletes it when the connection closes. Works for endpoints only the cluster reaches (a private VPC). It is a cluster write: kns asks first.`,
      direct: "Connect from this machine: needs a VPN into the database's network, or a public endpoint.",
      service: `A port-forward to a pod behind the Service ${ext.service ?? ext.host}: no pod is created.`,
      pod: `A port-forward to ${target.pod}: the database runs next to the app in its pod.`,
    };
    return (
      <div className="db-view">
        <div className="db-login db-choose">
          <h2 className="t-title">Open {ext.label}</h2>
          <p className="t-body db-muted">
            {target.pod ? `The env of ${target.pod} · ${target.container} names it` : `The Service ${ext.service ?? ""} points at it`}
            {ext.keys.length > 0 ? ` (${ext.keys.join(", ")})` : ""}.
          </p>
          {choices.length > 1 && (
            <div className="db-field" role="radiogroup" aria-label="Database">
              <span className="t-label">Database</span>
              {choices.map((c) => (
                <label key={targetKey(c)} className="db-radio t-ui">
                  <input type="radio" name="db-target" checked={targetKey(c) === targetKey(target)} onChange={() => pick(c, true)} />
                  <span>{targetLabel(c)}</span>
                </label>
              ))}
            </div>
          )}
          <p className="t-mono db-strong db-host">
            {hostPort(ext.host, target.port)}
            {ext.region ? <span className="db-muted"> · {ext.region}</span> : null}
            {ext.service && target.pod ? <span className="db-muted"> · Service {ext.service}</span> : null}
          </p>
          <div className="db-field" role="radiogroup" aria-label="How to connect">
            <span className="t-label">How to connect</span>
            {ext.via.map((v) => {
              const off = v === "relay" && readOnly;
              return (
                <label key={v} className="db-radio t-ui" data-disabled={off || undefined}>
                  <input type="radio" name="db-via" disabled={off} checked={via === v} onChange={() => setVia(v)} />
                  <span>
                    <span className="db-strong">{viaLabel(v)}</span>
                    <span className="db-muted"> · {off ? `${context} is read-only in kns settings: kns does not create a relay pod there. Connect directly (VPN or a public endpoint).` : explain[v]}</span>
                  </span>
                </label>
              );
            })}
          </div>
          <div className="db-impact t-ui" role="status">
            {endpointRole(ext.provider) && <span>Endpoint · {endpointRole(ext.provider)}</span>}
            <span>SQL client · read-only</span>
            <span className={via === "relay" ? "db-warn" : undefined}>{connectionEffect(via, target.namespace)}</span>
          </div>
          {(target.notes?.length ?? 0) > 0 && <p className="t-ui db-warn">{target.notes?.join(" · ")}</p>}
          {target.credentials.length > 0 && <p className="t-ui db-muted">As {target.credentials.map(credentialLabel).join("; ")}</p>}
          <div className="db-login-actions">
            <Button variant="primary" disabled={!via} onClick={() => target && via && void open(target, target.credentials, via)}>
              {via === "relay" ? "Start relay pod and connect" : "Connect"}
            </Button>
          </div>
        </div>
      </div>
    );
  }
  if (phase.k === "failed") {
    return (
      <div className="db-view">
        <EmptyState
          title={phase.reason === "NoDatabase" ? "No database here" : "Could not open the database"}
          actions={
            target ? (
              <>
                <Button variant="primary" onClick={() => void open(target, target.credentials, via)}>Try again</Button>
                <Button onClick={() => setPhase({ k: "login" })}>Log in as…</Button>
                {target.external && (detected?.others?.length || target.external.via.length > 1) ? <Button onClick={() => setPhase({ k: "choose" })}>Another way…</Button> : null}
              </>
            ) : undefined
          }
        >
          {phase.message}
        </EmptyState>
      </div>
    );
  }
  if (phase.k === "login" && target) {
    return (
      <div className="db-view">
        <form className="db-login" onSubmit={submitLogin}>
          <h2 className="t-title">Log in to {target.external?.engineGuessed ? "the database" : target.engine === "postgres" ? "PostgreSQL" : "MySQL"}</h2>
          <p className="t-body db-muted">
            {target.external
              ? `${target.external.label} · ${hostPort(target.external.host, target.port)}${via ? ` · ${viaLabel(via)}` : ""}`
              : `${target.namespace}/${target.pod} · ${target.container} · port ${target.port}`}
          </p>
          {phase.error && <p className="t-body db-error">{phase.error}</p>}
          <label className="db-field">
            <span className="t-label">User</span>
            <input className="t-input" value={login.user} autoFocus spellCheck={false} autoComplete="off" placeholder="the database user" onChange={(e) => setLogin({ ...login, user: e.target.value })} />
          </label>
          {(target.envPasswords?.length ?? 0) > 0 && (
            <label className="db-field">
              <span className="t-label">Password from</span>
              <select className="t-input" value={login.passwordKey} onChange={(e) => setLogin({ ...login, passwordKey: e.target.value })}>
                {target.envPasswords!.map((p) => (
                  <option key={p.key} value={p.key} title={p.from}>{p.from}</option>
                ))}
                <option value="">typed below</option>
              </select>
            </label>
          )}
          {!login.passwordKey && (
            <label className="db-field">
              <span className="t-label">Password</span>
              <input className="t-input" type="password" value={login.password} autoComplete="off" onChange={(e) => setLogin({ ...login, password: e.target.value })} />
            </label>
          )}
          <label className="db-field">
            <span className="t-label">Database</span>
            <input className="t-input" value={login.database} spellCheck={false} autoComplete="off" placeholder="default" onChange={(e) => setLogin({ ...login, database: e.target.value })} />
          </label>
          {target.credentials.length > 0 && (
            <p className="t-ui db-muted">Tried: {target.credentials.map(credentialLabel).join("; ")}</p>
          )}
          <div className="db-login-actions">
            <Button variant="primary" type="submit" disabled={!login.user.trim()}>Connect</Button>
          </div>
        </form>
      </div>
    );
  }
  if (!session || !target) return null;

  const sortBy = (column: string) => {
    setOffset(0);
    setSort((s) => (s.column !== column ? { column, desc: false } : s.desc ? { desc: false } : { column, desc: true }));
  };

  return (
    <div className="db-view" data-pane-focused={focused || undefined}>
      <div className="db-bar t-ui">
        {target.external && endpointRole(target.external.provider) && <span className="db-role">{endpointRole(target.external.provider)}</span>}
        <button type="button" className="db-mode" data-on={writes || undefined} aria-pressed={writes} onClick={() => void toggleWrites()} title="Allow or block SQL writes for this connection">
          SQL · {writes ? "writes on" : "read-only"}
        </button>
        {session.relay && <span className="db-relay" title={routeLabel(session)}>Relay pod</span>}
        <span className="db-engine">{engineLabel(session)}</span>
        {target.external ? (
          <>
            {/* the database picker below already names the provider */}
            {!(detected && allTargets(detected).length > 1) && <span className="db-provider" data-provider={target.external.provider} title={target.external.region ? `${target.external.label} in ${target.external.region}` : target.external.label}>
              {target.external.label}
            </span>}
            <span
              className="db-muted db-where"
              title={`${hostPort(target.external.host, target.port)} · from the env of ${target.pod || target.external.service || ""}${target.external.keys.length ? ` (${target.external.keys.join(", ")})` : ""}`}
            >
              {hostPort(target.external.host, target.port)}
              {routeLabel(session) ? ` · ${routeLabel(session)}` : ""}
            </span>
          </>
        ) : (
          <span className="db-muted db-where" title={`${target.image}`}>
            {target.namespace}/{target.pod} · {target.container}
          </span>
        )}
        {detected && allTargets(detected).length > 1 && (
          <select className="db-select" title="Database" value={targetKey(target)} onChange={(e) => {
            const t = allTargets(detected).find((x) => targetKey(x) === e.target.value);
            if (t) pick(t, false);
          }}>
            {allTargets(detected).map((t) => (
              <option key={targetKey(t)} value={targetKey(t)}>{targetLabel(t)}</option>
            ))}
          </select>
        )}
        {target.credentials.length > 1 ? (
          <select
            className="db-select"
            title="Connect as"
            value={session.user}
            onChange={(e) => {
              const c = target.credentials.find((x) => x.user === e.target.value);
              if (c) void open(target, [c], via);
            }}
          >
            {target.credentials.map((c) => (
              <option key={`${c.user}/${c.from ?? ""}`} value={c.user}>{credentialLabel(c)}</option>
            ))}
          </select>
        ) : (
          <span className="db-muted" title={target.credentials[0]?.from ?? "no password"}>as {session.user}</span>
        )}
        {session.engine === "postgres" && session.databases.length > 0 && (
          <select className="db-select" title="Database" value={session.database} onChange={(e) => void switchDb(e.target.value)}>
            {!session.databases.includes(session.database) && <option value={session.database}>{session.database}</option>}
            {session.databases.map((d) => (
              <option key={d} value={d}>{d}</option>
            ))}
          </select>
        )}
      </div>
      {target.notes && target.notes.length > 0 && (
        <div className="db-notes t-ui">{target.notes.join(" · ")}</div>
      )}
      <div className="db-body">
        <aside className="db-side">
          <input
            className="db-filter t-input"
            placeholder="filter tables"
            value={filter}
            spellCheck={false}
            onChange={(e) => setFilter(e.target.value)}
            onFocus={() => {
              filterLayer.current?.();
              filterLayer.current = engine.pushScope(LAYERS.filterInput);
            }}
            onBlur={() => {
              filterLayer.current?.();
              filterLayer.current = null;
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setFilter("");
                (e.target as HTMLInputElement).blur();
              }
            }}
          />
          <div className="db-tree" role="tree" aria-label="Tables">
            {!schema && <div className="db-muted db-pad t-ui">loading…</div>}
            {schema && tree.length === 0 && <div className="db-muted db-pad t-ui">{filter ? "no table matches" : "no tables"}</div>}
            {tree.map((s) => {
              const closed = collapsed.has(s.name) && !filter;
              return (
                <div key={s.name} role="group">
                  <button
                    type="button"
                    className="db-schema t-ui"
                    aria-expanded={!closed}
                    onClick={() =>
                      setCollapsed((c) => {
                        const n = new Set(c);
                        if (n.has(s.name)) n.delete(s.name);
                        else n.add(s.name);
                        return n;
                      })
                    }
                  >
                    <span className="db-caret">{closed ? "›" : "⌄"}</span>
                    {s.name}
                    <span className="db-count">{s.tables.length}</span>
                  </button>
                  {!closed &&
                    s.tables.map((t) => (
                      <button
                        type="button"
                        role="treeitem"
                        key={t.name}
                        className="db-table t-ui"
                        aria-selected={selected?.schema === s.name && selected.table === t.name}
                        onClick={() => pickTable(s.name, t.name)}
                        onDoubleClick={() => {
                          editor.current?.set(selectSql(session.engine, s.name, t.name));
                          setTab("sql");
                        }}
                        title={`${s.name}.${t.name} (${t.kind})`}
                      >
                        <span className="db-tname">{t.name}</span>
                        <span className="db-count">{t.kind === "table" || t.kind === "partitioned" ? approxRows(t.rows) : t.kind}</span>
                      </button>
                    ))}
                </div>
              );
            })}
          </div>
        </aside>
        <section className="db-main">
          <div className="db-tabs">
            <Tabs
              label="Database"
              active={tab}
              onSelect={(id) => setTab(id as Tab)}
              items={[
                { id: "data", label: selected ? `${selected.table}` : "data" },
                { id: "structure", label: "structure" },
                { id: "sql", label: "SQL" },
              ]}
            />
          </div>
          {tab === "data" && (
            <div className="db-pane">
              {!selected && <EmptyState compact>Pick a table on the left.</EmptyState>}
              {selected && dataError && <div className="db-error db-pad t-body">{dataError}</div>}
              {selected && data && <ResultGrid result={data} sort={sort} onSort={sortBy} offset={offset} onCell={(value, column) => setCell({ value, column })} />}
              {selected && (
                <div className="db-pager t-ui">
                  <span className="db-muted">
                    {selected.schema}.{selected.table}
                    {data ? ` · rows ${data.rows.length ? offset + 1 : 0}–${offset + data.rows.length}${data.truncated ? "+" : ""}` : ""}
                    {loading ? " · loading…" : ""}
                  </span>
                  <span className="db-spacer" />
                  <Button variant="tertiary" disabled={offset === 0 || loading} onClick={() => setOffset((o) => Math.max(0, o - PAGE))}>‹ prev</Button>
                  <Button variant="tertiary" disabled={!data?.truncated || loading} onClick={() => setOffset((o) => o + PAGE)}>next ›</Button>
                  <Button
                    variant="tertiary"
                    disabled={!data}
                    onClick={() => {
                      if (!data) return;
                      void navigator.clipboard?.writeText(toTsv(data)).then(() => flash(`copied ${data.rows.length} rows`));
                    }}
                  >
                    copy
                  </Button>
                </div>
              )}
            </div>
          )}
          {tab === "structure" && (
            <div className="db-pane db-structure">
              {!selected && <EmptyState compact>Pick a table on the left.</EmptyState>}
              {selected && !info && <div className="db-muted db-pad t-ui">loading…</div>}
              {selected && info && (
                <div className="db-grid-scroll">
                  <table className="db-grid t-mono">
                    <thead>
                      <tr>
                        <th>column</th>
                        <th>type</th>
                        <th>null</th>
                        <th>default</th>
                        <th>key</th>
                      </tr>
                    </thead>
                    <tbody>
                      {info.columns.map((c) => (
                        <tr key={c.name}>
                          <td className="db-strong">{c.name}</td>
                          <td>{c.type}</td>
                          <td>{c.nullable ? "yes" : "no"}</td>
                          <td data-null={c.default === undefined ? "" : undefined}>{c.default ?? ""}</td>
                          <td>{c.primaryKey ? "PK" : ""}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {info.indexes.length > 0 && (
                    <>
                      <div className="db-section t-label">indexes</div>
                      {info.indexes.map((i) => (
                        <div key={i.name} className="db-index t-mono">
                          <span className="db-strong">{i.name}</span> <span className="db-muted">{i.definition}</span>
                        </div>
                      ))}
                    </>
                  )}
                </div>
              )}
            </div>
          )}
          <div className="db-pane db-sql" hidden={tab !== "sql"}>
            <SqlEditor
              engine={session.engine}
              schemas={schema?.schemas ?? []}
              initial={drafts.get(draftKey) ?? (selected ? selectSql(session.engine, selected.schema, selected.table) : "")}
              onChange={(t) => drafts.set(draftKey, t)}
              handle={editor}
            />
            <div className="db-runbar t-ui">
              <Button variant="primary" action="db.run" disabled={running} onClick={() => void runSql()}>{running ? "running…" : "Run"}</Button>
              <span className="db-muted">{writes ? "read-write, committed" : "read-only transaction, rolled back"}</span>
              <span className="db-spacer" />
              {sqlResult && <span className="db-muted">{resultSummary(sqlResult)}</span>}
            </div>
            {sqlError && (
              <div className="db-error db-pad t-body">
                {sqlError.message}
                {sqlError.reason === "DbReadOnly" && (
                  <>
                    {" "}
                    <Button variant="tertiary" onClick={() => void toggleWrites()}>turn writes on</Button>
                  </>
                )}
              </div>
            )}
            {sqlResult && <ResultGrid result={sqlResult} onCell={(value, column) => setCell({ value, column })} />}
            {sqlResult && !sqlResult.columns.length && !sqlError && <div className="db-muted db-pad t-body">{sqlResult.command ?? "done"}</div>}
          </div>
          {cell && (
            <div className="db-cell">
              <div className="db-cell-head t-ui">
                <span className="db-strong">{cell.column}</span>
                <span className="db-spacer" />
                <Button variant="tertiary" disabled={cell.value === null} onClick={() => cell.value !== null && void navigator.clipboard?.writeText(cell.value).then(() => flash("copied"))}>copy</Button>
                <Button variant="tertiary" onClick={() => setCell(null)}>close</Button>
              </div>
              <pre className="db-cell-value t-mono" data-null={cell.value === null ? "" : undefined}>{cell.value === null ? "NULL" : prettyValue(cell.value)}</pre>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

/** JSON values pretty-printed; anything else as is. */
function prettyValue(v: string): string {
  const t = v.trim();
  if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
    try {
      return JSON.stringify(JSON.parse(t), null, 2);
    } catch {
      /* not JSON */
    }
  }
  return v;
}
