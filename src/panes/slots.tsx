// Pane header slots (docs/ux.md §11.1). A view renders its filter chips, state labels and count
// into its own pane's header through a portal, so that state never has to live in the foundation.
import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

export type PaneSlotName =
  /** after the crumbs: filter chips, the filter input */
  | "chips"
  /** right side: FAV n, UNSORTED, FOLLOW, WRAP, TS, container ... (Etikett labels) */
  | "labels"
  /** right side, before the watch glyph: `shown/total` or `3 marked` */
  | "count";

export type PaneSlots = Record<PaneSlotName, HTMLElement | null>;

export const PaneSlotContext = createContext<PaneSlots>({ chips: null, labels: null, count: null });

/**
 * Renders children into a slot of the header of the pane this view lives in.
 *
 *   <PaneSlot name="count">{shown}/{total}</PaneSlot>
 */
export function PaneSlot({ name, children }: { name: PaneSlotName; children: ReactNode }) {
  const node = useContext(PaneSlotContext)[name];
  return node ? createPortal(children, node) : null;
}
