// Mock of DevBackend (contract/dev.ts). Owner B-dev.
// Seeds: a human, approved set `personlig` and an agent-authored, unapproved set `collectors-dev`.
// deploy/collector in personlig has 14 env keys (9 from secrets), 3 dependencies (kafka with a LOCAL
// listener, schema-registry, postgres) and one side effect (the consumer group).
import type { DevBackend, DevForward, DevSet, DevSetDraft, EnvExportResult, EnvReport, EnvRow, EnvSpec, Forward, ObjRef, Rewrite } from "../types";
import { mockSaveDialog } from "./dialog";
import { emitMock } from "./events";
import { mockStartForward, registerMockObjects } from "./fwd";
import { delay, fail, mockForwards, mockHash, mockId, nowIso } from "./shared";

const DEPLOY = { group: "apps", version: "v1", resource: "deployments" };
registerMockObjects("deployments", [{ namespace: "personlig", name: "collector", cells: ["1/1", 1, 1, "12d"] }]);

/** sha256 stand-in over everything except name, updatedAt, origin, approvedHash, hash, approvedSnapshot. */
export function devSetHash(set: Omit<DevSet, "hash" | "updatedAt"> | DevSet): string {
  const { name: _n, origin: _o, approvedHash: _a, approvedSnapshot: _s, ...rest } = set as DevSet;
  const { hash: _h, updatedAt: _u, ...content } = rest;
  return mockHash(content);
}

const kafkaFwd: DevForward = { key: "kafka", target: { kind: "service", namespace: "kafka", name: "kafka" }, remotePort: 9094, localPort: 9094, pin: true, label: "kafka" };
const registryFwd: DevForward = { key: "schema-registry", target: { kind: "service", namespace: "kafka", name: "schema-registry" }, remotePort: 8081, localPort: 18081, pin: true };
const postgresFwd: DevForward = { key: "postgres", target: { kind: "service", namespace: "redm-mcp", name: "postgres" }, remotePort: 5432, localPort: 15432, pin: true };
const rewrites: Rewrite[] = [
  { match: { service: "kafka", namespace: "kafka", port: 9092 }, to: { forward: "kafka" } },
  { match: { service: "schema-registry", namespace: "kafka", port: 8081 }, to: { forward: "schema-registry" } },
  { match: { service: "postgres", namespace: "redm-mcp", port: 5432 }, to: { forward: "postgres" } },
];
const collectorEnv: EnvSpec = {
  workload: { gvr: DEPLOY, namespace: "personlig", name: "collector" },
  container: "collector",
  overrides: [{ key: "SPRING_KAFKA_CONSUMER_GROUP_ID", value: "collector-local-me" }],
  format: "dotenv",
};

function seal(set: Omit<DevSet, "hash">, approved: boolean): DevSet {
  const hash = devSetHash(set);
  const full: DevSet = { ...set, hash };
  if (!approved) return full;
  const { approvedSnapshot: _s, ...snapshot } = { ...full, approvedHash: hash };
  return { ...full, approvedHash: hash, approvedSnapshot: snapshot };
}

const sets = new Map<string, DevSet>();
for (const s of [
  seal({ id: "ds-personlig", name: "personlig", context: "default", forwards: [kafkaFwd, postgresFwd], rewrites: [rewrites[0], rewrites[2]], autoStart: false, origin: { by: "user" }, updatedAt: nowIso() }, true),
  seal(
    { id: "ds-collectors-dev", name: "collectors-dev", context: "default", forwards: [kafkaFwd, registryFwd, postgresFwd], rewrites, env: collectorEnv, autoStart: false, origin: { by: "agent", client: "claude-code", at: nowIso() }, updatedAt: nowIso() },
    false,
  ),
]) {
  sets.set(s.id, s);
}

/** Saves a draft as `origin` (agents: same rules as Rust's devset::save for ownership and stripping). */
export function mockSaveDevSet(draft: DevSetDraft, origin: DevSet["origin"]): { set: DevSet; warnings: string[] } {
  if (!/^[a-z0-9-]{1,40}$/.test(draft.name)) throw { code: 0, reason: "Invalid", message: `a set name is 1-40 of a-z 0-9 -, not "${draft.name}"` };
  const ports = draft.forwards.map((f) => f.localPort);
  if (new Set(ports).size !== ports.length) throw { code: 0, reason: "Invalid", message: "a local port is used twice" };
  const prev = draft.id ? sets.get(draft.id) : undefined;
  if (origin.by === "agent" && prev && (prev.origin.by !== "agent" || prev.origin.client !== origin.client)) {
    throw { code: 403, reason: "NotOwner", message: `set "${prev.name}" was not created by ${origin.client}; save a copy instead` };
  }
  const clash = [...sets.values()].find((s) => s.name === draft.name && s.context === draft.context && s.id !== draft.id);
  if (clash) throw { code: 409, reason: "Conflict", message: `a set named ${draft.name} exists in ${draft.context}` };
  const agent = origin.by === "agent";
  const base: Omit<DevSet, "hash"> = {
    id: prev?.id ?? mockId("ds-"),
    name: draft.name,
    context: draft.context,
    forwards: draft.forwards,
    rewrites: draft.rewrites,
    env: draft.env && agent ? { ...draft.env, includeSecrets: undefined } : draft.env,
    autoStart: agent ? false : draft.autoStart,
    connSecrets: agent ? undefined : draft.connSecrets,
    origin: agent ? origin : { by: "user" },
    updatedAt: nowIso(),
  };
  let set = seal(base, !agent);
  if (agent && prev?.approvedSnapshot) set = { ...set, approvedSnapshot: prev.approvedSnapshot };
  sets.set(set.id, set);
  emitMock({ type: "devSets", context: set.context });
  return { set, warnings: [] };
}

