// Debug containers, debug copies and exec snippets (docs/plan-features.md §3 F). Owner F.
// Mirror: src-tauri/src/contract/debug.rs. None of this is exposed to agents (MCP).
import type { ObjRef } from "../types";
import type { RedactionReport } from "./pack";

export interface DebugRequest {
  /** the pod */
  ref: ObjRef;
  /** full image reference */
  image: string;
  /** container whose process namespace the debug container shares */
  target?: string;
}

export interface DebugPod {
  context: string;
  namespace: string;
  name: string;
  /** the pod it was made from; a toolbox: its image */
  source: string;
  kind: "ephemeral" | "copy" | "toolbox";
  /** ephemeral: the debug container's name; copy: the container a shell opens in */
  container?: string;
  /** RFC3339 */
  createdAt: string;
}

/**
 * What a toolbox pod may do with the Kubernetes API, through a ServiceAccount kns creates for it.
 * Reading is the built-in `view` ClusterRole (never Secrets); `writeNamespace` adds writes to
 * workloads, pods, Services, ConfigMaps … in the namespace (no Secrets directly).
 */
export type ToolboxAccess = "none" | "readNamespace" | "readCluster" | "writeNamespace";

/** Claude Code's `permissions.defaultMode` in the toolbox. */
export type ClaudeMode = "default" | "acceptEdits" | "bypassPermissions";

/** A standalone shell pod from a distro image (`:toolbox`). */
export interface ToolboxRequest {
  context: string;
  namespace: string;
  /** full image reference */
  image: string;
  /** lifetime: the pod sleeps this long, then `activeDeadlineSeconds` ends it */
  minutes: number;
  /** install zsh, Oh My Zsh and the kns theme when the pod starts (needs root and egress) */
  zsh: boolean;
  /** install the common tools (curl, dig, ping, nc, tcpdump, jq, psql, ...) */
  tools: boolean;
  /** install Claude Code (it logs in inside the pod) with a CLAUDE.md about the pod */
  claude: boolean;
  claudeMode: ClaudeMode;
  /** give Claude Code the API key stored in Settings → Toolbox (a Secret in the namespace) */
  apiKey: boolean;
  access: ToolboxAccess;
  /** pin it to a node */
  node?: string;
}

/** One exec snippet run: `sh -c <command>` in a container, no TTY, no stdin. */
export interface SnippetRunRequest {
  /** the pod */
  ref: ObjRef;
  container?: string;
  /** passed to `sh -c` as one argument */
  command: string;
  /** default 30, at most 120 */
  timeoutSeconds?: number;
}

/** Output of a snippet run: stdout and stderr merged in arrival order, cleaned and redacted in Rust. */
export interface SnippetOutput {
  output: string;
  /** absent when the process gave no exit status (killed, timed out, connection lost) */
  exitCode?: number;
  /** why there is no exit code, or a failure to start the command */
  message?: string;
  /** output was cut at the byte cap (256 KiB) or the timeout */
  truncated: boolean;
  millis: number;
  redactions: RedactionReport;
}

export interface DebugBackend {
  /** Adds an ephemeral container and waits until it runs; returns its name. */
  debugContainer(req: DebugRequest): Promise<string>;
  /** A sleeping copy of the pod (labels dropped, probes removed, 1 h deadline). */
  debugCopy(ref: ObjRef, image?: string, target?: string): Promise<DebugPod>;
  /** A toolbox pod: created, waited for until it runs (deleted again when it cannot start). */
  toolboxCreate(req: ToolboxRequest): Promise<DebugPod>;
  debugPodsList(context: string): Promise<DebugPod[]>;
  /** Whether an Anthropic API key for toolboxes is stored (in the OS keychain); never the key. */
  toolboxApiKeyStatus(): Promise<boolean>;
  toolboxApiKeySet(key: string): Promise<void>;
  toolboxApiKeyClear(): Promise<void>;
  /** Deletes a debug copy or toolbox; refuses any pod without the `kns.dev/debug=true` label. */
  debugPodDelete(ref: ObjRef): Promise<void>;
  /** Runs one snippet and returns its redacted output. */
  snippetRun(req: SnippetRunRequest): Promise<SnippetOutput>;
}
