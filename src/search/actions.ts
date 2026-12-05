// `res.opensearch` (right-click a search pod or an app → "open OpenSearch", `:search`, `:os`) and
// the keys of the search view. Small and eager: the view loads lazily.
import { focusedPane, getSelection, openView, paneView, registerActions, registerViewActions } from "../foundation";
import type { ObjectRef, PaneId } from "../types";
import { canOpen } from "./model";

const PODS = { group: "", version: "v1", resource: "pods" };

/** The object the action opens: a table's cursor row, or the pod of a containers view. */
function target(): ObjectRef | null {
  const pane = focusedPane();
  if (!pane) return null;
  const v = paneView(pane);
  if (v?.kind === "containers") return { gvr: PODS, namespace: v.pod.namespace, name: v.pod.name };
  if (v?.kind === "table") {
    const r = getSelection(pane).focused;
    return r && canOpen(r) ? r : null;
  }
  return null;
}

// ── the view's controls, for the keys ─────────────────────────────────────────

export interface SearchControls {
  run(): void;
  refresh(): void;
  toggleWrites(): void;
  canRun(): boolean | string;
}
const controls = new Map<PaneId, SearchControls>();
export function setSearchControls(pane: PaneId, c: SearchControls): () => void {
  controls.set(pane, c);
  return () => {
    if (controls.get(pane) === c) controls.delete(pane);
  };
}
const ctrl = () => {
  const p = focusedPane();
  return p ? controls.get(p) : undefined;
};

registerActions({
  "res.opensearch": {
    // any pod, workload or Service: Rust reads the pod spec and env and says when there is no cluster.
    // The row menu offers it on search servers' and apps' rows (rowMenu, src/table/pointer.ts).
    when: () => target() !== null,
    run: (ctx) => {
      const ref = target();
      if (!ref) return;
      openView({ kind: "opensearch", ref }, { newPane: ctx.newPane ?? "right" });
    },
  },
  "os.run": { enabled: () => ctrl()?.canRun() ?? "loading", run: () => ctrl()?.run() },
  "os.writes": { enabled: () => !!ctrl() || "no search view", run: () => ctrl()?.toggleWrites() },
});

// Mod+R reloads the indices and the open index
registerViewActions(["opensearch"], {
  "view.refresh": { enabled: () => !!ctrl() || "loading", run: () => ctrl()?.refresh() },
});
