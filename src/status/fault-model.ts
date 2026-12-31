// Pure queue model. Each call works within one context. Never infer owners from a
// name suffix or use a previous incarnation of a named object as its baseline.
import type { Finding, Gvr, OwnerRef, Row } from "../ipc/types";
import type { TableSnapshot } from "../store/tables";
import { deriveStatus, isFault, leadingInt, type Status } from "../table/status";
import type { FaultsView, ObjectRef } from "../types";

export const KINDS = ["pods", "deployments", "statefulsets", "daemonsets"] as const;
export type Kind = typeof KINDS[number];
export const KIND: Record<Kind, string> = {
  pods: "Pod", deployments: "Deployment", statefulsets: "StatefulSet", daemonsets: "DaemonSet",
};
export function gvrFor(resource: Kind | "replicasets"): Gvr {
  return { group: resource === "pods" ? "" : "apps", version: "v1", resource };
}

interface Reading extends Status {
  ready?: string;
  restarts: number | null;
  revision?: string;
}
export interface Entry {
  ref: ObjectRef & { uid: string; namespace: string };
  resource: Kind;
  reading: Reading;
  owner?: OwnerRef;
  stale: boolean;
  change?: "New" | "Changed" | "Still failing" | "Still warning" | "Recovered" | "Unknown";
  before?: Reading;
}
export const noPrevious = (item: Entry) => item.resource === "pods" && item.reading.restarts === 0;

export interface Baseline {
  at: number;
  readings: ReadonlyMap<string, Reading>;
}

export function entries(resource: Kind, snap: TableSnapshot, now: number): Entry[] {
  if (!snap.synced || snap.state === "forbidden" || snap.state === "error") return [];
  const stale = snap.stale || snap.state !== "live";
  const columns = new Map(snap.columns.map((col, i) => [col.name.toLowerCase(), i]));
  const gvr = gvrFor(resource);
  const out: Entry[] = [];
  for (const row of snap.rows) {
    if (!row.namespace || !row.uid) continue;
    const get = (column: string) => {
      const cell = row.cells[columns.get(column) ?? -1];
      return cell == null ? undefined : String(cell);
    };
    const created = Date.parse(row.created ?? "");
    const ageSec = Number.isFinite(created) ? Math.max(0, Math.floor((now - created) / 1000)) : null;
    const status = deriveStatus({ resource, get, deleting: !!row.deleting, ageSec });
    const revision = get("revision") ?? row.labels?.["pod-template-hash"] ?? row.labels?.["controller-revision-hash"]
      ?? row.labels?.["app.kubernetes.io/version"] ?? get("images");
    out.push({
      resource, stale, ref: { uid: row.uid, namespace: row.namespace, name: row.name, gvr },
      reading: { state: status?.state ?? "unknown", word: status?.word ?? "Unknown", ready: get("ready"), restarts: leadingInt(get("restarts")), revision },
      owner: row.owners?.find((o) => o.uid),
    });
  }
  return out;
}

export function capture(items: readonly Entry[], at: number): Baseline {
  return { at, readings: new Map(items.map((e) => [e.ref.uid, e.reading])) };
}

export function compare(items: readonly Entry[], base?: Baseline): { rows: Entry[]; unknown: number } {
  const rows: Entry[] = [];
  let unknown = 0;
  const seen = new Set<string>();
  for (const item of items) {
    const a = item.reading;
    const faulty = isFault(a);
    if (!base) {
      if (faulty) rows.push(item);
      continue;
    }
    seen.add(item.ref.uid);
    const before = base.readings.get(item.ref.uid);
    const was = !!before && isFault(before);
    const changed = before && (before.state !== a.state || before.word !== a.word || before.ready !== a.ready ||
      before.restarts !== a.restarts || before.revision !== a.revision);
    if (!faulty && !was && !changed) continue;
    let change: Entry["change"];
    if (item.stale || a.state === "unknown" || before?.state === "unknown") change = "Unknown";
    else if (was && !faulty) change = a.state === "ok" || a.state === "done" ? "Recovered" : "Unknown";
    else if (faulty && !was) change = "New";
    else if (changed) change = "Changed";
    else change = a.state === "error" ? "Still failing" : "Still warning";
    rows.push({ ...item, change, before });
  }
  if (base) {
    for (const [uid, reading] of base.readings) {
      // A missing row may have been deleted or become inaccessible. Never call that a recovery.
      if (!seen.has(uid) && isFault(reading)) unknown++;
    }
  }
  const rank = (item: Entry) => (item.change?.startsWith("Still") ? 3 : 0) +
    (item.reading.state === "error" ? 0 : item.reading.state === "warn" ? 1 : 2);
  rows.sort((a, b) => rank(a) - rank(b) || a.ref.namespace.localeCompare(b.ref.namespace) || a.ref.name.localeCompare(b.ref.name));
  return { rows, unknown };
}

