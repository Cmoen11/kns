// Mock of AgentsBackend (contract/agents.ts). Owner H. The proposal state machine follows Rust's
// proposals.rs (§2.6) closely enough to drive the approval UI in a browser; `mockPropose` is what
// the dev-only `window.__knsMock.agent.propose` and H2's `:mcp demo` call. The MCP part follows
// mcp/mod.rs, policy.rs and scope.rs: `mockMcpCall` plays one tool call as a client.
import { cleanUntrusted } from "../../ui/untrusted";
import type {
  AgentsBackend,
  ApprovalChoices,
  AuditRow,
  BackendError,
  Json,
  McpPolicy,
  McpStatus,
  Proposal,
  ProposalPayload,
  UiState,
} from "../types";
import { mockDevSet } from "./dev";
import { emitMock } from "./events";
import { delay, mockContextFlags, mockId, nowIso } from "./shared";

const PENDING_MS = 10 * 60_000;
const REVIEW_CAP_MS = 30 * 60_000;

const proposals = new Map<string, Proposal>();
const policies = new Map<string, { policy: McpPolicy; namespaces?: string[] }>();
const clients = new Map<string, { createdAt: string; lastUsedAt?: string; calls: number; bytes?: number; redactions?: number }>();
const audit: AuditRow[] = [];
let uiState: UiState = { marked: [], connected: [] };
let status: { on: boolean; port: number; error?: string } = { on: false, port: 7099 };
/** Ports the mock pretends another program holds, so the "port in use" path is reachable. */
const TAKEN_PORTS = new Set([7100]);

const err = (reason: string, message: string, code = 0): BackendError => ({ code, reason, message });
const reject = (reason: string, message: string, code = 0) => Promise.reject(err(reason, message, code));
const pendingCount = () => [...proposals.values()].filter((p) => p.state === "pending" || p.state === "reviewing").length;
const changed = () => emitMock({ type: "proposals", pending: pendingCount() });

/** Lazy expiry, as in Rust: no timers. */
function expire(now = Date.now()): void {
  for (const p of proposals.values()) {
    if ((p.state === "pending" || p.state === "reviewing") && Date.parse(p.expiresAt) <= now) {
      Object.assign(p, { state: "expired", resolvedAt: nowIso(), result: { message: "the human did not answer in time" } });
    }
  }
}

/** Kinds that are tier 2 by themselves (the dialog asks to type the name). */
function expectedTyped(p: Proposal, choices: ApprovalChoices): string | null {
  const flags = mockContextFlags(p.context);
  if ((choices.includeSecrets ?? []).length > 0) {
    if (p.payload.kind === "envExport") return p.payload.spec.workload.name;
    if (p.payload.kind === "devSetUp") return mockDevSet(p.payload.devSet)?.env?.workload.name ?? p.context;
  }
  return flags.protected ? p.context : null;
}

function contextOf(payload: ProposalPayload, fallback: string): string {
  switch (payload.kind) {
    case "forward":
    case "apply":
      return payload.context;
    case "scale":
    case "restart":
    case "delete":
    case "reconcile":
      return payload.ref.context;
    case "devSetUp":
    case "devSetDelete":
    case "devSetUpdate":
      return mockDevSet(payload.devSet)?.context ?? fallback;
    default:
      return fallback;
  }
}

/** Creates a pending proposal as `client` (one pending per client, like Rust). */
export function mockPropose(client: string, payload: ProposalPayload, reason?: string, context = "default"): Proposal {
  expire();
  if ([...proposals.values()].some((p) => p.client === client && (p.state === "pending" || p.state === "reviewing"))) {
    throw err("RateLimited", `${client} already has a proposal waiting for the human`);
  }
  const now = Date.now();
  const p: Proposal = {
    id: mockId("p"),
    client,
    context: contextOf(payload, context),
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + PENDING_MS).toISOString(),
    state: "pending",
    reason: reason === undefined ? undefined : cleanUntrusted(reason, 500),
    payload,
  };
  proposals.set(p.id, p);
  const known = clients.get(client) ?? { createdAt: nowIso(), calls: 0 };
  clients.set(client, { ...known, lastUsedAt: nowIso(), calls: known.calls + 1 });
  audit.push({ ts: nowIso(), client, tool: `propose_${payload.kind}`, resultBytes: 64, redactions: 0, outcome: "ok", proposalId: p.id, ms: 3 });
  changed();
  return p;
}

function get(id: string): Proposal | BackendError {
  expire();
  return proposals.get(id) ?? err("NotFound", `proposal ${id} not found`, 404);
}

