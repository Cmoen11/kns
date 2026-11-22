// Mock of FwdBackend (contract/fwd.ts). Owner B-fwd (moves the base forward methods here).
import type { FwdBackend, NameProxyStatus, ObjRef, ServiceInfo } from "../types";
import { delay, fail, mockForwards } from "./shared";

/** Services the mock knows in detail; anything else is a plain http service. */
const SERVICES: Record<string, Omit<ServiceInfo, "ref">> = {
  "kafka/kafka": {
    type: "ClusterIP",
    ports: [
      { name: "internal", port: 9092, targetPort: 9092, protocol: "TCP" },
      { name: "local", port: 9094, targetPort: "local", protocol: "TCP" },
    ],
    selector: { app: "kafka" },
    endpoints: { ready: 1, notReady: 0, pods: ["kafka-0"] },
    kind: "kafka",
    kafkaListeners: [
      { name: "INTERNAL", advertised: "kafka.kafka.svc.cluster.local:9092", protocol: "PLAINTEXT" },
      { name: "LOCAL", advertised: "localhost:9094", protocol: "PLAINTEXT" },
    ],
  },
  "kafka/schema-registry": {
    type: "ClusterIP",
    ports: [{ name: "http", port: 8081, targetPort: 8081, protocol: "TCP" }],
    selector: { app: "schema-registry" },
    endpoints: { ready: 1, notReady: 0, pods: ["schema-registry-7f9c-abcde"] },
    kind: "schemaRegistry",
  },
  "kafka/kafka-ui": {
    type: "ClusterIP",
    ports: [{ name: "http", port: 80, targetPort: 8080, protocol: "TCP" }],
    selector: { app: "kafka-ui" },
    endpoints: { ready: 1, notReady: 0, pods: ["kafka-ui-5d8b-fghij"] },
    kind: "http",
  },
  "redm-mcp/postgres": {
    type: "ClusterIP",
    ports: [{ name: "postgres", port: 5432, targetPort: 5432, protocol: "TCP" }],
    selector: { app: "postgres" },
    endpoints: { ready: 1, notReady: 0, pods: ["postgres-0"] },
    kind: "postgres",
  },
};

export function mockServiceInfo(ref: ObjRef): ServiceInfo {
  const known = SERVICES[`${ref.namespace}/${ref.name}`];
  if (known) return { ref, ...known };
  return {
    ref,
    type: "ClusterIP",
    ports: [{ name: "http", port: 80, targetPort: 8080, protocol: "TCP" }],
    selector: { app: ref.name },
    endpoints: { ready: 1, notReady: 0, pods: [`${ref.name}-6d4f9-abcde`] },
    kind: "http",
  };
}

let proxy: NameProxyStatus = { on: false, port: 7080, names: [] };

export const fwdMock: FwdBackend = {
  resolveForwardTarget: (context, target) => {
    if (target.kind === "pod") return delay({ target, resolvedPod: target.name, ports: [{ name: "http", port: 8080, protocol: "TCP" }], ready: true });
    if (target.kind === "service") {
      const info = mockServiceInfo({ context, gvr: { group: "", version: "v1", resource: "services" }, namespace: target.namespace, name: target.name });
      const pod = info.endpoints.pods[0];
      return delay({ target, resolvedPod: pod, ports: info.ports.map((p) => ({ name: p.name, port: p.port, protocol: p.protocol })), ready: pod !== undefined });
    }
    return delay({ target, resolvedPod: `${target.name}-6d4f9-abcde`, ports: [{ name: "http", port: 8080, protocol: "TCP" }], ready: true });
  },
  openForward: (id) => {
    const f = mockForwards.get(id);
    if (!f) return fail("NotFound", `forward ${id} is not running`, 404);
    console.info(`[mock] would open http://${f.address}:${f.localPort}/ in the browser`);
    return delay(undefined);
  },
  serviceInfo: (ref) => delay(mockServiceInfo(ref)),
  nameProxyStatus: () => delay(proxy),
  nameProxySet: (on, port) => {
    proxy = { on, port: port ?? proxy.port, names: on ? [{ host: "kafka-ui.kafka.localhost", forward: "mock" }] : [] };
    return delay(proxy);
  },
};
