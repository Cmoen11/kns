import { backend, CORE_PODS, focusedPane, getSelection, paneContext, paneOrder, paneView, selectionTargets, toObjRef } from "../foundation";
import type { Incident, IncidentPanel, IncidentRow, ObjRef } from "../ipc/types";
import type { ObjectRef, PaneId } from "../types";
import { modelOf } from "../table/registry";
import { logsOf } from "../views/logs/sessions";
import { filterLabel } from "../views/logs/structured";
import { fitPanels, logRow } from "./model";
import { TRAP_KINDS } from "../diag/traps-model";

export function targets(pane: PaneId): readonly ObjectRef[] {
  const v = paneView(pane);
  if (!v) return [];
  switch (v.kind) {
    case "table": return selectionTargets(pane);
    case "containers": return [v.pod];
    case "traffic": return [v.pod];
    case "doc": case "timeline": case "why": case "relations": return [v.ref];
    case "logs": {
      const t = v.target;
      if (t.by === "objects") return t.refs;
      if (t.by === "object") return [t.ref];
      if (t.by === "paneSelection") {
        const ref = paneContext(t.pane) === paneContext(pane) && getSelection(t.pane).focused;
        return ref ? [ref] : [];
      }
      return (logsOf(pane)?.streams.pods ?? []).map(({ namespace, name, uid }) => ({ gvr: CORE_PODS, namespace, name, uid }));
    }
    default: return [];
  }
}

function workspacePanel(pane: PaneId): IncidentPanel | undefined {
  const v = paneView(pane);
  if (v?.kind === "logs") {
    const s = logsOf(pane)?.session;
    if (!s) return;
    const rows: IncidentRow[] = [];
    for (let i = Math.max(0, s.rowCount - 400); i < s.rowCount; i++) {
      const e = s.entryAtRow(i);
      if (e) rows.push(logRow(s, e));
    }
    const filter = [...s.fieldFilters.map(filterLabel), v.match?.text, v.previous && "previous run", `${rows.length} of ${s.rowCount} visible`].filter(Boolean).join(" · ");
    return { title: "Logs · " + (targets(pane)[0]?.name ?? v.container), filter, rows };
  }
  if (v?.kind === "table") {
    const m = modelOf(pane);
    const d = m?.display;
    if (!m || !d) return;
    const from = Math.max(0, d.cursorIndex - 50);
    const rows = d.order.slice(from, from + 100).flatMap((uid) => {
      const r = d.rows.get(uid);
      if (!r) return [];
      const status = m.src.columns.flatMap((c, i) => {
        const val = r.cells[i];
        return /^(ready|status|restarts|available|up-to-date|desired|current|type)$/i.test(c.name)
          && (typeof val === "string" || typeof val === "number") ? [c.name + " " + val] : [];
      });
      const body = [uid === d.cursor && "Selected", ...status].filter(Boolean).join(" · ") || "In view";
      return [{ at: 0, source: [r.namespace, r.name].filter(Boolean).join("/"), body }];
    });
    const filter = [...v.filters.map((f) => f.mode === "label" ? f.selector : f.text), v.faultsOnly && "faults only", `${rows.length} of ${d.order.length} visible`].filter(Boolean).join(" · ");
    return { title: `${v.gvr.resource} · ${v.namespace}`, filter, rows };
  }
}

export interface Scope { context: string; refs: ObjectRef[]; panels: IncidentPanel[] }

export function selection(workspace: boolean): Scope | null {
  const focus = focusedPane();
  if (!focus) return null;
  const context = paneContext(focus);
  const panels: IncidentPanel[] = [];
  const refs = new Map<string, ObjectRef>();
  for (const id of [focus, ...(workspace ? paneOrder().filter((p) => p !== focus) : [])]) {
    if (paneContext(id) !== context) continue;
    const panel = workspacePanel(id);
    if (panel) panels.push(panel);
    for (const ref of targets(id)) refs.set([ref.gvr.group, ref.gvr.resource, ref.namespace, ref.name].join("/"), ref);
  }
  if (refs.size > 8) throw new Error("Select up to eight objects for one incident.");
  return refs.size || panels.length ? { context, refs: [...refs.values()], panels } : null;
}

const unavailable = (title: string): IncidentPanel => ({ title, filter: "Unavailable", rows: [{ at: 0, source: "Coverage", body: "No data returned. Check access and resource availability." }] });

