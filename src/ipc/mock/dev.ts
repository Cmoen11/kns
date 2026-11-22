// Mock of DevBackend (contract/dev.ts). Owner B-dev, who refines it (§3 B-dev "Mock").
// Seeds: a human, approved set `personlig` and an agent-authored, unapproved set `collectors-dev`.
import type { DevBackend, DevForward, DevSet, DevSetDraft, EnvReport, EnvSpec, Forward, ObjRef, Rewrite } from "../types";
import { mockSaveDialog } from "./dialog";
import { emitMock } from "./events";
import { delay, fail, mockForwards, mockHash, mockId, nowIso } from "./shared";

const DEPLOY = { group: "apps", version: "v1", resource: "deployments" };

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

/** Running forwards per set id. */
const running = new Map<string, string[]>();

/** Saves a draft as `origin` (agents: same rules as Rust's devset::save for ownership and stripping). */
export function mockSaveDevSet(draft: DevSetDraft, origin: DevSet["origin"]): { set: DevSet; warnings: string[] } {
  if (!/^[a-z0-9-]{1,40}$/.test(draft.name)) throw { code: 0, reason: "Invalid", message: `invalid set name "${draft.name}"` };
  const prev = draft.id ? sets.get(draft.id) : undefined;
  if (origin.by === "agent" && prev && (prev.origin.by !== "agent" || prev.origin.client !== origin.client)) {
    throw { code: 0, reason: "NotOwner", message: `set "${prev.name}" was not created by ${origin.client}; save a copy instead` };
  }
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
    origin,
    updatedAt: nowIso(),
  };
  const set = seal(base, !agent);
  sets.set(set.id, set);
  emitMock({ type: "devSets", context: set.context });
  return { set, warnings: [] };
}

export function mockDevSet(id: string): DevSet | undefined {
  return sets.get(id);
}

function collectorReport(): EnvReport {
  return {
    rows: [
      { key: "KAFKA_BOOTSTRAP_SERVERS", source: "literal", value: "kafka.kafka.svc.cluster.local:9092", masked: false, hits: [{ service: "kafka", namespace: "kafka", port: 9092, span: [0, 34] }] },
      { key: "SCHEMA_REGISTRY_URL", source: "configMap", from: "configmap/collector", value: "http://schema-registry.kafka:8081", masked: false, hits: [{ service: "schema-registry", namespace: "kafka", port: 8081, span: [7, 33] }] },
      { key: "DATABASE_URL", source: "secret", from: "secret/collector:DATABASE_URL", masked: true, hits: [{ service: "postgres", namespace: "redm-mcp", port: 5432 }] },
      { key: "API_PASSWORD", source: "secret", from: "secret/collector:API_PASSWORD", masked: true, hits: [] },
      { key: "SPRING_KAFKA_CONSUMER_GROUP_ID", source: "literal", value: "collector", masked: false, hits: [] },
      { key: "POD_IP", source: "field", from: "status.podIP", masked: false, hits: [] },
    ],
    deps: [
      { service: svc("kafka", "kafka"), port: 9092, kind: "kafka", ready: true, suggestedForward: kafkaFwd, suggestedRewrite: rewrites[0], notes: ["advertised as kafka.kafka.svc.cluster.local:9092; use listener LOCAL, pinned 9094"] },
      { service: svc("kafka", "schema-registry"), port: 8081, kind: "schemaRegistry", ready: true, suggestedForward: registryFwd, suggestedRewrite: rewrites[1], notes: [] },
      { service: svc("redm-mcp", "postgres"), port: 5432, kind: "postgres", ready: true, suggestedForward: postgresFwd, suggestedRewrite: rewrites[2], notes: [] },
    ],
    warnings: ["SPRING_KAFKA_CONSUMER_GROUP_ID=collector: a local run joins the in-cluster consumer group; override suggested (collector-local-me)"],
    redactions: { count: 2, byRule: { key: 2 } },
  };
}

function svc(namespace: string, name: string): ObjRef {
  return { context: "default", gvr: { group: "", version: "v1", resource: "services" }, namespace, name };
}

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
    sets.delete(id);
    if (s) emitMock({ type: "devSets", context: s.context });
    return delay(undefined);
  },
  devSetUp: (id, hash) => {
    const set = sets.get(id);
    if (!set) return fail("NotFound", `dev set ${id} not found`, 404);
    if (set.hash !== hash) return fail("NeedsApproval", `dev set "${set.name}" changed since it was shown; review it again`);
    const started: Forward[] = set.forwards.map((f) => {
      const fwd: Forward = {
        id: mockId("f"),
        context: set.context,
        namespace: f.target.namespace,
        pod: f.target.kind === "pod" ? f.target.name : `${f.target.kind}/${f.target.name}`,
        remotePort: typeof f.remotePort === "number" ? f.remotePort : 80,
        localPort: f.localPort,
        address: "127.0.0.1",
        connections: 0,
        status: "active",
      };
      mockForwards.set(fwd.id, fwd);
      return fwd;
    });
    running.set(id, started.map((f) => f.id));
    emitMock({ type: "forwards" });
    return delay(started, 200);
  },
  devSetDown: (id) => {
    for (const f of running.get(id) ?? []) mockForwards.delete(f);
    running.delete(id);
    emitMock({ type: "forwards" });
    return delay(undefined);
  },
  envResolve: (ref) =>
    delay(
      ref.name === "collector"
        ? collectorReport()
        : {
            rows: [{ key: "LOG_LEVEL", source: "literal", value: "info", masked: false, hits: [] }],
            deps: [],
            warnings: [],
            redactions: { count: 0, byRule: {} },
          },
    ),
  envReveal: (_ref, _container, key) => delay(key === "DATABASE_URL" ? "postgres://app:s3cr3t-value@postgres.redm-mcp.svc:5432/app" : "s3cr3t-value"),
  envExport: async (req) => {
    const report = collectorReport();
    const secrets = (req.spec?.includeSecrets ?? []).length;
    const keys = report.rows.filter((r) => r.source !== "secret").length + secrets;
    if (req.destination === "clipboard") return delay({ keys, secretKeys: secrets });
    const path = await mockSaveDialog(".env.kns");
    return path === null ? { keys: 0, secretKeys: 0, cancelled: true } : { keys, secretKeys: secrets, path };
  },
};