export function matching(rows: readonly Entry[], { level, resource }: Pick<FaultsView, "level" | "resource">, query: string) {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const counts = { error: 0, warn: 0, all: rows.length };
  const kinds = { pods: 0, deployments: 0, statefulsets: 0, daemonsets: 0, all: 0 };
  const shown = rows.filter(({ reading, ref, resource: kind, owner, change }) => {
    if (reading.state === "error" || reading.state === "warn") counts[reading.state]++;
    if (level !== "all" && reading.state !== level) return false;
    kinds.all++;
    kinds[kind]++;
    if (resource && resource !== kind) return false;
    if (!words.length) return true;
    const text = [kind, `${ref.namespace}/${ref.name}`, reading.word, reading.state, owner?.name, change, reading.revision].join(" ").toLowerCase();
    return words.every((w) => text.includes(w));
  });
  return { counts, kinds, shown };
}

export interface GroupMember {
  entry: Entry;
  key: string;
  owner: string;
  affected: number;
  folded: boolean;
}

export function groupByOwner(shown: readonly Entry[], replicas: readonly Row[], expanded: ReadonlySet<string>, cursor?: string): GroupMember[] {
  const rs = new Map(replicas.map((r) => [r.uid, r]));
  const groups = new Map<string, { owner: string; members: Entry[] }>();
  for (const item of shown) {
    const { ref } = item;
    // A workload is its own group even when e.g. Argo manages it.
    let owner = item.resource === "pods" ? item.owner : undefined;
    if (owner?.kind === "ReplicaSet") {
      const match = rs.get(owner.uid);
      if (match?.namespace === ref.namespace) owner = match.owners?.find((o) => o.kind === "Deployment" && o.uid) ?? owner;
    }
    const key = `${ref.namespace}/${owner?.uid ?? ref.uid}`;
    const label = owner ? `${owner.kind} · ${ref.namespace}/${owner.name}` : `${KIND[item.resource]} · ${ref.namespace}/${ref.name}`;
    const group = groups.get(key) ?? { owner: label, members: [] };
    group.members.push(item);
    groups.set(key, group);
  }
  const rows: GroupMember[] = [];
  for (const [key, { members, owner }] of groups) {
    const folded = members.length > 1 && !expanded.has(key);
    const visible = folded ? [members.find((e) => e.ref.uid === cursor) ?? members[0]] : members;
    for (const entry of visible) rows.push({ entry, key, owner, affected: members.length, folded });
  }
  return rows;
}

/** Event rows may combine many observations into a single lastSeen timestamp.
 * Report only the earliest evidence present, never an inferred outage start. */
export function diagnosisContext(findings: readonly Finding[]) {
  let earliest: { at: string; source: string } | undefined;
  let revision: Finding | undefined;
  function observe(at: string | undefined, source: string) {
    if (!at || !Number.isFinite(Date.parse(at))) return;
    if (!earliest || Date.parse(at) < Date.parse(earliest.at)) earliest = { at, source };
  }
  for (const f of findings) {
    if (f.severity === "info") {
      if (f.evidence.some((e) => e.type === "diff" && e.rightRef?.gvr.resource === "replicasets")) revision ??= f;
      continue;
    }
    for (const e of f.evidence) {
      if (e.type === "event" && e.event.type === "Warning") {
        observe(e.event.lastSeen, `${e.event.reason}${e.event.count > 1 ? " · last seen" : ""}`);
      } else if (e.type === "logLine" && /\b(?:error|fatal|panic|exception|failed|critical|oomkilled)\b/i.test(e.text)) {
        observe(e.ts, `${e.container} · ${e.previous ? "previous log" : "log"}`);
      } else if (e.type === "field" && /\/(?:finishedAt|lastTransitionTime)$/.test(e.path)) {
        observe(e.value, e.path.endsWith("finishedAt") ? "container exited" : "condition changed");
      }
    }
  }
  return { earliest, revision };
}
