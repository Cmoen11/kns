// Health is window-scoped, but the focused pane can be on a different cluster. Always
// carry the origin into openInContext, which preserves the other pane in that case.
import { focusedPane, openInContext } from "../store/layout";
import type { FaultsView, PaneId } from "../types";
import { getHealth } from "./health";

type NewPane = "right" | "down" | null;
export function openFaults(namespace: string, newPane: NewPane, context: string | undefined, level: FaultsView["level"] = "all"): PaneId | null {
  if (!context || getHealth().snapshot?.context !== context) return null;
  return openInContext({ kind: "faults", namespace, level }, context, { newPane, follow: false });
}

export type Preview = "why" | "logs" | "previous" | "timeline";
export interface FaultController {
  move(delta: number): void;
  preview(mode: Preview): void;
  inspect(): void;
  open(newPane: NewPane): void;
  canOpen: true | string;
  canPreview: true | string;
  refresh(): void;
  filter(action: "open" | "apply" | "cancel" | "clearText" | "clear"): void;
  canClear: boolean;
  group(): void;
  expand(uid?: string): void;
  canExpand: boolean;
  level(value?: string): void;
  kind(value?: string): void;
  capture(): void;
  canCapture: boolean;
  changes(): void;
  hasBaseline: boolean;
}

const controllers = new Map<PaneId, FaultController>();
export function setFaultController(pane: PaneId, controller: FaultController): () => void {
  controllers.set(pane, controller);
  return () => { controllers.delete(pane); };
}
export const faultController = () => controllers.get(focusedPane() ?? "");
