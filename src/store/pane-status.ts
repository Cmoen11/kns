// Per-pane status a view reports to its header (docs/ux.md §11.1): the watch glyph.
// Kept out of the workspace: it is live state, never persisted.
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import type { WatchState } from "../ipc/types";
import type { PaneId } from "../types";

export type PaneWatch = WatchState | "stale";

export interface PaneStatus {
  /** null = the view has no watch (doc, shell, tools): no glyph */
  watch: PaneWatch | null;
  /** why the watch is not live (forbidden, error) */
  message?: string;
}

const NONE: PaneStatus = { watch: null };
const store = createStore<Record<PaneId, PaneStatus>>(() => ({}));

/** Called by views (useTable does it for tables). */
export function setPaneStatus(pane: PaneId, status: PaneStatus): void {
  const all = store.getState();
  const cur = all[pane] ?? NONE;
  if (cur.watch === status.watch && cur.message === status.message) return;
  const next = { ...all };
  if (status.watch === null) delete next[pane];
  else next[pane] = status;
  store.setState(next, true);
}

export const getPaneStatus = (pane: PaneId): PaneStatus => store.getState()[pane] ?? NONE;
export const usePaneStatus = (pane: PaneId): PaneStatus => useStore(store, (s) => s[pane] ?? NONE);
/** Every pane that reports a watch (the activity panel's health group). */
export const usePaneStatuses = (): Readonly<Record<PaneId, PaneStatus>> => useStore(store);