// ───────────────────────── MCP server ─────────────────────────

/** The tool table the real server serves (names and summaries; the full text lives in describe.rs). */
const MOCK_TOOLS: McpStatus["tools"] = [
  ["get_status", "Status", "Start here: what kns is connected to and what you may do in each context."],
  ["get_selection", "Selection", 'The object the human is looking at in kns right now: use it when they say "this pod" or "this service".'],
  ["list_resources", "List resources", "Table rows of one kind as kns shows them (the columns kubectl prints)."],
  ["get_object", "Get object", "One object as YAML or JSON, with managedFields stripped."],
  ["describe_object", "Describe object", "A kubectl-describe-like summary of one object: metadata, status, conditions, containers and recent events."],
  ["list_events", "List events", "Kubernetes events of one object (`ref`) or of a namespace, newest first."],
  ["get_logs", "Get logs", "Log lines of a pod's container (or of the first pod behind a workload or Service)."],
  ["explain_why", "Explain why", "Why an object is broken or not ready: deterministic findings with verbatim evidence (status, events, log lines)."],
  ["get_timeline", "Timeline", "What happened to an object, in order: events, restarts, rollouts and state changes in the last `sinceMinutes`."],
  ["get_service_info", "Service info", "A Service's ports, ready endpoints, backing workload and detected kind (HTTP, Postgres, Kafka listeners …)."],
  ["get_workload_dependencies", "Workload dependencies", "What a workload talks to inside the cluster, how a local process would reach each dependency, and the side effects of running it locally."],
  ["list_forwards", "List forwards", "Port-forwards kns is running in contexts you may see: target, local address and who owns each."],
  ["list_dev_sets", "List dev sets", "Saved dev sets (named groups of forwards plus an env export config) in contexts you may see."],
  ["get_proposal", "Get proposal", "The current state of one of your proposals and its result."],
  ["wait_proposal", "Wait for proposal", "Waits until your proposal changes state, or `timeoutSeconds` passes, then returns it."],
  ["make_pack", "Make pack", "A compact, redacted markdown bundle of up to 10 objects: diagnosis, YAML, events and log tails."],
  ["list_bundles", "List bundles", "Incident bundles captured by traps in contexts you may see (target, time)."],
].map(([name, title, description]) => ({ name, title, description }));

function mcpStatus(): McpStatus {
  const now = Date.now();
  return {
    ...status,
    clients: [...clients].map(([name, c]) => ({
      name,
      createdAt: c.createdAt,
      lastUsedAt: c.lastUsedAt,
      connected: c.lastUsedAt !== undefined && now - Date.parse(c.lastUsedAt) < 5 * 60_000,
      calls: c.calls,
      bytes: c.bytes ?? c.calls * 512,
      redactions: c.redactions ?? 0,
    })),
    tools: MOCK_TOOLS,
    policies: [...policies].map(([context, p]) => ({ context, policy: p.policy, ...(p.namespaces ? { namespaces: p.namespaces } : {}) })),
  };
}

const emitStatus = () => emitMock({ type: "mcp", status: mcpStatus() });
const auditEvent = (client: string, tool: string, args?: Json) => audit.push({ ts: nowIso(), client, tool, args, resultBytes: 0, redactions: 0, outcome: "ok", ms: 0 });
const portTaken = (port: number) => `port ${port} is in use by another program; pick another with ":mcp port <n>"`;

type McpErr = { code: string; message: string; hint?: string };
export type MockCallResult = { ok: true; data: Json } | { ok: false; error: McpErr };
const RANK = { off: 0, read: 1, propose: 2 } as const;

/** The effective policy, as Rust computes it: read-only caps at read. */
export function mockEffectivePolicy(context: string): McpPolicy {
  const stored = policies.get(context)?.policy ?? "off";
  return mockContextFlags(context).readOnly && stored === "propose" ? "read" : stored;
}

