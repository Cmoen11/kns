// The workload layout is deliberately small. Only a pods table, a following Why
// and a workload timeline can be rebound. No saved session or command is replayed.
import { leafIds } from "../../store/layout-tree";
import { CORE_PODS, tableView } from "../../store/workspace";
import type { Gvr, ObjectRef, SavedLayout, ViewState, Workspace } from "../../types";

const placeholder: ObjectRef = { gvr: { group: "apps", version: "v1", resource: "deployments" }, name: "$workload", namespace: "$namespace" };
export const inspection: SavedLayout = {
  id: "builtin-inspect", name: "Inspect workload", workload: true, focused: "pods",
  root: { kind: "split", dir: "row", id: "root", sizes: [0.46, 0.54], children: [
    { kind: "leaf", pane: "pods" },
    { kind: "split", dir: "col", id: "details", sizes: [0.6, 0.4], children: [
      { kind: "leaf", pane: "why" }, { kind: "leaf", pane: "history" },
    ] },
  ] },
  views: {
    pods: tableView(CORE_PODS, "*"),
    why: { kind: "why", ref: placeholder },
    history: { kind: "timeline", ref: placeholder, sinceMinutes: 1440 },
  },
  links: { why: { source: "pods", follow: true } },
};

export function canInspect(gvr: Gvr): boolean {
  return (gvr.group === "apps" && ["deployments", "statefulsets", "daemonsets", "replicasets"].includes(gvr.resource))
    || (gvr.group === "batch" && gvr.resource === "jobs");
}

export function eligible(layout: SavedLayout): boolean {
  const kinds = leafIds(layout.root).map((p) => {
    const view = layout.views[p];
    if (view?.kind === "table" && view.gvr.group === "" && view.gvr.resource === "pods") return "pods";
    return view?.kind;
  });
  return kinds.length >= 2 && kinds.length <= 3 && new Set(kinds).size === kinds.length &&
    kinds.includes("pods") && kinds.every((k) => k === "pods" || k === "why" || k === "timeline");
}

export function canSaveInspection(ws: Workspace): boolean {
  const panes = Object.values(ws.panes);
  if (panes.some((p) => p.agent) || new Set(panes.map((p) => p.context ?? ws.context)).size !== 1) return false;
  return eligible({ ...inspection, root: ws.root, views: Object.fromEntries(panes.map((p) => [p.id, p.history[p.index]])) });
}

/** Drop all concrete references, filters and cross-context links even on imported layouts.
 * Preserve the user's geometry, sort, fault filter, wide option and timeline range. */
export function bindInspection(template: SavedLayout, target: ObjectRef = placeholder, foreign?: string): SavedLayout {
  if (!eligible(template)) throw new Error("Unsupported inspection panes");
  const panes = leafIds(template.root);
  const source = panes.find((p) => template.views[p].kind === "table")!;
  const views: Record<string, ViewState> = {};
  const links: SavedLayout["links"] = {};
  for (const id of panes) {
    const view = template.views[id];
    if (view.kind === "table") {
      views[id] = tableView(CORE_PODS, target.namespace, {
        scope: { by: "owner", ref: target }, sort: view.sort, wide: view.wide, faultsOnly: view.faultsOnly,
      });
    } else if (view.kind === "why") {
      // The follower waits for the first matching pod before loading a diagnosis.
      views[id] = { kind: "why", ref: target };
      links[id] = { source, follow: true };
    } else if (view.kind === "timeline") {
      views[id] = { kind: "timeline", ref: target, sinceMinutes: view.sinceMinutes };
    }
  }
  const result: SavedLayout = { ...template, workload: true, focused: source, links, views };
  if (foreign) result.contexts = Object.fromEntries(panes.map((p) => [p, foreign]));
  else delete result.contexts;
  return result;
}

export function bindingLabels(layout: SavedLayout): string[] {
  const panes = leafIds(layout.root);
  return panes.map((p, i) => {
    const view = layout.views[p];
    const prefix = `Pane ${i + 1} · `;
    if (view.kind === "table") return prefix + (view.faultsOnly ? "Failing pods for this workload" : "Pods for this workload");
    if (view.kind === "why") return prefix + `Why · following the selected pod in pane ${panes.indexOf(layout.focused) + 1}`;
    if (view.kind === "timeline") return prefix + `Workload timeline · last ${view.sinceMinutes} min`;
    return prefix + view.kind;
  });
}
