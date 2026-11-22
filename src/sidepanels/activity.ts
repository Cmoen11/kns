// What the activity panel knows beyond the features' own stores: when a session or log stream was
// first seen (their stores carry no start time), which panes stream logs, and the history of what
// ended. Eager and event-driven (no timers): it has to run while the panel is closed, or the
// history and the bottom-row count would be empty when it opens.
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import type { Forward } from "../ipc/types";
import { getWorkspace, layoutStore } from "../store/layout";
import { leafIds } from "../store/layout-tree";
import { clearFinishedOperations, useOperations } from "../store/operations";
import { currentView } from "../store/workspace";
import type { PaneId } from "../types";
import { crumbsOf } from "../views/registry";
import { forwardName, getForwards, subscribeForwards, useForwards } from "../views/shell/forwards";
import { forwardHost } from "../views/shell/ports";
import { getSessions, isLiveStatus, subscribeSessions, useSessions, type SessionInfo } from "../views/shell/state";

export interface LogStream {
  pane: PaneId;
  /** what is streamed: the pod, workload or selector */
  title: string;
  container: string;
  since: number;
}

export interface Finished {
  id: number;
  kind: "forward" | "session" | "logs";
  state: "ended" | "error";
  /** untrusted text */
  text: string;
  at: number;
}

/** finished entries kept */
export const FINISHED_CAP = 100;

interface ActivityState {
  logs: readonly LogStream[];
  /** oldest first */
  finished: readonly Finished[];
}

export const activityStore = createStore<ActivityState>(() => ({ logs: [], finished: [] }));
export const useActivity = <T,>(select: (s: ActivityState) => T): T => useStore(activityStore, select);

let seq = 0;
function finish(kind: Finished["kind"], state: Finished["state"], text: string): void {
  const next = [...activityStore.getState().finished, { id: ++seq, kind, state, text, at: Date.now() }];
  if (next.length > FINISHED_CAP) next.splice(0, next.length - FINISHED_CAP);
  activityStore.setState({ finished: next });
}

/** Clears the history, the finished operations included. */
export function clearFinished(): void {
  if (activityStore.getState().finished.length > 0) activityStore.setState({ finished: [] });
  clearFinishedOperations();
}

// ── port-forwards: one that leaves the listing has stopped ──

let forwards: readonly Forward[] = [];
function trackForwards(): void {
  const next = getForwards();
  if (next === forwards) return;
  const ids = new Set(next.map((f) => f.id));
  for (const f of forwards) {
    if (!ids.has(f.id)) finish("forward", "ended", `port-forward ${forwardHost(f)} -> ${forwardName(f)} stopped`);
  }
  forwards = next;
}

// ── shell / attach sessions ──

const sessionStart = new Map<string, number>();
export const sessionStartedAt = (id: string): number | undefined => sessionStart.get(id);

let sessions: Readonly<Record<string, SessionInfo>> = {};
function trackSessions(): void {
  const next = getSessions();
  if (next === sessions) return;
  const now = Date.now();
  for (const [id, s] of Object.entries(next)) {
    const before = sessions[id];
    // a reconnect starts the clock again
    if (isLiveStatus(s.status) && (!before || !isLiveStatus(before.status))) sessionStart.set(id, now);
    if (before && isLiveStatus(before.status) && !isLiveStatus(s.status)) {
      const what = `${s.kind} in ${s.pod}`;
      finish("session", s.status === "error" ? "error" : "ended", s.message ? `${what}: ${s.message}` : `${what} ended`);
    }
  }
  for (const [id, s] of Object.entries(sessions)) {
    if (next[id]) continue;
    sessionStart.delete(id);
    if (isLiveStatus(s.status)) finish("session", "ended", `${s.kind} in ${s.pod} closed`);
  }
  sessions = next;
}

// ── log streams: the panes whose current view is logs ──

function trackLogs(): void {
  const ws = getWorkspace();
  const prev = activityStore.getState().logs;
  const byPane = new Map(prev.map((l) => [l.pane, l]));
  const next: LogStream[] = [];
  let changed = false;
  if (ws) {
    for (const pane of leafIds(ws.root)) {
      const p = ws.panes[pane];
      const view = p && currentView(p);
      if (view?.kind !== "logs") continue;
      // the last crumb is the word "logs": the one before it names the pod, workload or selector
      const crumbs = crumbsOf(view);
      const title = crumbs[Math.max(0, crumbs.length - 2)].label;
      const container = view.container === "*" ? "all containers" : view.container;
      const old = byPane.get(pane);
      if (old && old.title === title && old.container === container) next.push(old);
      else {
        next.push({ pane, title, container, since: old?.since ?? Date.now() });
        changed = true;
      }
    }
  }
  const panes = new Set(next.map((l) => l.pane));
  for (const l of prev) {
    if (panes.has(l.pane)) continue;
    changed = true;
    finish("logs", "ended", `log stream ${l.title} closed`);
  }
  if (changed || next.length !== prev.length || next.some((l, i) => l !== prev[i])) activityStore.setState({ logs: next });
}

let started = false;
/** Called once from register(). */
export function initActivity(): void {
  if (started) return;
  started = true;
  forwards = getForwards();
  sessions = getSessions();
  subscribeForwards(trackForwards);
  subscribeSessions(trackSessions);
  layoutStore.subscribe(trackLogs);
  trackLogs();
}

// ── counts for the badge ──

export interface LiveCounts {
  forwards: number;
  sessions: number;
  logs: number;
  operations: number;
  total: number;
  /** a broken forward: the badge shows the warn glyph */
  broken: boolean;
}

const countLive = (all: Readonly<Record<string, SessionInfo>>): number => {
  let n = 0;
  for (const s of Object.values(all)) if (isLiveStatus(s.status)) n++;
  return n;
};

/** Everything live right now. Each part is a primitive selector: a re-render only when a number changes. */
export function useLiveCounts(): LiveCounts {
  const fw = useForwards((s) => s.list.length);
  const broken = useForwards((s) => s.list.some((f) => f.status === "error"));
  const sh = useSessions(countLive);
  const logs = useActivity((s) => s.logs.length);
  const operations = useOperations((s) => s.list.reduce((n, o) => n + (o.state === "running" ? 1 : 0), 0));
  return { forwards: fw, sessions: sh, logs, operations, total: fw + sh + logs + operations, broken };
}
