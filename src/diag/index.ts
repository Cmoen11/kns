// Feature: diagnosis (docs/plan-features.md §3 C1–C3). Owner: C1 (why, crash card), C2 (timeline,
// traps), C3 (relations, reach). C1 builds the `why` view and its actions (./actions, eager and
// small; the view loads lazily) and flags the crash card (columns in src/table/containers.ts)
// built for the tools hub. The other kinds stay placeholders until C2 / C3 replace them.
import { defaultCrumbs, registerView, type Crumb } from "../foundation";
import { setToolBuilt } from "../hub/catalog";
import "./actions";

const placeholder = () => import("../views/Placeholder");

export function register(): void {
  registerView({
    kinds: ["why"],
    component: () => import("./WhyView"),
    crumbs: (v): Crumb[] => [
      ...defaultCrumbs({ kind: "doc", ref: v.ref, format: "describe", mode: "view", managedFields: false, wrap: false }).slice(0, -1),
      { label: "why" },
    ],
    toolbar: () => ["view.refresh", "why.copy", "pane.followToggle", "|", "hub.help"],
  });
  registerView({ kinds: ["timeline"], component: placeholder });
  registerView({ kinds: ["traps"], component: placeholder });
  registerView({ kinds: ["relations"], component: placeholder });
  registerView({ kinds: ["reach"], component: placeholder });
  setToolBuilt("crash");
}