async function timeline(ref: ObjRef): Promise<IncidentPanel> {
  const title = "Timeline · " + ref.name;
  try {
    const data = await backend.timeline(ref, 60);
    return { title, filter: "Last hour", rows: data.map((r) => ({ at: Date.parse(r.at), source: r.source, body: r.what })).sort((a,b) => a.at-b.at).slice(-150) };
  } catch { return unavailable(title); }
}

async function metrics(refs: ObjRef[]): Promise<IncidentPanel> {
  const rows: IncidentRow[] = [];
  const byNamespace = new Map<string, Set<string>>();
  for (const list of await Promise.allSettled(refs.map((ref) => backend.podsFor(ref)))) {
    if (list.status === "rejected") continue;
    for (const p of list.value.slice(0, 8)) {
      const names = byNamespace.get(p.namespace) ?? new Set();
      names.add(p.name);
      byNamespace.set(p.namespace, names);
    }
  }
  for (const [ns, names] of byNamespace) {
    const all = await backend.podMetricsHistory(refs[0].context, ns).catch(() => []);
    for (const series of all) if (names.has(series.name)) {
      for (const m of series.samples.slice(-30)) rows.push({ at: m.at, source: ns + "/" + series.name, body: `${m.cpuMilli}m CPU · ${Math.round(m.memBytes/1048576)} MiB` });
    }
    const live = await backend.podMetrics(refs[0].context, ns).catch(() => []);
    const at = Date.now();
    for (const m of live) if (names.has(m.name)) rows.push({ at, source: ns + "/" + m.name, body: `${m.cpuMilli}m CPU · ${Math.round(m.memBytes/1048576)} MiB` });
  }
  return rows.length ? { title: "Pod metrics", filter: "Available samples", rows: rows.sort((a,b) => a.at-b.at).slice(-500) } : unavailable("Pod metrics");
}

export async function connections(ref: ObjRef): Promise<IncidentPanel> {
  const title = "Connections · " + ref.name;
  try {
    const sample = await backend.trafficSample({ ref });
    return { title, filter: "One socket sample", rows: sample.connections.slice(0, 100).map((s) => ({
      at: Date.parse(sample.at), source: s.peer.workload || s.peer.name, body: `${s.direction} · ${s.proto} · :${s.localPort} ↔ ${s.remoteIp}:${s.remotePort} · ${s.state}`,
    })) };
  } catch { return unavailable(title); }
}

// All manifests and pack sections have already passed the structured Rust redactor.
// The final pass also covers the live log window, filters, object labels and events.
export async function facts(scope: Scope, includeLogs: boolean) {
  const refs = scope.refs.map((ref) => toObjRef(ref, scope.context));
  const workloads = refs.filter((r) => TRAP_KINDS.has(r.gvr.resource));
  const [pack, histories, usage] = await Promise.all([
    refs.length ? backend.contextPack({ refs, logs: { tail: 60, previous: false }, sections: includeLogs ? ["diagnose", "object", "events", "logs"] : ["diagnose", "object", "events"] }).catch(() => null) : null,
    Promise.all(workloads.map(timeline)),
    workloads.length ? metrics(workloads) : null,
  ]);
  const panels: IncidentPanel[] = [...histories];
  if (usage) panels.push(usage);
  if (pack) {
    for (const [id, title] of [["diagnose","Findings"],["object","Resources"],["events","Events"],["logs","Log tails"]]) {
      const rows = pack.sections.filter((s) => s.id.endsWith("#" + id)).map((s) => ({ at: 0, source: s.title, body: s.body.replace(/^### [^\n]+\n+/, "").replace(/^`{3,}[^\n]*$/gm, "").trim() }));
      if (rows.length) panels.push({ title, filter: "Snapshot", rows });
    }
  } else if (refs.length) panels.push(unavailable("Resource snapshot"));
  return { panels, redactions: pack?.redactions.count ?? 0 };
}

export async function capture(scope: Scope): Promise<Incident> {
  const at = Date.now();
  const extra = await facts(scope, !scope.panels.some((p) => p.title.startsWith("Logs · ")));
  return backend.incidentMask({ version: 1, at, context: scope.context, title: scope.refs.map((r) => r.name).join(" + ").slice(0, 240) || "Workspace",
    panels: fitPanels([...scope.panels, ...extra.panels]), redactions: extra.redactions });
}
