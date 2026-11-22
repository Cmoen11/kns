// Mock of DiagBackend (contract/diag.ts). Owner C (C1 canned diagnoses, C2 timeline/traps/history,
// C3 reach/relations). A1 seeded plausible data so every method resolves.
//
// C1: `mockPodStatus` gives the mock pods a status that matches their table row (mock.ts getJson
// uses it), and `diagnose` derives canned findings from that same object, so the crash card,
// describe and `:why` agree. Log evidence quotes lines the mock logs stream really emits for the
// previous run, so Enter on it lands on a matching line.
import { cleanUntrusted } from "../../ui/untrusted";
import type { DiagBackend, Diagnosis, EventRow, Evidence, Finding, Json, LogLine, ObjRef, PodSeries, RelationNode, TimelineRow, Trap } from "../types";
import { emitMock } from "./events";
import { logsMock } from "./logs";
import { delay, fail, mockId, nowIso } from "./shared";

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

// ── pod status (used by mock.ts getJson) ─────────────────────────────────────

const POD_CHECKED = ["phase", "conditions", "scheduling", "volumes", "init containers", "containers", "image pulls", "config refs", "probes", "previous logs", "events"];
const SVC_CHECKED = ["selector", "endpoints", "targetPort", "events"];
const WORKLOAD_CHECKED = ["conditions", "replicas", "pods of the newest revision", "what changed vs the previous revision", "events"];

const cond = (type: string, status: boolean, reason = "", message = "") => ({ type, status: status ? "True" : "False", lastTransitionTime: ago(3_600_000), reason, message });

/**
 * A pod `status` for the mock table's status word (the pod spec has containers main and sidecar).
 * Running pods whose RESTARTS cell is 2 were OOMKilled once and run again (crash card: `137 OOMKilled`).
 */
export function mockPodStatus(word: string | undefined, restartsCell: string | undefined): Json {
  const restarts = Number.parseInt(restartsCell ?? "0", 10) || 0;
  const running = (name: string, extra: Record<string, Json> = {}) => ({
    name, ready: true, restartCount: 0, image: `ghcr.io/example/${name === "main" ? "app:1.4.2" : "sidecar:0.3.0"}`, state: { running: { startedAt: ago(3_600_000) } }, ...extra,
  });
  const sidecar = running("sidecar");
  switch (word) {
    case "CrashLoopBackOff":
      return {
        phase: "Running",
        conditions: [cond("PodScheduled", true), cond("Ready", false, "ContainersNotReady", "containers with unready status: [main]")],
        containerStatuses: [
          {
            name: "main", ready: false, restartCount: restarts, image: "ghcr.io/example/app:1.4.2",
            state: { waiting: { reason: "CrashLoopBackOff", message: "back-off 5m0s restarting failed container=main" } },
            lastState: { terminated: { exitCode: 1, reason: "Error", startedAt: ago(10 * 60_000 + 3_000), finishedAt: ago(10 * 60_000) } },
          },
          sidecar,
        ],
      };
    case "ImagePullBackOff":
      return {
        phase: "Pending",
        conditions: [cond("PodScheduled", true), cond("Ready", false, "ContainersNotReady")],
        containerStatuses: [
          { name: "main", ready: false, restartCount: 0, image: "ghcr.io/example/app:1.4.2", state: { waiting: { reason: "ImagePullBackOff", message: 'Back-off pulling image "ghcr.io/example/app:1.4.2"' } } },
          sidecar,
        ],
      };
    case "Pending":
      return {
        phase: "Pending",
        conditions: [cond("PodScheduled", false, "Unschedulable", "0/1 nodes are available: 1 Insufficient memory. preemption: 0/1 nodes are available: 1 No preemption victims found for incoming pod.")],
      };
    case "ContainerCreating":
      return {
        phase: "Pending",
        conditions: [cond("PodScheduled", true), cond("Ready", false, "ContainersNotReady")],
        containerStatuses: [{ name: "main", ready: false, restartCount: 0, state: { waiting: { reason: "ContainerCreating" } } }, { ...sidecar, ready: false, state: { waiting: { reason: "ContainerCreating" } } }],
      };
    case "Completed":
      return {
        phase: "Succeeded",
        conditions: [cond("PodScheduled", true), cond("Ready", false, "PodCompleted")],
        containerStatuses: [
          { name: "main", ready: false, restartCount: 0, state: { terminated: { exitCode: 0, reason: "Completed", startedAt: ago(2 * 3_600_000), finishedAt: ago(2 * 3_600_000 - 12_000) } } },
          { name: "sidecar", ready: false, restartCount: 0, state: { terminated: { exitCode: 0, reason: "Completed", startedAt: ago(2 * 3_600_000), finishedAt: ago(2 * 3_600_000 - 12_000) } } },
        ],
      };
    default: {
      const oom = restarts === 2;
      return {
        phase: "Running",
        conditions: [cond("PodScheduled", true), cond("Ready", true, "Ready")],
        containerStatuses: [
          oom
            ? running("main", {
                restartCount: 2,
                state: { running: { startedAt: ago(3 * 60_000) } },
                lastState: { terminated: { exitCode: 137, reason: "OOMKilled", startedAt: ago(3 * 60_000 + 41_000), finishedAt: ago(3 * 60_000) } },
              })
            : running("main", { restartCount: restarts }),
          sidecar,
        ],
      };
    }
  }
}

