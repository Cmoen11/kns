import { describe, expect, it } from "vitest";
import type { Finding, OwnerRef, Row } from "../ipc/types";
import type { TableSnapshot } from "../store/tables";
import type { FaultsView } from "../types";
import { capture, compare, diagnosisContext, entries, groupByOwner, matching, type Entry, type Kind } from "./fault-model";

const now = Date.parse("2026-06-01T00:02:00Z");
const base: FaultsView = { kind: "faults", namespace: "*", level: "all" };
const row = (uid: string, cells: Row["cells"], owner?: OwnerRef): Row => ({
  uid, name: uid, namespace: "shop", cells, created: "2026-06-01T00:00:00Z", owners: owner ? [owner] : [],
});
function snapshot(columns: string[], rows: Row[]): TableSnapshot {
  return {
    key: "table", state: "live", stale: false, synced: true, version: 1, rows,
    columns: columns.map((name) => ({ name, type: "string", format: "", description: "", priority: 0 })),
  };
}
const pods = snapshot(["Status", "Ready", "Restarts"], [
  row("checkout", ["CrashLoopBackOff", "0/1", "15 (2m ago)"]),
  row("api", ["Pending", "0/1", "0"]),
  row("worker", ["Running", "1/1", "0"]),
]);
const work = (kind: Kind, ready: string) => entries(kind, snapshot(["Ready"], [row(kind, [ready])]), now);

describe("fault queue", () => {
  it("uses every counted kind and splits the titlebar totals by severity", () => {
    const all = [
      ...entries("pods", pods, now), ...work("deployments", "0/2"), ...work("statefulsets", "1/2"),
      ...entries("daemonsets", snapshot(["Desired", "Ready"], [row("daemonsets", [2, 0])]), now),
    ];
    const { rows } = compare(all);
    const errors = matching(rows, { ...base, level: "error" }, "");
    expect(errors.counts).toEqual({ error: 3, warn: 2, all: 5 });
    expect(errors.kinds).toEqual({ pods: 1, deployments: 1, statefulsets: 0, daemonsets: 1, all: 3 });
    expect(errors.shown).toHaveLength(3);
    expect(matching(rows, { ...base, level: "warn", resource: "pods" }, "pending shop/api").shown.map((r) => r.ref.name)).toEqual(["api"]);
    expect(matching(rows, base, "deploy shop").shown).toHaveLength(1);
    expect(entries("pods", pods, now)[0].reading.restarts).toBe(15);
  });

  it("ages pending pods, hides forbidden cache entries and flags stale data", () => {
    expect(compare(entries("pods", pods, now - 100_000)).rows).toHaveLength(1);
    expect(entries("pods", { ...pods, state: "forbidden" }, now)).toEqual([]);
    expect(entries("pods", { ...pods, synced: false }, now)).toEqual([]);
    expect(entries("pods", { ...pods, state: "reconnecting" }, now).every((e) => e.stale)).toBe(true);
  });

  it("follows ReplicaSet → Deployment UIDs in the same namespace only and keeps a selected child", () => {
    const dep = { kind: "Deployment", uid: "deployments", name: "web", apiVersion: "apps/v1" };
    const rs = { kind: "ReplicaSet", uid: "rs-1", name: "web-a123", apiVersion: "apps/v1" };
    const replica = row(rs.uid, [], dep);
    const a = entries("pods", pods, now)[0];
    const [workload] = work("deployments", "0/2");
    const items = [{ ...workload, ref: { ...workload.ref, name: dep.name } }, { ...a, owner: rs }];
    const folded = groupByOwner(items, [replica], new Set(), a.ref.uid);
    expect(folded).toHaveLength(1);
    expect(folded[0]).toMatchObject({ owner: "Deployment · shop/web", affected: 2, folded: true, entry: { ref: a.ref, owner: rs } });
    expect(groupByOwner(items, [replica], new Set([folded[0].key]))).toHaveLength(2);
    expect(groupByOwner(items, [{ ...replica, namespace: "other" }], new Set())).toHaveLength(2);
    expect(groupByOwner(items, [{ ...replica, uid: "replacement" }], new Set())).toHaveLength(2);
    expect(groupByOwner([...items, { ...a, owner: undefined, ref: { ...a.ref, uid: "another" } }], [replica], new Set())).toHaveLength(2);
  });
});

describe("since baseline", () => {
  const items = entries("pods", pods, now);
  const baseline = capture(items, now);
  const change = (item: Entry) => compare([item], baseline).rows[0]?.change;
  const [error, warning, ok] = items;
  it("distinguishes new, changed, still failing and recovered by UID", () => {
    expect(change(error)).toBe("Still failing");
    expect(change(warning)).toBe("Still warning");
    expect(change(ok)).toBeUndefined();
    expect(change({ ...ok, reading: error.reading })).toBe("New");
    expect(change({ ...error, reading: ok.reading })).toBe("Recovered");
    expect(change({ ...error, reading: { ...error.reading, restarts: 16 } })).toBe("Changed");
    expect(change({ ...ok, reading: { ...ok.reading, revision: "v2" } })).toBe("Changed");
    expect(baseline.at).toBe(now);
  });
  it("never calls lost data, a same-name replacement or a transient state a recovery", () => {
    expect(change({ ...error, stale: true, reading: ok.reading })).toBe("Unknown");
    expect(change({ ...error, reading: { ...ok.reading, state: "terminating" } })).toBe("Unknown");
    const sameName = { ...error, ref: { ...error.ref, uid: "new" } };
    expect(change(sameName)).toBe("New");
    expect(compare([sameName, warning, ok], baseline).unknown).toBe(1);
  });
});

describe("diagnostic chronology", () => {
  const ref = { context: "default", namespace: "shop", name: "api-1", gvr: { group: "apps", version: "v1", resource: "replicasets" } };
  const revision: Finding = {
    severity: "info", title: "revision 7 changed: app v1 → app v2",
    evidence: [{ type: "diff", left: "v1", right: "v2", rightRef: ref }],
  };
  const log = { type: "logLine" as const, pod: "api-worker", container: "main", previous: true };
  it("orders explicit error evidence and separates rollout context", () => {
    const issue: Finding = { severity: "error", title: "CrashLoopBackOff", evidence: [
      { ...log, text: "fatal error", ts: "2026-06-01T01:05:00Z" },
      { ...log, text: "INFO Starting up", ts: "2026-06-01T01:00:00Z" },
      { ...log, text: "panic: unavailable", ts: "2026-06-01T01:02:00Z" },
      { ...log, text: "panic: no time", ts: "unknown" },
    ] };
    expect(diagnosisContext([revision, issue])).toEqual({
      revision, earliest: { at: "2026-06-01T01:02:00Z", source: "main · previous log" },
    });
  });
  it("reports a repeated event's last observation as such and leaves gaps unknown", () => {
    const event = { type: "Warning", reason: "BackOff", count: 5, lastSeen: "2026-06-01T01:05:00Z", message: "", source: "kubelet", objectKind: "Pod", objectName: "worker" };
    expect(diagnosisContext([{ severity: "warn", title: "BackOff", evidence: [{ type: "event", event }] }]).earliest)
      .toEqual({ at: event.lastSeen, source: "BackOff · last seen" });
    expect(diagnosisContext([revision]).earliest).toBeUndefined();
  });
});
