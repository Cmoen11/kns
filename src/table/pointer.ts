// What the mouse can reach in a table (docs/frontend.md §17): the actions of the row bar, the
// row menu, the bulk bar and the pane toolbar. Lists of action ids only; an action that is not
// built or not in the pane's scopes (shell on a deployment, scale on a pod) drops out by itself.
import type { ActionId, IconName, MenuEntry, ToolbarAction, ToolbarItem } from "../foundation";

const i = (action: ActionId, icon?: IconName): ToolbarAction => (icon ? { action, icon } : { action });

/**
 * Row actions in priority order: a narrow pane shows the first few, the rest are in "more".
 * The hover bar runs them on the hovered row, the pane toolbar on the cursor row (or the marks).
 */
export const ROW_ACTIONS: readonly ToolbarAction[] = [
  i("res.logs"),
  i("pod.shell"),
  i("res.describe"),
  i("workload.scale"),
  i("workload.restart", "restart"),
  i("res.yaml"),
  i("res.edit"),
  i("pf.start"),
  i("cronjob.trigger", "play"),
  i("flux.reconcile", "sync"),
  i("flux.suspendResume", "pause"),
  i("namespace.use", "open"),
  i("secret.decode", "eye"),
  i("res.delete"),
];

/** Right-click on a row, and the row bar's "more": everything that acts on a row. */
export const ROW_MENU: readonly MenuEntry[] = [
  "nav.open", "res.describe", "res.yaml", "res.edit", "res.logs", "res.logsPrevious", "pod.shell", "pod.attach", "pf.start",
  "workload.scale", "workload.restart", "cronjob.trigger", "cronjob.suspend", "flux.reconcile", "flux.reconcileWithSource",
  "flux.suspendResume", "secret.decode", "deploy.replicaSets", "res.owner", "pod.node", "node.cordon", "node.uncordon",
  "namespace.use", "copy.name", "copy.namespace", "mark.toggle", "res.delete", "pod.kill",
];

/** The row menu of a row in an all-namespaces table: plus "show only this namespace" (`namespace.pick <ns>`). */
export function rowMenu(ns: string | null): readonly MenuEntry[] {
  if (ns === null) return ROW_MENU;
  const at = ROW_MENU.indexOf("copy.name");
  return [...ROW_MENU.slice(0, at), { action: "namespace.pick", label: `show only namespace ${ns}`, args: [ns], binding: -1 }, ...ROW_MENU.slice(at)];
}

/** The bulk bar: only actions that apply to every marked row (logs, describe, shell take one row). */
export const BULK_ACTIONS: readonly ToolbarItem[] = [
  i("workload.restart", "restart"),
  i("workload.scale"),
  i("cronjob.trigger", "play"),
  i("cronjob.suspend", "pause"),
  i("flux.reconcile", "sync"),
  i("flux.suspendResume", "pause"),
  { action: "node.cordon", icon: null },
  { action: "node.uncordon", icon: null },
  i("copy.name"),
  i("res.delete"),
  "|",
  { action: "mark.all", icon: "check" },
  { action: "mark.clear", icon: "close" },
];

/** The pane header's toolbar. The filter comes first, so the overflow never hides it. */
export function paneToolbar(faultsOnly: boolean, wide: boolean): ToolbarItem[] {
  return [
    "filter.open",
    { action: "filter.faults", icon: "fault", active: faultsOnly },
    "|",
    ...ROW_ACTIONS,
    "|",
    { action: "view.wide", icon: "wide", active: wide },
    "view.columns",
    "view.refresh",
  ];
}

/** How many row-bar buttons a pane of this width shows before "more". */
export const rowBarMax = (width: number): number => (width < 320 ? 2 : width < 480 ? 4 : width < 720 ? 6 : 8);

/** px from a row's left edge that count as its checkbox: the 12px gutter plus the name cell's padding */
export const CHECK_HIT = 18;