function runTool(tool: string, args: Record<string, unknown>): MockCallResult {
  const ctx = typeof args.context === "string" ? args.context : uiState.context;
  const connected = uiState.connected ?? [];
  const deny = (need: "read" | "propose"): McpErr | null => {
    if (!ctx) return { code: "Invalid", message: "kns has no current context" };
    const p = mockEffectivePolicy(ctx);
    if (p === "off") return { code: "PolicyDenied", message: `agents may not use context "${ctx}"`, hint: `ask the human to run ":mcp policy read ${ctx}" in kns` };
    if (RANK[p] < RANK[need]) return { code: "PolicyDenied", message: `context "${ctx}" allows reading only`, hint: `ask the human to run ":mcp policy propose ${ctx}" in kns` };
    if (!connected.includes(ctx)) return { code: "NotConnected", message: `kns is not connected to context "${ctx}"` };
    return null;
  };
  switch (tool) {
    case "get_status": {
      const names = [...new Set([...policies.keys(), ...connected, ...(uiState.context ? [uiState.context] : [])])].sort();
      const shown = names.filter((n) => mockEffectivePolicy(n) !== "off");
      return {
        ok: true,
        data: {
          contexts: shown.map((n) => ({ name: n, current: n === uiState.context, connected: connected.includes(n), ...mockContextFlags(n), policy: mockEffectivePolicy(n) })),
          hiddenContexts: names.length - shown.length,
          ...(shown.length === 0 ? { hint: 'no context allows agents yet: ask the human to run ":mcp setup" in kns' } : {}),
        },
      };
    }
    case "get_selection": {
      const d = deny("read");
      if (d) return { ok: false, error: d };
      const ns = policies.get(ctx!)?.namespaces;
      const allowed = (r: { namespace?: string }) => !ns || (r.namespace !== undefined && ns.includes(r.namespace));
      return {
        ok: true,
        data: {
          context: ctx!,
          pane: uiState.pane ? { kind: uiState.pane.kind, title: cleanUntrusted(uiState.pane.title, 200) } : null,
          cursor: uiState.cursor && allowed(uiState.cursor) ? (uiState.cursor as unknown as Json) : null,
          marked: uiState.marked.filter(allowed) as unknown as Json,
          namespace: uiState.namespace ?? null,
        },
      };
    }
    default: {
      if (!MOCK_TOOLS.some((t) => t.name === tool)) return { ok: false, error: { code: "Invalid", message: `unknown tool "${cleanUntrusted(tool, 80)}"` } };
      const d = deny("read");
      if (d) return { ok: false, error: d };
      return { ok: false, error: { code: "NotAvailableYet", message: "the mock backend has no cluster data for this tool" } };
    }
  }
}

/**
 * One MCP tool call as `client` against the mock's state, with the policy, connection and scope
 * rules of policy.rs / scope.rs for get_status and get_selection ("not available" for the rest).
 * Records an audit row and an `agentActivity` event like the real server.
 */
export function mockMcpCall(client: string, tool: string, args: Record<string, unknown> = {}): MockCallResult {
  if (!status.on) return { ok: false, error: { code: "Unavailable", message: "the MCP server is off: turn it on with :mcp on" } };
  const known = clients.get(client);
  if (!known) return { ok: false, error: { code: "Unauthorized", message: "HTTP 401: unknown or revoked token" } };
  const started = Date.now();
  const res = runTool(tool, args);
  const bytes = JSON.stringify(res).length;
  clients.set(client, { ...known, lastUsedAt: nowIso(), calls: known.calls + 1, bytes: (known.bytes ?? known.calls * 512) + bytes });
  const outcome = res.ok ? "ok" : ["PolicyDenied", "NotConnected"].includes(res.error.code) ? "denied" : "error";
  audit.push({ ts: nowIso(), client, tool, args: Object.keys(args).length ? (args as Json) : undefined, resultBytes: bytes, redactions: 0, outcome, ms: Date.now() - started });
  emitMock({ type: "agentActivity", client, tool, at: nowIso(), ok: res.ok });
  emitStatus();
  return res;
}