// ── canned diagnoses ─────────────────────────────────────────────────────────

type O = { [k: string]: Json };
const obj = (v: Json | undefined): O | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? v : null);
const list = (v: Json | undefined): O[] => (Array.isArray(v) ? v.map(obj).filter((x): x is O => x !== null) : []);
const str = (v: Json | undefined): string => (typeof v === "string" ? v : "");

function event(ref: ObjRef, type: string, reason: string, message: string, kind = "Pod"): EventRow {
  return { type, reason, message, count: 4, lastSeen: ago(60_000), source: "kubelet", objectKind: kind, objectName: ref.name, namespace: ref.namespace };
}

/** The last lines of the previous run, as the mock logs stream emits them (ANSI stripped, as Rust does). */
function previousLines(ref: ObjRef, container: string, n = 3): Promise<LogLine[]> {
  return new Promise((resolve) => {
    const lines: LogLine[] = [];
    let stop = () => {};
    stop = logsMock.streamLogs(
      { context: ref.context, targets: [{ namespace: ref.namespace ?? "default", pod: ref.name, container }], follow: false, previous: true, tailLines: 200 },
      (e) => {
        if (e.type === "lines") lines.push(...e.lines);
        if (e.type === "end") {
          stop();
          resolve(lines.slice(-n));
        }
      },
    );
  });
}

const secondsBetween = (a: string, b: string) => Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 1000));

async function podFindings(ref: ObjRef, pod: Json): Promise<Finding[]> {
  const status = obj(obj(pod)?.status);
  const out: Finding[] = [];
  const scheduled = list(status?.conditions).find((c) => c.type === "PodScheduled");
  if (scheduled?.status === "False") {
    const msg = str(scheduled.message);
    out.push({
      severity: "error",
      title: "not scheduled: Insufficient memory (1 of 1 nodes)",
      evidence: [{ type: "event", event: event(ref, "Warning", "FailedScheduling", msg) }, { type: "field", ref, path: "/status/conditions/0/message", value: msg }],
    });
  }
  for (const [i, cs] of list(status?.containerStatuses).entries()) {
    const name = str(cs.name);
    const waiting = obj(obj(cs.state)?.waiting);
    const last = obj(obj(cs.lastState)?.terminated);
    const restarts = typeof cs.restartCount === "number" ? cs.restartCount : 0;
    if (waiting?.reason === "ImagePullBackOff") {
      out.push({
        severity: "error",
        title: `container ${name}: image pull fails (ImagePullBackOff): ${str(cs.image)}`,
        detail: str(waiting.message),
        evidence: [
          { type: "field", ref, path: `/spec/containers/${i}/image`, value: str(cs.image) },
          { type: "event", event: event(ref, "Warning", "Failed", `Failed to pull image "${str(cs.image)}": manifest unknown`) },
        ],
      });
    } else if (last) {
      const code = typeof last.exitCode === "number" ? last.exitCode : 0;
      const lived = secondsBetween(str(last.startedAt), str(last.finishedAt));
      const oom = last.reason === "OOMKilled";
      const crashloop = waiting?.reason === "CrashLoopBackOff";
      const logs = await previousLines(ref, name);
      const evidence: Evidence[] = [
        { type: "field", ref, path: `/status/containerStatuses/${i}/lastState/terminated/exitCode`, value: String(code) },
        ...logs.map((l): Evidence => ({ type: "logLine", pod: ref.name, container: name, previous: true, ts: l.ts, text: cleanUntrusted(l.text) })),
      ];
      if (crashloop) evidence.push({ type: "event", event: event(ref, "Warning", "BackOff", `Back-off restarting failed container ${name} in pod ${ref.name}`) });
      out.push({
        severity: crashloop ? "error" : "warn",
        title: oom ? `container ${name} was OOMKilled (exit ${code}) after ${lived}s` : `container ${name} restarts: last exit ${code} (${str(last.reason) || "Error"}) after ${lived}s`,
        detail: oom
          ? `SIGKILL: killed by the OOM killer or after the grace period; ${restarts} restarts, running again now; no memory limit on the container: the node ran out of memory`
          : `application error; CrashLoopBackOff, ${restarts} restarts`,
        evidence,
      });
    }
  }
  const ready = list(status?.conditions).find((c) => c.type === "Ready");
  if (!out.length && status?.phase === "Running" && ready?.status === "False") {
    out.push({ severity: "warn", title: "pod is not ready", detail: str(ready.reason), evidence: [{ type: "field", ref, path: "/status/conditions/1", value: str(ready.message) }] });
  }
  if (!out.some((f) => f.severity === "error") && status?.phase === "Pending") {
    out.push({ severity: "info", title: "pod is Pending", evidence: [{ type: "field", ref, path: "/status/phase", value: "Pending" }] });
  }
  return out;
}

