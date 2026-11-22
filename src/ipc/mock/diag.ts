// Mock of DiagBackend (contract/diag.ts). Owner C (C1 canned diagnoses, C2 timeline/traps/history,
// C3 reach/relations). A1 seeds plausible data so every method resolves.
import type { DiagBackend, Diagnosis, ObjRef, PodSeries, RelationNode, TimelineRow, Trap } from "../types";
import { emitMock } from "./events";
import { delay, fail, mockId, nowIso } from "./shared";

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

function diagnosis(ref: ObjRef): Diagnosis {
  const checked = ["phase", "conditions", "containers", "events"];
  if (ref.gvr.resource === "services") {
    return {
      ref,
      findings: [{ severity: "error", title: "selector matches 0 pods", detail: `app=${ref.name}`, evidence: [{ type: "object", ref }] }],
      checked: ["selector", "endpoints", "targetPort"],
      at: nowIso(),
    };
  }
  if (ref.name.startsWith("worker") || ref.name.startsWith("crashy")) {
    return {
      ref,
      findings: [
        {
          severity: "error",
          title: "container main restarts: last exit 1 (Error) after 3s",
          detail: "CrashLoopBackOff, 12 restarts",
          evidence: [
            { type: "logLine", pod: ref.name, container: "main", previous: true, ts: ago(60_000), text: "panic: missing env KAFKA_BOOTSTRAP_SERVERS" },
            { type: "field", ref, path: "/status/containerStatuses/0/lastState/terminated/exitCode", value: "1" },
          ],
        },
      ],
      checked,
      at: nowIso(),
    };
  }
  return { ref, findings: [], checked, at: nowIso() };
}

function timeline(ref: ObjRef): TimelineRow[] {
  const sources: TimelineRow["source"][] = ["event", "replicaSet", "container", "hpa", "flux", "journal"];
  return Array.from({ length: 30 }, (_, i) => ({
    at: ago((30 - i) * 120_000),
    source: sources[i % sources.length],
    what: i % 5 === 0 ? "Back-off restarting failed container main" : `step ${i + 1} on ${ref.name}`,
    ref,
    severity: i % 5 === 0 ? "warn" : "info",
  }));
}

const traps = new Map<string, Trap>();
const bundles = new Map<string, string>();
const journal = new Map<string, boolean>();

function relations(ref: ObjRef): RelationNode {
  const node = (resource: string, name: string, relation: RelationNode["relation"], children: RelationNode[] = []): RelationNode => ({
    ref: { ...ref, gvr: { group: resource === "deployments" || resource === "replicasets" ? "apps" : "", version: "v1", resource }, name },
    kind: resource,
    relation,
    children,
  });
  return {
    ref,
    kind: ref.gvr.resource,
    relation: "self",
    status: "Running",
    children: [
      node("replicasets", `${ref.name}-6d4f9`, "owner", [node("deployments", ref.name, "owner")]),
      node("services", ref.name, "traffic"),
      node("configmaps", `${ref.name}-config`, "uses"),
    ],
  };
}

export const diagMock: DiagBackend = {
  diagnose: (ref) => delay(diagnosis(ref), 150),
  timeline: (ref) => delay(timeline(ref)),
  journalSet: (context, on) => {
    journal.set(context, on);
    emitMock({ type: "journal", context, rows: 0 });
    return delay(undefined);
  },
  journalStatus: () => delay({ contexts: [...journal].map(([context, on]) => ({ context, on, rows: on ? 12 : 0, bytes: on ? 4096 : 0 })) }),
  trapArm: (ref, opts) => {
    const trap: Trap = { id: mockId("t"), ref, armedAt: nowIso(), until: opts.until, triggers: opts.triggers, fired: [] };
    traps.set(trap.id, trap);
    return delay(trap);
  },
  trapList: () => delay([...traps.values()]),
  trapDisarm: (id) => {
    traps.delete(id);
    return delay(undefined);
  },
  bundleGet: (id) => (bundles.has(id) ? delay(bundles.get(id) ?? "") : fail("NotFound", `bundle ${id} not found`, 404)),
  podMetricsHistory: (_context, namespace) => {
    const series: PodSeries[] = ["web-6d4f9-abcde", "api-7c8d-fghij"].map((name, k) => ({
      namespace: namespace ?? "default",
      name,
      samples: Array.from({ length: 40 }, (_, i) => ({ at: Date.now() - (40 - i) * 15_000, cpuMilli: 20 + ((i * 7 + k * 13) % 50), memBytes: (64 + ((i * 3 + k) % 40)) * 1048576 })),
    }));
    return delay(series);
  },
  reach: (from, to, port) =>
    delay({
      from,
      to,
      port,
      steps: [
        { name: "service exists", ok: true, detail: `${to.name}` },
        { name: "endpoints ready", ok: true, detail: "1 ready" },
        { name: "port matches", ok: true, detail: `${port ?? 80}` },
        { name: "network policy", ok: null, detail: "no policies in namespace (by standard rules)" },
      ],
      ok: true,
    }),
  reachProbe: (_from, to, port) => delay({ ok: true, command: `nc -z -w2 ${to.name} ${port}`, output: "" }, 400),
  relations: (ref) => delay(relations(ref)),
};
