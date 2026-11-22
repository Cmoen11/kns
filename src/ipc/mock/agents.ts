// Mock of AgentsBackend (contract/agents.ts). Owner H. The proposal state machine follows Rust's
// proposals.rs (§2.6) closely enough to drive the approval UI in a browser; `mockPropose` is what
// the dev-only `window.__knsMock.agent.propose` and H2's `:mcp demo` call.
import { cleanUntrusted } from "../../ui/untrusted";
import type {
  AgentsBackend,
  ApprovalChoices,
  AuditRow,
  BackendError,
  McpPolicy,
  McpStatus,
  Proposal,
  ProposalPayload,
  UiState,
} from "../types";
import { mockDevSet } from "./dev";
import { emitMock } from "./events";
import { MOCK_CONTEXT_FLAGS, delay, mockId, nowIso } from "./shared";

const PENDING_MS = 10 * 60_000;
const REVIEW_CAP_MS = 30 * 60_000;

const proposals = new Map<string, Proposal>();
const policies = new Map<string, { policy: McpPolicy; namespaces?: string[] }>();
const clients = new Map<string, { createdAt: string; lastUsedAt?: string; calls: number }>();
const audit: AuditRow[] = [];
let uiState: UiState = { marked: [] };
let status: McpStatus = { on: false, port: 7099, clients: [], tools: [] };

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
  const flags = MOCK_CONTEXT_FLAGS[p.context];
  if ((choices.includeSecrets ?? []).length > 0) {
    if (p.payload.kind === "envExport") return p.payload.spec.workload.name;
    if (p.payload.kind === "devSetUp") return mockDevSet(p.payload.devSet)?.env?.workload.name ?? p.context;
  }
  return flags?.protected ? p.context : null;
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
      bytes: c.calls * 512,
      redactions: 0,
    })),
  };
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
    const flags = MOCK_CONTEXT_FLAGS[p.context];
    if (flags?.readOnly) return reject("PolicyDenied", `context ${p.context} is read-only`);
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
    status = { ...status, on };
    const s = mcpStatus();
    emitMock({ type: "mcp", status: s });
    return delay(s);
  },
  mcpSetPort: (port) => {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return reject("Invalid", `port ${port} is outside 1024-65535`);
    status = { ...status, port };
    return delay(mcpStatus());
  },
  mcpClientAdd: (name) => {
    if (!/^[A-Za-z0-9._-]{1,40}$/.test(name)) return reject("Invalid", `invalid client name "${name}"`);
    clients.set(name, { createdAt: nowIso(), calls: 0 });
    return delay({ copied: true as const });
  },
  mcpClientRevoke: (name) => {
    clients.delete(name);
    for (const p of proposals.values()) {
      if (p.client === name && (p.state === "pending" || p.state === "reviewing")) {
        Object.assign(p, { state: "cancelled", resolvedAt: nowIso(), result: { message: "the client's token was revoked" } });
      }
    }
    changed();
    return delay(undefined);
  },
  mcpPolicySet: (context, policy, namespaces) => {
    const before = policies.get(context)?.policy ?? "off";
    policies.set(context, { policy, namespaces });
    const rank = { off: 0, read: 1, propose: 2 } as const;
    if (rank[policy] < rank[before]) {
      for (const p of proposals.values()) {
        if (p.context === context && (p.state === "pending" || p.state === "reviewing")) {
          Object.assign(p, { state: "cancelled", resolvedAt: nowIso(), result: { message: `policy for ${context} was lowered to ${policy}` } });
        }
      }
      changed();
    }
    return delay(undefined);
  },
  mcpAuditTail: (limit) => delay(audit.slice(-limit).reverse()),
};

/** The last UI state the frontend published (what `get_selection` would answer). */
export const mockUiState = (): UiState => uiState;
