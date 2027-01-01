// Deployment details behind the existing mock catalog's shop apps. The candidate uses a new
// env key, and the target still refers to an obsolete Secret key.
import type { Json, ObjRef, Row, TableQuery } from "../types";
import { MOCK_LIVE_VERSIONS } from "./github";

function shopVersion(context: string, name: string) {
  return context === "staging" && name === "shop-orders" ? "1.4.0" : MOCK_LIVE_VERSIONS[name];
}

export function shopRow(query: TableQuery, row: Row): Row {
  if (query.gvr.resource !== "deployments" || row.namespace !== "shop" || !Object.prototype.hasOwnProperty.call(MOCK_LIVE_VERSIONS, row.name)) return row;
  const labels = {
    ...row.labels, "tags.datadoghq.com/version": shopVersion(query.context, row.name),
    "tags.datadoghq.com/env": query.context === "staging" ? "prod" : "test",
  };
  return { ...row, labels, cells: [row.name, "2/2", 2, 2, ...row.cells.slice(4)] };
}

export function shopDeployment(ref: ObjRef, row: Row | undefined, tracking: Record<string, string>): Json | undefined {
  if (ref.namespace !== "shop" || ref.gvr.group !== "apps" || ref.gvr.resource !== "deployments" || !Object.prototype.hasOwnProperty.call(MOCK_LIVE_VERSIONS, ref.name)) return;
  const app = ref.name;
  const prod = ref.context === "staging";
  const version = shopVersion(ref.context, app);
  const labels = { ...row?.labels, app, "tags.datadoghq.com/version": version };
  const env: Json[] = [
    { name: "STORE_URL", value: "http://web.shop.svc.cluster.local:80" },
    { name: "KAFKA_PASSWORD", valueFrom: { secretKeyRef: { name: "kafka-credentials", key: prod && app === "shop-orders" ? "legacy-password" : "password" } } },
  ];
  if (!prod && app === "shop-orders") env.push({ name: "ENABLE_RETRY", value: "true" });
  return {
    apiVersion: "apps/v1", kind: "Deployment",
    metadata: { name: app, namespace: "shop", uid: row?.uid ?? "deployments-shop-" + app, labels, annotations: tracking, generation: 4 },
    spec: {
      replicas: 2, selector: { matchLabels: { app } },
      template: { metadata: { labels }, spec: { containers: [{ name: "main", image: "example/" + app + ":" + version, env }] } },
    },
    status: { observedGeneration: 4, replicas: 2, updatedReplicas: 2, readyReplicas: 2, availableReplicas: 2 },
  };
}
