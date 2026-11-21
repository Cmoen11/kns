// Port-forward state (docs/ux.md §13.5): one shared listing, polled while somebody looks at it.
// Small and eager: the bottom-row indicator reads it. The manager view is a lazy chunk.
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { backend, engine, toast, toasts } from "../../foundation";
import { isTauri } from "../../ipc";
import type { BackendError, Forward, ForwardQuery } from "../../ipc/types";
import type { ObjectRef, PaneId } from "../../types";
import { forwardHost, forwardsChanged, newlyBroken } from "./ports";

interface ForwardsState {
  /** sorted: namespace, pod, remote port */
  list: readonly Forward[];
  loaded: boolean;
  /** the last listing failed (shown in the manager, never toasted per tick) */
  error: string | null;
  /** cursor per manager pane: the forward id, and its index as the fallback when that id goes away */
  cursors: Record<PaneId, { id: string; index: number }>;
}

const store = createStore<ForwardsState>(() => ({ list: [], loaded: false, error: null, cursors: {} }));

export const useForwards = <T,>(select: (s: ForwardsState) => T): T => useStore(store, select);
export const getForwards = (): readonly Forward[] => store.getState().list;
export const subscribeForwards = (fn: () => void): (() => void) => store.subscribe(fn);

/** What only this window knows about a forward: when it first saw it and what it was started from. */
export interface ForwardMeta {
  at: number;
  /** e.g. "service/web": the row the forward was started on */
  origin?: string;
  /** the pod as an object reference (with uid when known), for the jump to the target */
  pod?: ObjectRef;
}
const meta = new Map<string, ForwardMeta>();
export const forwardMeta = (id: string): ForwardMeta | undefined => meta.get(id);

const errorText = (e: unknown): string =>
  typeof e === "object" && e !== null && "message" in e ? String((e as BackendError).message) : String(e);

const order = (a: Forward, b: Forward): number =>
  a.namespace.localeCompare(b.namespace) || a.pod.localeCompare(b.pod) || a.remotePort - b.remotePort || a.id.localeCompare(b.id);

function apply(raw: Forward[]): void {
  const next = [...raw].sort(order);
  const s = store.getState();
  const now = Date.now();
  const ids = new Set<string>();
  for (const f of next) {
    ids.add(f.id);
    if (!meta.has(f.id)) meta.set(f.id, { at: now });
  }
  for (const id of [...meta.keys()]) if (!ids.has(id)) meta.delete(id);
  // one toast per forward, on the transition to error
  for (const f of newlyBroken(s.list, next)) {
    toast({ kind: "warn", text: `Port-forward ${f.pod}:${f.remotePort} broke${f.message ? `: ${f.message}` : ""}` });
  }
  if (!s.loaded || s.error !== null || forwardsChanged(s.list, next)) store.setState({ list: next, loaded: true, error: null });
  // pf.stop / pf.copyAddress / nav.open are enabled by "a row exists": refresh the hint row
  if ((s.list.length === 0) !== (next.length === 0)) engine.invalidate();
  retime();
}

let inflight: Promise<void> | null = null;

export function refreshForwards(): Promise<void> {
  inflight ??= backend
    .listForwards()
    .then(apply, (e: unknown) => {
      const error = errorText(e);
      if (store.getState().error !== error) store.setState({ error, loaded: true });
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

// ── polling: 2s while a manager is visible, 5s while forwards exist (to notice a broken one), else off ──

const VIEW_MS = 2000;
const IDLE_MS = 5000;
let viewers = 0;
let timer: ReturnType<typeof setInterval> | null = null;
let period = 0;

function retime(): void {
  const want = viewers > 0 ? VIEW_MS : store.getState().list.length > 0 ? IDLE_MS : 0;
  if (want === period) return;
  period = want;
  if (timer) clearInterval(timer);
  timer = want
    ? setInterval(() => {
        if (viewers === 0 && typeof document !== "undefined" && document.visibilityState === "hidden") return;
        void refreshForwards();
      }, want)
    : null;
}

/** Call while a manager view is visible; returns the release function. */
export function watchForwards(): () => void {
  viewers++;
  retime();
  void refreshForwards();
  return () => {
    viewers = Math.max(0, viewers - 1);
    retime();
  };
}

// ── mutations ──

export async function startForward(query: ForwardQuery, info: Omit<ForwardMeta, "at"> = {}): Promise<Forward> {
  const f = await backend.startForward(query);
  meta.set(f.id, { at: Date.now(), ...info });
  void refreshForwards();
  return f;
}

/** Tier 0 (§13.5): local, no confirm, a toast with undo that starts the same forward again. */
export async function stopForward(f: Forward): Promise<void> {
  const info = meta.get(f.id);
  try {
    await backend.stopForward(f.id);
  } catch (e) {
    toasts.error(`Could not stop the port-forward: ${errorText(e)}`);
    return;
  }
  void refreshForwards();
  toast({
    kind: "ok",
    text: `Stopped port-forward ${forwardHost(f)} -> ${f.pod}:${f.remotePort}`,
    undo: async () => {
      try {
        await startForward(
          { context: f.context, namespace: f.namespace, pod: f.pod, remotePort: f.remotePort, localPort: f.localPort, address: f.address },
          { origin: info?.origin, pod: info?.pod },
        );
      } catch (e) {
        toasts.error(`Could not restart the port-forward: ${errorText(e)}`);
      }
    },
  });
}

// ── cursor (per manager pane) ──

export function cursorIndex(s: ForwardsState, pane: PaneId): number {
  if (s.list.length === 0) return -1;
  const c = s.cursors[pane];
  if (!c) return 0;
  const i = s.list.findIndex((f) => f.id === c.id);
  return i >= 0 ? i : Math.min(c.index, s.list.length - 1);
}

export function cursorForward(pane: PaneId): Forward | undefined {
  const s = store.getState();
  return s.list[cursorIndex(s, pane)];
}

export function setCursor(pane: PaneId, index: number): void {
  const s = store.getState();
  if (s.list.length === 0) return;
  const i = Math.min(s.list.length - 1, Math.max(0, index));
  const cur = s.cursors[pane];
  if (cur && cur.id === s.list[i].id && cur.index === i) return;
  store.setState({ cursors: { ...s.cursors, [pane]: { id: s.list[i].id, index: i } } });
}

export function moveCursor(pane: PaneId, delta: number): void {
  const s = store.getState();
  setCursor(pane, cursorIndex(s, pane) + delta);
}

export function forgetCursor(pane: PaneId): void {
  const s = store.getState();
  if (!s.cursors[pane]) return;
  const { [pane]: _gone, ...rest } = s.cursors;
  store.setState({ cursors: rest });
}

// ── leaving the app ──

/** Opens a URL in the system browser. Pointer-only today: the keymap has no action for it. */
export async function openExternal(url: string): Promise<void> {
  if (isTauri) {
    try {
      const opener = await import("@tauri-apps/plugin-opener");
      await opener.openUrl(url);
      return;
    } catch {
      /* the opener capability is not granted: try the webview */
    }
  }
  // with noopener the return value is always null, so a blocked popup cannot be told apart
  window.open(url, "_blank", "noopener,noreferrer");
}
