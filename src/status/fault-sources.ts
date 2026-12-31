// The queue reuses the live tables. A second pane with the same query shares its
// lease, and ReplicaSets are needed only while grouping by owner.
import { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { noteAllForbidden, useTeamWide } from "../catalog/teamwide";
import { setPaneStatus, tables, useTable, type PaneWatch } from "../foundation";
import { capture, entries, gvrFor, KINDS, type Baseline, type Entry, type Kind } from "./fault-model";
import { useHealth } from "./health";

const baselines = createStore<ReadonlyMap<string, Baseline>>(() => new Map());

export function useBaseline(scope: string) {
  const baseline = useStore(baselines, (s) => s.get(scope));
  function save(items: readonly Entry[]) {
    // Only status, restart and revision metadata. No logs or objects on disk.
    const latest = new Map([...baselines.getState()].filter(([key]) => key !== scope).slice(-3));
    latest.set(scope, capture(items, Date.now()));
    baselines.setState(latest, true);
  }
  return { baseline, save };
}

function useSource(resource: Kind | "replicasets", context: string, namespace: string, visible: boolean, active = true) {
  const gvr = useMemo(() => gvrFor(resource), [resource]);
  const all = namespace === "*";
  const healthScope = useHealth((s) => all && context === s.snapshot?.context ? s.limited : null);
  const team = useTeamWide(context, active && all, gvr);
  const scope = healthScope ?? team;
  const snap = useTable(context && active ? { context, gvr, namespace: all ? undefined : namespace, namespaces: scope ? [...scope] : undefined } : null, { live: visible });
  useEffect(() => {
    if (all && snap.state === "forbidden" && !scope) noteAllForbidden(context, gvr);
  }, [all, snap.state, scope, context, gvr]);
  return {
    resource, scope, snap,
    live: !snap.stale && snap.state === "live" && snap.synced,
    state: snap.stale ? "stale" : snap.state === "live" && !snap.synced ? "syncing" : snap.state,
  } as const;
}

export function useFaultSources(pane: string, context: string, namespace: string, visible: boolean, grouped: boolean) {
  const pods = useSource("pods", context, namespace, visible);
  const deploy = useSource("deployments", context, namespace, visible);
  const sets = useSource("statefulsets", context, namespace, visible);
  const daemon = useSource("daemonsets", context, namespace, visible);
  const rs = useSource("replicasets", context, namespace, visible, grouped);
  const sources = [pods, deploy, sets, daemon];
  const scope = JSON.stringify([context, namespace, sources.map((s) => s.scope)]);
  const limited = sources.find((s) => s.scope)?.scope;
  const live = sources.every((s) => s.live);
  const loading = sources.some((s) => s.state === "syncing");
  const denied = sources.some((s) => s.state === "forbidden");
  const problems = sources.filter((s) => !s.live);
  const unavailable = new Set(problems.filter((s) => !s.snap.synced || s.state === "forbidden" || s.state === "error").map((s) => s.resource));
  const lastConfirmed = useRef<{ scope: string; at: number } | null>(null);
  useEffect(() => {
    if (live) lastConfirmed.current = { scope, at: Date.now() };
  }, [live, scope, pods.snap, deploy.snap, sets.snap, daemon.snap]);
  const watch: PaneWatch = problems[0]?.state ?? "live";
  const message = problems.map((s) => `${s.resource} ${s.state}`).join(" · ");
  const details = problems.map((s) => s.snap.message).filter(Boolean).join(" · ");
  useEffect(() => {
    setPaneStatus(pane, { watch, message: message || undefined });
    return () => setPaneStatus(pane, { watch: null });
  }, [pane, watch, message]);

  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!visible) return;
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [visible]);
  const snapshots = [pods.snap, deploy.snap, sets.snap, daemon.snap];
  const items = useMemo(() => KINDS.flatMap((kind, i) => entries(kind, snapshots[i], now)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pods.snap, deploy.snap, sets.snap, daemon.snap, now]);
  function refresh() {
    for (const source of grouped ? [...sources, rs] : sources) if (source.snap.key) tables().refresh(source.snap.key);
  }
  return {
    items, scope, limited, live, loading, denied, message, details, refresh, unavailable,
    confirmedAt: lastConfirmed.current?.scope === scope ? lastConfirmed.current.at : null,
    replicas: rs.live ? rs.snap.rows : null, rsState: rs.state,
  };
}