export function mockDevSet(id: string): DevSet | undefined {
  return sets.get(id);
}

const secret = (key: string, from: string, hits: EnvRow["hits"] = []): EnvRow => ({ key, source: "secret", from, masked: true, hits });

function collectorReport(): EnvReport {
  return {
    container: "collector",
    containers: ["collector"],
    rows: [
      { key: "KAFKA_BOOTSTRAP_SERVERS", source: "literal", value: "kafka.kafka.svc.cluster.local:9092", masked: false, hits: [{ service: "kafka", namespace: "kafka", port: 9092, span: [0, 34] }] },
      { key: "SCHEMA_REGISTRY_URL", source: "configMap", from: "configmap/collector:SCHEMA_REGISTRY_URL", value: "http://schema-registry.kafka:8081", masked: false, hits: [{ service: "schema-registry", namespace: "kafka", port: 8081, span: [7, 33] }] },
      { key: "SPRING_KAFKA_CONSUMER_GROUP_ID", source: "literal", value: "collector", masked: false, hits: [] },
      { key: "LOG_LEVEL", source: "configMap", from: "configmap/collector", value: "info", masked: false, hits: [] },
      { key: "JAVA_OPTS", source: "literal", value: "-Xmx256m", masked: false, hits: [] },
      secret("DATABASE_URL", "secret/collector:DATABASE_URL", [{ service: "postgres", namespace: "redm-mcp", port: 5432 }]),
      secret("API_PASSWORD", "secret/collector:API_PASSWORD"),
      secret("DB_USER", "secret/collector-db:username"),
      secret("DB_PASSWORD", "secret/collector-db:password"),
      secret("FORTUM_API_KEY", "secret/collector-keys:FORTUM_API_KEY"),
      secret("FLYTPASS_TOKEN", "secret/collector-keys:FLYTPASS_TOKEN"),
      secret("VW_CLIENT_SECRET", "secret/collector-keys:VW_CLIENT_SECRET"),
      secret("OWM_API_KEY", "secret/collector-keys:OWM_API_KEY"),
      secret("ZAPTEC_PASSWORD", "secret/collector-keys:ZAPTEC_PASSWORD"),
    ],
    deps: [
      { service: svc("kafka", "kafka"), port: 9092, kind: "kafka", ready: true, suggestedForward: kafkaFwd, suggestedRewrite: rewrites[0], notes: ["advertised as kafka.kafka.svc.cluster.local:9092; use listener LOCAL, pinned 9094"] },
      { service: svc("kafka", "schema-registry"), port: 8081, kind: "schemaRegistry", ready: true, suggestedForward: registryFwd, suggestedRewrite: rewrites[1], notes: [] },
      { service: svc("redm-mcp", "postgres"), port: 5432, kind: "postgres", ready: true, suggestedForward: postgresFwd, suggestedRewrite: rewrites[2], notes: [] },
    ],
    warnings: ["SPRING_KAFKA_CONSUMER_GROUP_ID=collector: a local run joins the in-cluster consumer group; override suggested (collector-local-me)"],
    overrides: [{ key: "SPRING_KAFKA_CONSUMER_GROUP_ID", value: "collector-local-me" }],
    redactions: { count: 0, byRule: {} },
  };
}

function otherReport(ref: ObjRef, container?: string): EnvReport {
  const c = container ?? ref.name;
  return {
    container: c,
    containers: [c],
    rows: [
      { key: "LOG_LEVEL", source: "literal", value: "info", masked: false, hits: [] },
      { key: "PORT", source: "literal", value: "8080", masked: false, hits: [] },
      secret("API_TOKEN", `secret/${ref.name}:API_TOKEN`),
      { key: "POD_IP", source: "field", from: "status.podIP", masked: false, hits: [] },
    ],
    deps: [],
    warnings: [],
    overrides: [],
    redactions: { count: 0, byRule: {} },
  };
}

