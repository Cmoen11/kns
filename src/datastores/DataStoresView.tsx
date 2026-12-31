// The data stores view (`:datastores`, docs/tools.md#datastores): every SQL database and
// OpenSearch / Elasticsearch cluster the apps of the namespace (or the context) use, one row per
// endpoint: kind, where it runs (provider badge), host and port, region, databases and the
// workloads that use it. Databases first, then search clusters; managed services first in each.
// The panel at the bottom lists the cursor row's users with their env keys and where their user
// and password come from (never a secret).
//
// Keys arrive as registry actions through the pane's controller (./actions): j/k rows, Enter opens
// the endpoint in the database or OpenSearch view (preselected), `c` copies host:port, `a` this
// namespace / all, `/` filter. Every name is cluster text, rendered as text only.
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { endpointRole } from "../database/endpoint";
import { fallbackNamespaces } from "../catalog/namespaces";
import { backend, engine, focusPane, focusedPane, LAYERS, openInContext, PaneSlot, useScopeLayer, usePaneContext, type ViewProps } from "../foundation";
import type { DataStore, DataStoreMap } from "../ipc/types";
import { BarInput, CLIP_DELAY, EmptyState, FilterChip, Icon, tip, toast, toasts } from "../ui";
import { cleanUntrusted as t } from "../ui/untrusted";
import { useSettings } from "../store/settings";
import { setDataStoresController } from "./actions";
import { credentialText, endpoint, engineName, flatStores, isManaged, openView, providerBadge, reachText, sections, totals, usedByText, users, workloadLabel } from "./model";
import "./datastores.css";

type Load = { state: "loading" } | { state: "error"; message: string } | { state: "ok"; map: DataStoreMap; at: number };

const errorText = (e: unknown) => (e as { message?: string } | null)?.message ?? String(e);