const rank = { error: 0, warn: 1, info: 2 } as const;
const sorted = (f: Finding[]) => [...f].sort((a, b) => rank[a.severity] - rank[b.severity]);

async function diagnosis(ref: ObjRef): Promise<Diagnosis> {
  const done = (findings: Finding[], checked: string[]): Diagnosis => ({ ref, findings: sorted(findings), checked, at: nowIso(), redactions: { count: 0, byRule: {} } });
  const { mockBackend } = await import("../mock");
  const r = ref.gvr.resource;
  if (ref.gvr.group === "" && r === "pods") return done(await podFindings(ref, await mockBackend.getJson(ref)), POD_CHECKED);
  if (ref.gvr.group === "" && r === "services") {
    // the selector is `app=<service name>`: podsFor matches on the first word of the name, so a
    // Service like schema-registry or kafka-ui selects no pod here
    const app = ref.name;
    const pods = (await mockBackend.podsFor(ref)).filter((p) => p.name.startsWith(`${app}-`));
    if (pods.length === 0) {
      return done([{ severity: "error", title: "selector matches 0 pods", detail: `app=${app}`, evidence: [{ type: "field", ref, path: "/spec/selector", value: `app=${app}` }] }], SVC_CHECKED);
    }
    const unready = pods.filter((p) => p.phase !== "Running" && p.phase !== "Succeeded");
    const podRef = (name: string): ObjRef => ({ context: ref.context, gvr: { group: "", version: "v1", resource: "pods" }, namespace: ref.namespace, name });
    return done(
      unready.length
        ? [{ severity: unready.length === pods.length ? "error" : "warn", title: `${unready.length} of ${pods.length} pods not ready`, detail: "pods that are not ready get no traffic", evidence: unready.slice(0, 3).map((p) => ({ type: "object", ref: podRef(p.name) })) }]
        : [],
      SVC_CHECKED,
    );
  }
  if (ref.gvr.group === "apps" && ["deployments", "statefulsets", "daemonsets", "replicasets"].includes(r)) {
    const pods = await mockBackend.podsFor(ref);
    const podRef = (name: string): ObjRef => ({ context: ref.context, gvr: { group: "", version: "v1", resource: "pods" }, namespace: ref.namespace, name });
    const findings: Finding[] = [];
    let ready = 0;
    for (const p of pods) {
      const pr = podRef(p.name);
      const f = (await podFindings(pr, await mockBackend.getJson(pr))).filter((x) => x.severity !== "info");
      const worst = sorted(f)[0];
      if (!worst || worst.severity === "warn") ready++;
      if (worst && findings.length < 3) findings.push({ ...worst, title: `pod ${p.name}: ${worst.title}`, evidence: [{ type: "object", ref: pr }, ...worst.evidence] });
    }
    if (ready < pods.length) findings.unshift({ severity: ready === 0 ? "error" : "warn", title: `${ready} of ${pods.length} pods ready`, evidence: [] });
    if (r === "deployments" && findings.some((f) => f.severity !== "info")) {
      const app = ref.name;
      const rs = (name: string): ObjRef => ({ context: ref.context, gvr: { group: "apps", version: "v1", resource: "replicasets" }, namespace: ref.namespace, name });
      // the newest ReplicaSet is the pods' owner; the previous one is made up (the mock keeps one per app)
      const first = pods[0] ? obj(await mockBackend.getJson(podRef(pods[0].name))) : null;
      const newest = str(list(obj(first?.metadata)?.ownerReferences)[0]?.name) || `${app}-6d4f9c8b7`;
      findings.push({
        severity: "info",
        title: "revision 7 changed: containers[main].image ghcr.io/example/app:1.4.1 → ghcr.io/example/app:1.4.2",
        detail: `compared with revision 6 (${app}-5f7c9d8b1)`,
        evidence: [{ type: "diff", left: "spec.containers[main].image: ghcr.io/example/app:1.4.1", right: "spec.containers[main].image: ghcr.io/example/app:1.4.2", leftRef: rs(`${app}-5f7c9d8b1`), rightRef: rs(newest) }],
      });
    }
    return done(findings, WORKLOAD_CHECKED);
  }
  return done([], [`no rules for ${r} yet (pods, workloads and Services)`]);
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
  diagnose: (ref) => diagnosis(ref).then((d) => delay(d, 150)),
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
