// `:datastores` and the keys of the data stores view (docs/tools.md#datastores). Small and eager:
// the view loads lazily, and its keys must work before it does. The view registers one controller per pane.
import { flash, focusedPane, openView, paneView, registerActions, registerViewActions, replaceView, type ActionContext } from "../foundation";
import { paneNamespace } from "../store/layout";
import type { PaneId } from "../types";

export interface DataStoresController {
  move(delta: number): void;
  page(dir: 1 | -1): void;
  edge(where: "top" | "bottom"): void;
  open(newPane: ActionContext["newPane"]): void;
  canOpen(): true | string;
  copy(): void;
  hasRow(): boolean;
  /** the namespace of the cursor row (for `a` in an all-namespaces view) */
  rowNamespace(): string | undefined;
  refresh(): void;
  filterOpen(): void;
  filterApply(): void;
  filterCancel(): void;
  isFiltering(): boolean;
  hasFilter(): boolean;
  filterClear(): void;
}

const controllers = new Map<PaneId, DataStoresController>();
export function setDataStoresController(pane: PaneId, c: DataStoresController): () => void {
  controllers.set(pane, c);
  return () => {
    if (controllers.get(pane) === c) controllers.delete(pane);
  };
}
const ctl = () => {
  const p = focusedPane();
  return p ? controllers.get(p) : undefined;
};

/**
 * `:datastores` (the pane's namespace; every namespace from an all-namespaces pane),
 * `:datastores all`, `:datastores shop`. `a` in the view switches between the two.
 */
function openDataStores(ctx: ActionContext): void {
  const arg = ctx.args?.[0];
  const here = paneNamespace();
  const own = here && here !== "*" ? here : undefined;
  const namespace = arg === "all" || arg === "*" || arg === "-A" ? undefined : !arg || arg === "." ? own : arg;
  const cur = paneView();
  if (!ctx.newPane && cur?.kind === "datastores" && cur.namespace === namespace) return;
  openView({ kind: "datastores", namespace }, ctx.newPane ? { newPane: ctx.newPane } : {});
}

const loading = "loading";
const noRow = "no row selected";

registerActions({
  "res.datastores": openDataStores,
  "datastores.copy": { enabled: () => ctl()?.hasRow() || noRow, run: () => ctl()?.copy() },
  "datastores.allNamespaces": {
    enabled: () => !!ctl() || loading,
    run: () => {
      const pane = focusedPane();
      const v = pane ? paneView(pane) : undefined;
      if (!pane || v?.kind !== "datastores") return;
      if (v.namespace) return replaceView(pane, { kind: "datastores" });
      const ns = ctl()?.rowNamespace() ?? (() => {
        const here = paneNamespace(pane);
        return here && here !== "*" ? here : undefined;
      })();
      if (!ns) return flash("no row: :datastores <namespace>", "warn");
      replaceView(pane, { kind: "datastores", namespace: ns });
    },
  },
});

registerViewActions(["datastores"], {
  "nav.down": () => ctl()?.move(1),
  "nav.up": () => ctl()?.move(-1),
  "nav.pageDown": () => ctl()?.page(1),
  "nav.pageUp": () => ctl()?.page(-1),
  "nav.top": () => ctl()?.edge("top"),
  "nav.bottom": () => ctl()?.edge("bottom"),
  "nav.open": { enabled: () => ctl()?.canOpen() ?? loading, run: (ctx) => ctl()?.open(ctx.newPane) },
  "view.refresh": { enabled: () => !!ctl() || loading, run: () => ctl()?.refresh() },
  "filter.open": () => ctl()?.filterOpen(),
  "filter.apply": { when: () => !!ctl()?.isFiltering(), run: () => ctl()?.filterApply() },
  "filter.cancel": { when: () => !!ctl()?.isFiltering(), run: () => ctl()?.filterCancel() },
  "filter.clear": { when: () => !!ctl()?.hasFilter() && !ctl()?.isFiltering(), run: () => ctl()?.filterClear() },
});