function FilterBar({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  // the input owns its keys through this layer: Enter applies, Esc cancels (filter.apply / filter.cancel)
  useScopeLayer(LAYERS.filterInput);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return <BarInput ref={ref} label="FILTER" value={value} onChange={(e) => onChange(e.target.value)} aria-label="Filter" />;
}

function Row({ s, index, focus, allNs }: { s: DataStore; index: number; focus: boolean; allNs: boolean }) {
  const n = users(s).length;
  const role = endpointRole(s.provider);
  const host = t(s.host);
  const tail = host.length > 12 ? host.slice(-Math.min(13, Math.floor(host.length / 3))) : "";
  const ns = allNs ? [...new Set([s.server?.workload.namespace, ...s.usedBy.map((u) => u.workload.namespace)].filter(Boolean))] : [];
  return (
    <div className="ds-row row t-cell" data-index={index} data-focus={focus || undefined} role="row" aria-selected={focus}>
      <span className="ds-cell ds-kind" data-kind={s.kind} {...tip(engineName(s), { plain: true })}>
        <Icon name={s.kind === "sql" ? "columns" : "search"} />
        <span className="ds-engine" title={s.engineGuessed ? "the env does not say PostgreSQL or MySQL: the server tells when you open it" : undefined}>{s.engineGuessed ? "sql" : s.engine === "postgres" ? "pg" : s.engine === "mysql" ? "mysql" : s.engine === "opensearch" ? "os" : "es"}</span>
      </span>
      <span className="ds-cell ds-provider">
        <span className="ds-badge" data-provider={s.provider} data-managed={isManaged(s.provider) || undefined} {...tip(s.label, { plain: true })}>
          {role ? "Aurora" : providerBadge(s.provider)}
        </span>
      </span>
      <span className="ds-cell ds-role">{role}</span>
      <span className="ds-cell ds-endpoint" {...tip(`${s.label}\n${endpoint(s)}${s.viaService ? `\nthrough ExternalName Service ${s.viaService}` : ""}`, { plain: true, delay: CLIP_DELAY })}>
        <span className="ds-host" dir="ltr">
          <span className="ds-host-start">{host.slice(0, host.length - tail.length)}</span>
          {tail && <span className="ds-host-end"><bdi dir="ltr">{tail}</bdi></span>}
        </span>
        <span className="muted ds-port">:{s.port}</span>
        {s.inVpc === true && <span className="ds-tag">VPC</span>}
        {s.inVpc === false && <span className="ds-tag">public</span>}
        {s.iamAuth && <span className="ds-tag">IAM</span>}
      </span>
      <span className="ds-cell ds-region muted">{s.region ? t(s.region) : ""}</span>
      <span className="ds-cell ds-dbs">{(s.databases ?? []).map((d) => t(d)).join(", ")}</span>
      <span className="ds-cell ds-users" {...tip(users(s).map((w) => workloadLabel(w, true)).join("\n") || undefined, { plain: true })}>
        <span className="ds-count" data-zero={n === 0 || undefined}>{n}</span>
        <span className="ds-names">{t(usedByText(s, allNs && ns.length > 1))}</span>
      </span>
    </div>
  );
}

function Detail({ s, allNs }: { s: DataStore | undefined; allNs: boolean }) {
  if (!s) return null;
  const reach = reachText(s);
  return (
    <div className="ds-detail" aria-label="who uses the endpoint">
      <div className="ds-dhead">
        <span className="ds-badge" data-provider={s.provider} data-managed={isManaged(s.provider) || undefined}>{t(s.label)}</span>
        <span className="ds-host" dir="ltr">{t(endpoint(s))}</span>
        {s.region && <span className="muted">{t(s.region)}</span>}
        {s.scheme && <span className="muted">{t(s.scheme)}</span>}
        {reach && <span className="muted">· {reach}</span>}
      </div>
      {s.viaService && <div className="ds-dline muted">named in the env as ExternalName Service {t(s.viaService)}</div>}
      {s.server && (
        <div className="ds-dline">
          <span className="t-label">server</span> {t(workloadLabel(s.server.workload, true))} · {t(s.server.container)} · <span className="muted">{t(s.server.image)}</span> · port {s.server.port}
          {s.server.services?.length ? <span className="muted"> · Service {s.server.services.map((x) => t(x)).join(", ")}</span> : <span className="muted"> · no Service selects it</span>}
        </div>
      )}
      {s.usedBy.length === 0 ? (
        <div className="ds-dline muted">No app {allNs ? "" : "in this namespace "}names it in its env.</div>
      ) : (
        <div className="ds-users-list" role="list">
          {s.usedBy.map((u) => (
            <div key={`${u.workload.kind}/${u.workload.namespace}/${u.workload.name}/${u.container}/${u.database ?? ""}/${u.user ?? ""}`} className="ds-user" role="listitem">
              <span className="ds-uname">{t(workloadLabel(u.workload, allNs))}<span className="muted"> · {t(u.container)}</span></span>
              <span className="ds-ukeys" dir="ltr">
                {u.keys.map((k) => (
                  <span key={k} className="ds-tag">{t(k)}</span>
                ))}
                {u.database && <span className="muted">db {t(u.database)}</span>}
                {u.host !== s.host && <span className="muted">as {t(endpoint(u))}</span>}
              </span>
              <span className="ds-ucred" dir="auto">{t(credentialText(u))}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function DataStoresView({ pane, view, focused, visible }: ViewProps<"datastores">) {
  const context = usePaneContext(pane);
  const rowHeight = useSettings((s) => s.rowHeight);
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [epoch, setEpoch] = useState(0);
  const [filter, setFilter] = useState("");
  const [filtering, setFiltering] = useState(false);
  const [cursorId, setCursorId] = useState("");
  const seq = useRef(0);
  const scroll = useRef<HTMLDivElement>(null);
  const beforeFilter = useRef("");
  const namespace = view.namespace;
  const allNs = !namespace;

  useEffect(() => {
    if (!context || !visible) return;
    const id = ++seq.current;
    backend.dataStores({ context, namespace, namespaces: fallbackNamespaces(context) }).then(
      (map) => id === seq.current && setLoad({ state: "ok", map, at: Date.now() }),
      (e: unknown) => id === seq.current && setLoad({ state: "error", message: errorText(e) }),
    );
  }, [context, namespace, epoch, visible]);

  const map = load.state === "ok" ? load.map : null;
  const groups = useMemo(() => sections(map, filter), [map, filter]);
  const rows = useMemo(() => flatStores(groups), [groups]);
  const count = useMemo(() => totals(map), [map]);
  const index = Math.max(0, rows.findIndex((r) => r.id === cursorId));
  const current = rows[index] as DataStore | undefined;
  const indexOf = useMemo(() => new Map(rows.map((r, i) => [r.id, i])), [rows]);

  const live = useRef({ rows, index, current, filter, filtering });
  live.current = { rows, index, current, filter, filtering };

  const goTo = useCallback((i: number) => {
    const r = live.current.rows[Math.min(Math.max(0, i), live.current.rows.length - 1)];
    if (!r) return;
    live.current = { ...live.current, index: live.current.rows.indexOf(r), current: r };
    setCursorId(r.id);
  }, []);

  useEffect(() => {
    scroll.current?.querySelector<HTMLElement>(`[data-index="${index}"]`)?.scrollIntoView({ block: "nearest" });
  }, [index, rows]);

  useEffect(() => {
    const closeFilter = () => {
      setFiltering(false);
      scroll.current?.focus();
    };
    return setDataStoresController(pane, {
      move: (d) => goTo(live.current.index + d),
      page: (dir) => goTo(live.current.index + dir * Math.max(1, Math.floor((scroll.current?.clientHeight ?? rowHeight) / rowHeight) - 2)),
      edge: (w) => goTo(w === "top" ? 0 : live.current.rows.length - 1),
      open: (newPane) => {
        const v = openView(live.current.current);
        if (typeof v === "string" || !context) return;
        openInContext(v, context, { pane, newPane });
      },
      canOpen: () => {
        const v = openView(live.current.current);
        return typeof v === "string" ? v : true;
      },
      copy: () => {
        const r = live.current.current;
        if (!r) return;
        const text = endpoint(r);
        navigator.clipboard.writeText(text).then(
          () => toast({ kind: "ok", text: `Copied ${text}` }),
          (e: unknown) => toasts.error(`Could not copy: ${errorText(e)}`),
        );
      },
      hasRow: () => !!live.current.current,
      rowNamespace: () => {
        const r = live.current.current;
        return r?.server?.workload.namespace ?? r?.usedBy[0]?.workload.namespace;
      },
      refresh: () => setEpoch((n) => n + 1),
      filterOpen: () => {
        beforeFilter.current = live.current.filter;
        setFiltering(true);
      },
      filterApply: closeFilter,
      filterCancel: () => {
        setFilter(beforeFilter.current);
        closeFilter();
      },
      isFiltering: () => live.current.filtering,
      hasFilter: () => live.current.filter !== "",
      filterClear: () => setFilter(""),
    });
  }, [pane, context, goTo, rowHeight]);

  // hints and `enabled` follow the cursor row
  const openable = String(typeof openView(current) === "string" ? openView(current) : true);
  useEffect(() => engine.invalidate(), [openable, filtering, filter, !!current, load.state]);

  // the pointer: a click picks the row, a double click (or Ctrl/⌘+click) opens it
  const pick = (e: MouseEvent): boolean => {
    const rowEl = (e.target as HTMLElement).closest<HTMLElement>("[data-index]");
    const i = rowEl ? Number(rowEl.dataset.index) : -1;
    if (i < 0) return false;
    if (focusedPane() !== pane) focusPane(pane);
    goTo(i);
    return true;
  };
  const onClick = (e: MouseEvent) => {
    if (!pick(e)) return;
    if (e.ctrlKey || e.metaKey) engine.run("nav.open", { source: "pointer", newPane: e.shiftKey ? "down" : "right" });
  };
  const onDoubleClick = (e: MouseEvent) => {
    if (pick(e)) engine.run("nav.open", { source: "pointer", newPane: null });
  };

  const where = namespace ? t(namespace) : "all namespaces";
  const notes = map?.notes ?? [];
  const head = (
    <div className="ds-head t-ui">
      <span className="ds-head-ref">Data stores · {where}</span>
      {map && (
        <span className="muted">
          {count.sql} {count.sql === 1 ? "database" : "databases"} · {count.search} search · used by {count.apps} {count.apps === 1 ? "workload" : "workloads"} of {map.workloads} read
        </span>
      )}
      {load.state === "ok" && <span className="muted ds-head-time">read {new Date(load.at).toLocaleTimeString()}</span>}
    </div>
  );

  const chips = (filtering || filter) && (
    <PaneSlot name="chips">{filtering ? <FilterBar value={filter} onChange={setFilter} /> : <FilterChip mode="FILTER" value={filter} onRemove={() => setFilter("")} />}</PaneSlot>
  );

  if (load.state === "loading") return <div className="ds">{head}<EmptyState compact>reading the env of the workloads in {where}</EmptyState></div>;
  if (load.state === "error") return <div className="ds">{head}<EmptyState compact title="Could not read the data stores">{t(load.message)}</EmptyState></div>;

  return (
    <div className="ds" data-active={focused || undefined} data-roles={map?.stores.some((s) => endpointRole(s.provider)) || undefined}>
      <PaneSlot name="count">{filter ? `${rows.length}/${map?.stores.length ?? 0}` : rows.length}</PaneSlot>
      {chips}
      {head}
      {notes.length > 0 && (
        <div className="ds-notes t-ui">
          {notes.map((n) => (
            <span key={n}>{t(n)}</span>
          ))}
        </div>
      )}
      {map && map.stores.length === 0 ? (
        <EmptyState compact title="No data stores">
          No workload in {where} names a database or search cluster in its env, and none runs one.{namespace ? " Press a to see every namespace." : ""}
        </EmptyState>
      ) : rows.length === 0 ? (
        <EmptyState compact>Nothing matches “{filter}”</EmptyState>
      ) : (
        <>
          <div className="ds-cols t-colhead" aria-hidden="true">
            <span className="ds-cell">kind</span>
            <span className="ds-cell ds-provider">provider</span>
            <span className="ds-cell ds-role">role</span>
            <span className="ds-cell">endpoint</span>
            <span className="ds-cell ds-region">region</span>
            <span className="ds-cell ds-dbs">databases</span>
            <span className="ds-cell ds-users">used by</span>
          </div>
          <div ref={scroll} className="ds-scroll" tabIndex={-1} role="grid" aria-label="Data stores" onClick={onClick} onDoubleClick={onDoubleClick} onContextMenu={(e) => void pick(e)}>
            {groups.map((g) => (
              <div key={g.kind} className="ds-group" role="rowgroup">
                <div className="ds-section t-ui" role="presentation">
                  <Icon name={g.kind === "sql" ? "columns" : "search"} />
                  <span className="ds-section-title">{g.title}</span>
                  <span className="muted">{g.stores.length}</span>
                </div>
                {g.stores.map((s) => {
                  const i = indexOf.get(s.id) ?? -1;
                  return <Row key={s.id} s={s} index={i} focus={i === index} allNs={allNs} />;
                })}
              </div>
            ))}
          </div>
          <Detail s={current} allNs={allNs} />
        </>
      )}
    </div>
  );
}
