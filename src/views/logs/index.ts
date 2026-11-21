// Feature: logs (docs/ux.md §13.3). View kind: logs.
// Actions: res.logs, res.logsPrevious, logs.*, and for the logs view nav.*, filter.open / apply /
// cancel / cycleMode, search.*, select.lines / clear, view.refresh (./actions, eager and small).
// The view, the line list and the container picker load lazily.
import { registerOverlay, registerView } from "../../foundation";
import { CONTAINER_OVERLAY } from "./actions";

export function register(): void {
  registerView({
    kinds: ["logs"],
    component: () => import("./LogsView"),
  });
  registerOverlay(CONTAINER_OVERLAY, () => import("./ContainerPicker"));
}
