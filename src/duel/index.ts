import { focusedPane, openView, registerActions, registerView } from "../foundation";
import type { PaneId } from "../types";

interface Controller {
  run(): void;
  save(): void;
  suite(): void;
}

const controllers = new Map<PaneId, Controller>();
export function bindController(pane: PaneId, controller: Controller): () => void {
  controllers.set(pane, controller);
  return () => { if (controllers.get(pane) === controller) controllers.delete(pane); };
}
function current(): Controller | undefined {
  const pane = focusedPane();
  return pane ? controllers.get(pane) : undefined;
}

export function register(): void {
  registerActions({
    "res.duel": (ctx) => { openView({ kind: "duel" }, ctx.newPane ? { newPane: ctx.newPane } : {}); },
    "duel.run": () => current()?.run(),
    "duel.save": () => current()?.save(),
    "duel.suite": () => current()?.suite(),
  });
  registerView({
    kinds: ["duel"],
    component: () => import("./DuelView"),
    toolbar: () => [{ action: "pf.open", icon: "forwardPort" }, "hub.help"],
  });
}
