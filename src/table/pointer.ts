// What the mouse can reach in a table (docs/frontend.md §17): the actions of the row bar, the
// row menu, the bulk bar and the pane toolbar. Lists of action ids only; an action that is not
// built or not in the pane's scopes (shell on a deployment, scale on a pod) drops out by itself.
import { looksLikeDatabase, mayUseDatabase } from "../database/model";
import { offerSearch } from "../search/model";
import { type ActionId, type IconName, type MenuEntry, type ToolbarAction, type ToolbarItem } from "../foundation";
import type { ObjectRef } from "../types";

const i = (action: ActionId, icon?: IconName): ToolbarAction => (icon ? { action, icon } : { action });

/** Only frequently used row actions get permanent space in the pane header. */
export const ROW_ACTIONS: readonly ToolbarAction[] = [
  { action: "res.why", label: "Why", showLabel: true },
  { action: "res.logs", label: "Logs", showLabel: true },
  { action: "res.logsPrevious", label: "Previous logs", showKeys: true },
  { action: "pod.shell", label: "Shell", showLabel: true },
  { action: "res.whyBeside", label: "Investigate beside", icon: "split-right", sequence: ["pane.newPrefixRight", "res.why"] },
];

/**
 * Right-click on a row, and the row bar's "more": everything that acts on a row, as groups.
 * Open and read first, then what runs against the object, what changes it, where it leads,
 * the clipboard and marks, and the destructive actions last.
 */
export const ROW_MENU_GROUPS: readonly (readonly ActionId[])[] = [
  ["nav.open", "res.describe", "res.yaml", "res.edit", "res.why", "res.whyBeside", "res.timeline", "res.whatif", "res.promote", "fav.inspect"],
  ["res.logs", "res.logsPrevious", "pod.shell", "pod.attach", "res.database", "res.opensearch", "pf.start", "secret.decode", "dev.fromWorkload", "res.reach", "res.trap", "res.breakpoint", "res.incident", "snippet.run"],
  [
    "workload.scale", "workload.restart", "cronjob.trigger", "cronjob.suspend", "flux.reconcile", "flux.reconcileWithSource",
    "flux.suspendResume", "node.cordon", "node.uncordon", "pod.debug",
  ],
  ["deploy.replicaSets", "res.owner", "pod.node", "res.relations", "namespace.use"],
  ["copy.name", "copy.namespace", "res.pack", "res.kubectl", "pod.mirrord", "mark.toggle"],
  ["res.delete", "pod.kill"],
];
/** the group that leads somewhere else: "show only this namespace" joins it */
const RELATED = 3;

/**
 * The row menu: the groups with a rule between them (a group none of whose actions applies to
 * this kind leaves no rule behind). In an all-namespaces table it has "show only this namespace"
 * (`namespace.pick <ns>`). "open database" is offered on rows named like a database (`:db` works
 * on any pod, workload or Service).
 */
export function rowMenu(ns: string | null, row: ObjectRef | null): readonly MenuEntry[] {
  const out: MenuEntry[] = [];
  // a database's row, or an app's whose env may name one (Aurora, RDS): Rust says when there is none
  const offered = (id: ActionId) =>
    (id !== "res.database" || (row !== null && (looksLikeDatabase(row) || mayUseDatabase(row)))) &&
    // "open OpenSearch": a search server's row, or an app's (Amazon OpenSearch Service, a Service)
    (id !== "res.opensearch" || (row !== null && offerSearch(row)));
  ROW_MENU_GROUPS.forEach((group, g) => {
    if (g > 0) out.push("|");
    out.push(...group.filter(offered));
    if (g === RELATED && ns !== null) out.push({ action: "namespace.pick", label: `show only namespace ${ns}`, args: [ns], binding: -1 });
  });
  return out;
}

/** The bulk bar: only actions that apply to every marked row (describe and shell take one row; logs merge the marks). */
export const BULK_ACTIONS: readonly ToolbarItem[] = [
  i("res.logs"),
  i("res.breakpoint"),
  i("res.incident"),
  i("workload.restart", "restart"),
  i("workload.scale"),
  i("cronjob.trigger", "play"),
  i("cronjob.suspend", "pause"),
  i("flux.reconcile", "sync"),
  i("flux.suspendResume", "pause"),
  { action: "node.cordon", icon: null },
  { action: "node.uncordon", icon: null },
  i("res.diff"),
  i("res.pack"),
  i("copy.name"),
  "|",
  { action: "mark.all", icon: "check" },
  { action: "mark.clear", icon: "close" },
];

/** The pane header's toolbar. The filter comes first, so the overflow never hides it. */
export function paneToolbar(faultsOnly: boolean): ToolbarItem[] {
  return [
    "filter.open",
    { action: "filter.faults", icon: "fault", active: faultsOnly },
    "|",
    ...ROW_ACTIONS,
  ];
}

export function tableMore(ns: string | null, row: ObjectRef | null, wide: boolean, stripNs = false): MenuEntry[] {
  const quick = new Set(ROW_ACTIONS.map((a) => a.action));
  return [
    "view.refresh", "view.columns",
    { action: "view.wide", label: wide ? "turn off wide view" : "wide view" },
    { action: "view.stripNs", label: stripNs ? "show namespace prefix" : "hide namespace prefix" },
    "hub.help", "|",
    ...rowMenu(ns, row).filter((item) => item === "|" || !quick.has(typeof item === "string" ? item : item.action)),
  ];
}

/** px from a row's left edge that count as its checkbox: the 12px gutter plus the name cell's padding */
export const CHECK_HIT = 18;