export const agentsMock: AgentsBackend = {
  proposalsList: () => {
    expire();
    return delay([...proposals.values()].slice(-100));
  },
  proposalClaim: (id) => {
    const p = get(id);
    if ("code" in p) return Promise.reject(p);
    if (p.state !== "pending") return reject("Conflict", `proposal is ${p.state}, not pending`, 409);
    p.state = "reviewing";
    p.expiresAt = new Date(Math.min(Date.now() + PENDING_MS, Date.parse(p.createdAt) + REVIEW_CAP_MS)).toISOString();
    changed();
    return delay({ ...p });
  },
  proposalUnclaim: (id) => {
    const p = get(id);
    if ("code" in p) return Promise.reject(p);
    if (p.state !== "reviewing") return reject("Conflict", `proposal is ${p.state}, not reviewing`, 409);
    p.state = "pending";
    changed();
    return delay({ ...p });
  },
  proposalApprove: (id, choices) => {
    const p = get(id);
    if ("code" in p) return Promise.reject(p);
    if (p.state !== "reviewing") return reject("Conflict", `proposal is ${p.state}, not reviewing`, 409);
    const flags = mockContextFlags(p.context);
    if (flags.readOnly) return reject("PolicyDenied", `context ${p.context} is read-only`);
    if (p.payload.kind === "devSetUp") {
      const set = mockDevSet(p.payload.devSet);
      if (!set || choices.shownHash !== set.hash) {
        Object.assign(p, { state: "expired", resolvedAt: nowIso(), result: { message: "the dev set changed while it was shown" } });
        changed();
        return reject("NeedsApproval", "the dev set changed; review it again");
      }
    }
    const typed = expectedTyped(p, choices);
    if (typed !== null && choices.typed !== typed) return reject("NeedsApproval", `type "${typed}" to approve`);
    p.state = "executing";
    changed();
    return delay({ ...p });
  },
  proposalResolve: (id, resolution) => {
    const p = get(id);
    if ("code" in p) return Promise.reject(p);
    if (resolution.kind === "rejected") {
      if (p.state !== "reviewing" && p.state !== "pending") return reject("Conflict", `proposal is ${p.state}`, 409);
      Object.assign(p, { state: "rejected", resolvedAt: nowIso(), result: { message: resolution.reason ? cleanUntrusted(resolution.reason, 500) : "rejected" } });
    } else {
      if (p.state !== "executing" && p.state !== "reviewing") return reject("Conflict", `proposal is ${p.state}`, 409);
      Object.assign(p, resolution.ok ? { state: "approved", resolvedAt: nowIso(), result: { data: {} } } : { state: "failed", resolvedAt: nowIso(), result: { error: resolution.error } });
    }
    changed();
    return delay({ ...p });
  },
  publishUiState: (state) => {
    uiState = state;
    return delay(undefined, 0);
  },
  mcpStatus: () => delay(mcpStatus()),
  mcpSetEnabled: (on) => {
    const taken = on && TAKEN_PORTS.has(status.port);
    status = { ...status, on: on && !taken, error: taken ? portTaken(status.port) : undefined };
    auditEvent("kns", on ? "server on" : "server off", { port: status.port });
    const s = mcpStatus();
    emitMock({ type: "mcp", status: s });
    return delay(s);
  },
  mcpSetPort: (port) => {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return reject("Invalid", `port ${port} is outside 1024-65535`);
    const taken = status.on && TAKEN_PORTS.has(port);
    status = { ...status, port, on: status.on && !taken, error: taken ? portTaken(port) : undefined };
    emitStatus();
    return delay(mcpStatus());
  },
  mcpClientAdd: (name) => {
    if (!/^[A-Za-z0-9._-]{1,40}$/.test(name)) return reject("Invalid", `invalid client name "${cleanUntrusted(name, 60)}": use 1-40 of A-Z a-z 0-9 . _ -`);
    const rekeyed = clients.has(name);
    clients.set(name, { createdAt: nowIso(), calls: 0 });
    auditEvent(name, rekeyed ? "token replaced" : "token added");
    emitStatus();
    return delay({ copied: true as const, excluded: true });
  },
  mcpClientRevoke: (name) => {
    if (!clients.has(name)) return reject("NotFound", `no MCP client named "${name}"`, 404);
    clients.delete(name);
    auditEvent(name, "token revoked");
    for (const p of proposals.values()) {
      if (p.client === name && (p.state === "pending" || p.state === "reviewing")) {
        Object.assign(p, { state: "cancelled", resolvedAt: nowIso(), result: { message: "the client's token was revoked" } });
      }
    }
    changed();
    emitStatus();
    return delay(undefined);
  },
  mcpPolicySet: (context, policy, namespaces) => {
    if (namespaces?.some((n) => !/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(n))) return reject("Invalid", "invalid namespace");
    const before = policies.get(context)?.policy ?? "off";
    const ns = namespaces && namespaces.length ? [...new Set(namespaces)].sort() : undefined;
    if (policy === "off" && !ns) policies.delete(context);
    else policies.set(context, { policy, namespaces: ns });
    auditEvent("kns", "policy", { context, policy, ...(ns ? { namespaces: ns } : {}) });
    const rank = { off: 0, read: 1, propose: 2 } as const;
    if (rank[policy] < rank[before]) {
      for (const p of proposals.values()) {
        if (p.context === context && (p.state === "pending" || p.state === "reviewing")) {
          Object.assign(p, { state: "cancelled", resolvedAt: nowIso(), result: { message: `policy for ${context} was lowered to ${policy}` } });
        }
      }
      changed();
    }
    emitStatus();
    return delay(undefined);
  },
  mcpAuditTail: (limit) => delay(audit.slice(-limit).reverse()),
};

/** The last UI state the frontend published (what `get_selection` would answer). */
export const mockUiState = (): UiState => uiState;
