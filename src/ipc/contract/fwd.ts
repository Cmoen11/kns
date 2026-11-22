// Forward targets (docs/plan-features.md §2.4). Written by A1; owner B-fwd.
// Rust mirror: src-tauri/src/contract/fwd.rs. Drift fixtures: __fixtures__/fwd.ts.
//
// `ForwardQuery`, `Forward` and startForward/listForwards/stopForward still live in ../types.ts
// (old wire shape, which Rust keeps accepting). B-fwd moves them here in the v2 shape.
import type { Gvr, ObjRef } from "../types";

export type ForwardTarget =
  | { kind: "pod"; namespace: string; name: string }
  | { kind: "service"; namespace: string; name: string }
  | { kind: "workload"; gvr: Gvr; namespace: string; name: string };

/** A port number, or a named port (Service port name or container port name). */
export type PortRef = number | string;

export type ForwardOwner = { by: "user" } | { by: "agent"; client: string; idleStopMinutes: number };

export interface ServicePort {
  name?: string;
  port: number;
  /** number, or a container port name */
  targetPort: PortRef;
  protocol: string;
  appProtocol?: string;
}

/** What a Service most likely is, by image and port (B-fwd). */
export type ServiceKind =
  | "postgres" | "mysql" | "redis" | "memcached" | "kafka" | "schemaRegistry" | "mongodb" | "rabbitmq" | "http" | "unknown";

export interface KafkaListener {
  name: string;
  /** host:port the broker advertises on this listener */
  advertised: string;
  protocol?: string;
}

export interface ServiceInfo {
  ref: ObjRef;
  /** ClusterIP | NodePort | LoadBalancer | ExternalName | Headless */
  type: string;
  ports: ServicePort[];
  selector?: Record<string, string>;
  endpoints: { ready: number; notReady: number; pods: string[] };
  kind: ServiceKind;
  kafkaListeners?: KafkaListener[];
}

/** How a target resolves right now (pod, port), for the `F` dialog. */
export interface ForwardTargetInfo {
  target: ForwardTarget;
  resolvedPod?: string;
  ports: { name?: string; port: number; protocol: string }[];
  ready: boolean;
  message?: string;
}

/** The `*.localhost` name proxy (B2, proxy.rs). */
export interface NameProxyStatus {
  on: boolean;
  port: number;
  /** `http://<host>:<port>/` routes to the forward */
  names: { host: string; forward: string }[];
}

export interface FwdBackend {
  /** Resolves a Service or workload target to a ready pod and its ports. */
  resolveForwardTarget(context: string, target: ForwardTarget): Promise<ForwardTargetInfo>;
  /** Opens `http://<address>:<localPort>/` of a running forward in the default browser (Rust-side opener). */
  openForward(id: string): Promise<void>;
  serviceInfo(ref: ObjRef): Promise<ServiceInfo>;
  /** B2 */
  nameProxyStatus(): Promise<NameProxyStatus>;
  /** B2: off by default; port default 7080 */
  nameProxySet(on: boolean, port?: number): Promise<NameProxyStatus>;
}
