// Debug containers and debug copies (docs/plan-features.md §3 F). Owner F.
// Provisional shape written by A1; F refines it together with contract/debug.rs.
import type { ObjRef } from "../types";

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
  /** the pod it was made from */
  source: string;
  kind: "ephemeral" | "copy";
  /** ephemeral: the debug container's name */
  container?: string;
  /** RFC3339 */
  createdAt: string;
}

export interface DebugBackend {
  /** Adds an ephemeral container and waits until it runs; returns its name. */
  debugContainer(req: DebugRequest): Promise<string>;
  debugCopy(ref: ObjRef, image?: string): Promise<DebugPod>;
  debugPodsList(context: string): Promise<DebugPod[]>;
}