function svc(namespace: string, name: string): ObjRef {
  return { context: "default", gvr: { group: "", version: "v1", resource: "services" }, namespace, name };
}

const reportFor = (ref: { name: string; namespace?: string }, container?: string): EnvReport =>
  ref.name === "collector" ? collectorReport() : otherReport({ context: "default", gvr: DEPLOY, name: ref.name, namespace: ref.namespace }, container);

/** Keys and secret keys an export of `spec` writes (the mock's export_entries). */
function exportCounts(spec: EnvSpec): { keys: number; secretKeys: number } {
  const report = reportFor(spec.workload, spec.container);
  const allowed = new Set(spec.includeSecrets ?? []);
  const keys = new Set<string>();
  let secretKeys = 0;
  for (const r of report.rows) {
    if (spec.include && !spec.include.includes(r.key)) continue;
    if (spec.exclude?.includes(r.key)) continue;
    if (r.source === "field" || r.source === "resourceField") continue;
    if (r.source === "secret") {
      if (!allowed.has(r.key)) continue;
      secretKeys++;
    }
    keys.add(r.key);
  }
  for (const o of spec.overrides ?? []) keys.add(o.key);
  return { keys: keys.size, secretKeys };
}

const exportResult = (keys: number, secretKeys: number, extra: Partial<EnvExportResult> = {}): EnvExportResult => ({ keys, secretKeys, ...extra });

export const devMock: DevBackend = {
  devSetsList: (context) => delay([...sets.values()].filter((s) => !context || s.context === context)),
  devSetSave: (draft) => {
    try {
      return delay(mockSaveDevSet(draft, { by: "user" }));
    } catch (e) {
      return Promise.reject(e);
    }
  },
  devSetDelete: (id) => {
    const s = sets.get(id);
    for (const f of [...mockForwards.values()]) if (f.devSet === id) mockForwards.delete(f.id);
    sets.delete(id);
    if (s) emitMock({ type: "devSets", context: s.context });
    emitMock({ type: "forwards" });
    return delay(undefined);
  },
  devSetUp: (id, hash) => {
    const set = sets.get(id);
    if (!set) return fail("NotFound", `dev set ${id} not found`, 404);
    if (set.hash !== hash) return fail("NeedsApproval", `dev set "${set.name}" changed since it was shown; review it again`);
    const running = [...mockForwards.values()].filter((f) => f.devSet === id);
    if (running.length > 0) return delay(running);
    const started: Forward[] = [];
    for (const f of set.forwards) {
      try {
        started.push(mockStartForward({ context: set.context, target: f.target, remotePort: f.remotePort, localPort: f.localPort, pin: f.pin, label: f.label ?? f.key, devSet: set.id }));
      } catch (e) {
        for (const s of started) mockForwards.delete(s.id);
        emitMock({ type: "forwards" });
        const err = e as { reason: string; message: string };
        return fail(err.reason, `forward ${f.key}: ${err.message}; nothing of set ${set.name} was started`);
      }
    }
    // the human started exactly this content: record the approval
    if (set.approvedHash !== set.hash) {
      const { approvedSnapshot: _s, ...snapshot } = { ...set, approvedHash: set.hash };
      sets.set(id, { ...set, approvedHash: set.hash, approvedSnapshot: snapshot });
      emitMock({ type: "devSets", context: set.context });
    }
    emitMock({ type: "forwards" });
    return delay(started, 200);
  },
  devSetDown: (id) => {
    for (const f of [...mockForwards.values()]) if (f.devSet === id) mockForwards.delete(f.id);
    emitMock({ type: "forwards" });
    return delay(undefined);
  },
  envResolve: (ref, container) => delay(reportFor(ref, container), 120),
  envReveal: (_ref, _container, key) => delay(key === "DATABASE_URL" ? "postgres://app:s3cr3t-value@postgres.redm-mcp.svc:5432/app" : "s3cr3t-value"),
  envExport: async (req) => {
    const set = req.devSet ? sets.get(req.devSet) : undefined;
    const spec = req.spec ?? set?.env;
    if (!spec) return fail("Invalid", "an export needs a dev set or an env spec");
    const { keys, secretKeys } = exportCounts(spec);
    if (req.confirmToken) return exportResult(keys, secretKeys, { path: "C:\\Users\\mock\\work\\repo\\.env.kns" });
    if (req.destination === "clipboard") {
      if (req.proposalId) return fail("Invalid", "an agent's export goes to a file chosen in the save dialog");
      return delay(exportResult(keys, secretKeys, { clearSeconds: req.clearSeconds ?? 60, historyExcluded: false }));
    }
    const path = await mockSaveDialog(".env.kns");
    return path === null ? exportResult(0, 0, { cancelled: true }) : exportResult(keys, secretKeys, { path });
  },
};
