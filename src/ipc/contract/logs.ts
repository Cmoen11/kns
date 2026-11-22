// Log streams (moved here unchanged from types.ts by A1). Owner E, who adds `sinceTime`/`parse` to
// LogQuery and `level`/`fields`/`msg` to LogLine (docs/plan-features.md §3 E).
// Rust mirror: src-tauri/src/contract/logs.rs.
import type { Unsubscribe } from "../types";

export interface LogQuery {
  context: string;
  /** one stream is opened per (pod, container) */
  targets: { namespace: string; pod: string; container: string }[];
  follow: boolean;
  tailLines?: number;
  sinceSeconds?: number;
  previous?: boolean;
}

export interface LogLine {
  /** RFC3339Nano timestamp from the kubelet */
  ts: string;
  pod: string;
  container: string;
  text: string;
}

export type LogEvent =
  | { type: "lines"; lines: LogLine[] }
  | { type: "end"; pod: string; container: string }
  | { type: "error"; pod: string; container: string; message: string };

export interface LogsBackend {
  streamLogs(query: LogQuery, onEvent: (e: LogEvent) => void): Unsubscribe;
}
