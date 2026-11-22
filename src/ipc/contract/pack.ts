// Context packs and the redaction report (docs/plan-features.md §2.3, §3 G). Owner G; the
// redaction types and `redactPreview` are A1's (redact.rs, complete).
// Rust mirror: src-tauri/src/contract/pack.rs.
import type { ObjRef } from "../types";

/** How many values the Redactor masked, per rule. The UI says "redacted N values", never "safe". */
export interface RedactionReport {
  count: number;
  /** rule id -> count: kind, annotation, key, url, pem, jwt, bearer, json, line, flag, kubeconfig */
  byRule: Record<string, number>;
}

export interface RedactionPreview {
  text: string;
  redactions: RedactionReport;
}

export type PackSection = "diagnose" | "object" | "events" | "logs" | "owners";

export interface PackRequest {
  refs: ObjRef[];
  logs: { tail: number; previous: boolean };
  sections: PackSection[];
}

export interface Pack {
  id: string;
  markdown: string;
  bytes: number;
  approxTokens: number;
  sections: { id: string; title: string; bytes: number }[];
  redactions: RedactionReport;
}

export interface PackBackend {
  contextPack(req: PackRequest): Promise<Pack>;
  /** Native save dialog from Rust; the chosen path, or null when cancelled. */
  packSave(packId: string): Promise<string | null>;
  /** Runs the Redactor over text (A1): what an agent-facing path would send. */
  redactPreview(text: string): Promise<RedactionPreview>;
}
