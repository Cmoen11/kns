// Dev sets and env (docs/plan-features.md §2.5, §3 B-dev). Written by A1; owner B-dev.
// Rust mirror: src-tauri/src/contract/dev.rs. Drift fixtures: __fixtures__/dev.ts.
import type { Forward, Gvr, ObjRef } from "../types";
import type { ForwardTarget, PortRef, ServiceKind } from "./fwd";
import type { RedactionReport } from "./pack";

export interface DevForward {
  /** slug, unique in the set: [a-z0-9-]{1,40} */
  key: string;
  target: ForwardTarget;
  remotePort: PortRef;
  localPort: number;
  pin: boolean;
  /** [A-Za-z0-9 ._-]{1,40} */
  label?: string;
}

/** Structured: matches every spelling of the Service address inside Rust (addr.rs). No free text. */
export interface Rewrite {
  match: { service: string; namespace: string; port: number };
  /** limit to one env key; absent = every value of the set's env */
  envKey?: string;
  /** the forward in the same set it points at */
  to: { forward: string };
}

/** literal, non-secret; e.g. consumer group "-local" */
export interface EnvOverride {
  key: string;
  value: string;
}

export type EnvFormat = "dotenv" | "powershell" | "posix";

export interface EnvSpec {
  workload: { gvr: Gvr; namespace: string; name: string };
  container?: string;
  include?: string[];
  exclude?: string[];
  /** secret-sourced keys the human ticked; agents cannot set this field */
  includeSecrets?: string[];
  overrides?: EnvOverride[];
  format: EnvFormat;
}

export type DevSetOrigin = { by: "user" } | { by: "agent"; client: string; at: string };

export interface ConnSecret {
  forward: string;
  secret: { namespace: string; name: string; key: string };
}

export interface DevSet {
  id: string;
  name: string;
  context: string;
  forwards: DevForward[];
  rewrites: Rewrite[];
  env?: EnvSpec;
  /** human-only; forced false on agent saves */
  autoStart: boolean;
  /** human-only (B2 pf.copyUrl); stripped on agent saves */
  connSecrets?: ConnSecret[];
  origin: DevSetOrigin;
  /** sha256 of canonical JSON of the whole set except name, updatedAt, origin, approvedHash, hash, approvedSnapshot */
  hash: string;
  /** set when a human approved this exact content */
  approvedHash?: string;
  /** the content last approved, for the "changed since approval" diff */
  approvedSnapshot?: Omit<DevSet, "approvedSnapshot">;
  updatedAt: string;
}

/** What the UI sends to devSetSave: Rust sets id (when new), origin, hash, approval and updatedAt. */
export interface DevSetDraft {
  id?: string;
  name: string;
  context: string;
  forwards: DevForward[];
  rewrites: Rewrite[];
  env?: EnvSpec;
  autoStart: boolean;
  connSecrets?: ConnSecret[];
}

export interface DevSetSaved {
  set: DevSet;
  warnings: string[];
}

export interface Hit {
  service: string;
  namespace: string;
  port: number;
  /** [start, end) in the value; absent for secret-sourced values (never echoed) */
  span?: [number, number];
}

export type EnvSource = "literal" | "configMap" | "secret" | "field" | "resourceField";

export interface EnvRow {
  key: string;
  source: EnvSource;
  /** e.g. "configmap/envdemo", "secret/envdemo:PASSWORD" */
  from?: string;
  /** literal/configMap only, redacted */
  value?: string;
  masked: boolean;
  hits: Hit[];
}

export interface Dependency {
  service: ObjRef;
  port: number;
  kind: ServiceKind;
  ready: boolean;
  suggestedForward: DevForward;
  suggestedRewrite: Rewrite;
  /** cleaned untrusted text */
  notes: string[];
}

export interface EnvReport {
  /** the container the rows are of */
  container: string;
  /** every container of the pod template */
  containers: string[];
  rows: EnvRow[];
  deps: Dependency[];
  warnings: string[];
  /** suggested literal overrides for side effects (consumer groups, migrations) */
  overrides: EnvOverride[];
  redactions: RedactionReport;
}

export interface EnvExportRequest {
  devSet?: string;
  spec?: EnvSpec;
  rewrites: Rewrite[];
  destination: "file" | "clipboard";
  /** the context of `spec` when there is no dev set */
  context?: string;
  /** the forwards the rewrites point at when there is no saved set (the env view before `s`) */
  forwards?: DevForward[];
  /** clipboard: clear after this many seconds (setting clipboardClearSeconds) */
  clearSeconds?: number;
  /** a human confirmed writing to the path Rust asked about (EnvExportResult.confirm); never with a proposal */
  confirmToken?: string;
  proposalId?: string;
}

/** Rust holds the chosen path and the text; the human must confirm (tier 2) to write it. */
export interface ExportConfirm {
  token: string;
  path: string;
  reason: string;
}

export interface EnvExportResult {
  keys: number;
  secretKeys: number;
  /** file destination */
  path?: string;
  /** the human closed the save dialog */
  cancelled?: boolean;
  /** clipboard: when it clears, and whether the history / cloud exclusion was set */
  clearSeconds?: number;
  historyExcluded?: boolean;
  /** the path is not git-ignored inside a work tree: nothing was written yet */
  confirm?: ExportConfirm;
  /** e.g. the path is in a cloud-synced folder */
  warnings?: string[];
}

export interface DevBackend {
  devSetsList(context?: string): Promise<DevSet[]>;
  /** `proposalId`: step "update" of an approved devSetUpdate proposal (Rust gates it) */
  devSetSave(set: DevSetDraft, proposalId?: string): Promise<DevSetSaved>;
  /** `proposalId`: step "delete" of an approved devSetDelete proposal (Rust gates it) */
  devSetDelete(id: string, proposalId?: string): Promise<void>;
  /** `hash` = the hash of the snapshot the UI displayed; refused (NeedsApproval) when it differs */
  devSetUp(id: string, hash: string, proposalId?: string): Promise<Forward[]>;
  devSetDown(id: string): Promise<void>;
  envResolve(ref: ObjRef, container?: string): Promise<EnvReport>;
  /** one value, on an explicit human action */
  envReveal(ref: ObjRef, container: string, key: string): Promise<string>;
  envExport(req: EnvExportRequest): Promise<EnvExportResult>;
}
