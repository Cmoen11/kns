// The data stores list, pure (`:datastores`, docs/tools.md#datastores): sections by kind, the
// filter, the short words of the table, and which view (and endpoint) Enter opens. No React, no
// backend.
import type { DataStore, DataStoreKind, DataStoreMap, DataStoreProvider, DataStoreUser, DataStoreWorkload } from "../ipc/types";
import type { DatabaseView, ObjectRef, OpenSearchView } from "../types";

export interface StoreSection {
  kind: DataStoreKind;
  title: string;
  stores: DataStore[];
}

const SECTION_TITLE: Record<DataStoreKind, string> = { sql: "Databases", search: "Search clusters" };

/** The badge of a provider: short, the label says the rest. */
export function providerBadge(p: DataStoreProvider): string {
  switch (p) {
    case "aurora": return "Aurora";
    case "auroraReader": return "Aurora reader";
    case "rdsProxy": return "RDS Proxy";
    case "rds": return "RDS";
    case "openSearchService": return "OpenSearch Service";
    case "openSearchServerless": return "Serverless";
    case "cluster": return "in cluster";
    case "sidecar": return "sidecar";
    case "external": return "external";
  }
}

/** AWS-managed providers get the accent. */
export const isManaged = (p: DataStoreProvider): boolean => p !== "cluster" && p !== "sidecar" && p !== "external";

export function engineName(s: Pick<DataStore, "engine">): string {
  switch (s.engine) {
    case "postgres": return "PostgreSQL";
    case "mysql": return "MySQL";
    case "opensearch": return "OpenSearch";
    case "elasticsearch": return "Elasticsearch";
  }
}

/** `host:port` (IPv6 in brackets). */
export function endpoint(s: { host: string; port: number }): string {
  return `${s.host.includes(":") ? `[${s.host}]` : s.host}:${s.port}`;
}

/** A workload as `kind/name` (`deploy` left out: it is the usual one). */
export function workloadLabel(w: DataStoreWorkload, withNs = false): string {
  const kind = w.kind === "Deployment" ? "" : `${SHORT_KIND[w.kind] ?? w.kind.toLowerCase()}/`;
  return `${withNs ? `${w.namespace}/` : ""}${kind}${w.name}`;
}
const SHORT_KIND: Record<string, string> = { StatefulSet: "sts", DaemonSet: "ds", CronJob: "cronjob", Pod: "pod" };

/** The distinct workloads that use a store, by name. */
export function users(s: DataStore): DataStoreWorkload[] {
  const seen = new Set<string>();
  const out: DataStoreWorkload[] = [];
  for (const u of s.usedBy) {
    const k = `${u.workload.kind}/${u.workload.namespace}/${u.workload.name}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(u.workload);
    }
  }
  return out;
}

/** `orders, api, cronjob/orders-nightly`, cut after `max` names with `+n`. */
export function usedByText(s: DataStore, allNs: boolean, max = 3): string {
  const ws = users(s);
  if (ws.length === 0) return s.server ? "no app in view names it" : "";
  const names = ws.slice(0, max).map((w) => workloadLabel(w, allNs));
  return ws.length > max ? `${names.join(", ")} +${ws.length - max}` : names.join(", ");
}

/** Every word a row is found by. */
function haystack(s: DataStore): string {
  return [
    s.kind, s.engine, engineName(s), s.label, providerBadge(s.provider), s.host, String(s.port), s.region ?? "", s.viaService ?? "",
    ...(s.databases ?? []), s.server ? `${s.server.workload.namespace}/${s.server.workload.name} ${s.server.image}` : "",
    ...s.usedBy.map((u) => `${u.workload.namespace}/${u.workload.name} ${u.container} ${u.keys.join(" ")} ${u.user ?? ""}`),
  ].join(" ").toLowerCase();
}

/** The stores whose words contain every term of the filter. */
export function filterStores(stores: readonly DataStore[], filter: string): DataStore[] {
  const terms = filter.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [...stores];
  return stores.filter((s) => {
    const h = haystack(s);
    return terms.every((t) => h.includes(t));
  });
}

/** Sections by kind (databases first), in the order Rust sorted them (managed first). */
export function sections(map: DataStoreMap | null, filter = ""): StoreSection[] {
  if (!map) return [];
  const kept = filterStores(map.stores, filter);
  return (["sql", "search"] as const)
    .map((kind) => ({ kind, title: SECTION_TITLE[kind], stores: kept.filter((s) => s.kind === kind) }))
    .filter((g) => g.stores.length > 0);
}

export const flatStores = (groups: readonly StoreSection[]): DataStore[] => groups.flatMap((g) => g.stores);

export interface Totals {
  sql: number;
  search: number;
  apps: number;
}
export function totals(map: DataStoreMap | null): Totals {
  const stores = map?.stores ?? [];
  const apps = new Set(stores.flatMap((s) => s.usedBy.map((u) => `${u.workload.kind}/${u.workload.namespace}/${u.workload.name}`)));
  return { sql: stores.filter((s) => s.kind === "sql").length, search: stores.filter((s) => s.kind === "search").length, apps: apps.size };
}

const GVR: Record<string, ObjectRef["gvr"]> = {
  Deployment: { group: "apps", version: "v1", resource: "deployments" },
  StatefulSet: { group: "apps", version: "v1", resource: "statefulsets" },
  DaemonSet: { group: "apps", version: "v1", resource: "daemonsets" },
  CronJob: { group: "batch", version: "v1", resource: "cronjobs" },
  Pod: { group: "", version: "v1", resource: "pods" },
};

export function workloadRef(w: DataStoreWorkload): ObjectRef | null {
  const gvr = GVR[w.kind];
  return gvr ? { gvr, namespace: w.namespace, name: w.name } : null;
}

/** Which user to open the store through: a long-running workload before a job or a bare pod. */
const RANK: Record<string, number> = { Deployment: 0, StatefulSet: 1, DaemonSet: 2, Pod: 3, CronJob: 4 };
export function bestUser(s: DataStore): DataStoreUser | undefined {
  return [...s.usedBy].filter((u) => workloadRef(u.workload)).sort((a, b) => (RANK[a.workload.kind] ?? 9) - (RANK[b.workload.kind] ?? 9))[0];
}

/**
 * The view Enter opens: a server in the cluster opens on its own workload; anything else on the
 * workload that uses it, with the endpoint preselected. A string says why nothing opens.
 */
export function openView(s: DataStore | undefined): DatabaseView | OpenSearchView | string {
  if (!s) return "no row selected";
  const kind = s.kind === "sql" ? "database" : "opensearch";
  const server = s.server && workloadRef(s.server.workload);
  if (server) return { kind, ref: server };
  const u = bestUser(s);
  const ref = u && workloadRef(u.workload);
  if (!u || !ref) return "no workload to open it through";
  // the database view follows an ExternalName Service to its host (the search view does not)
  const host = s.kind === "sql" && s.viaService ? s.host : u.host;
  return { kind, ref, prefer: { host, port: u.port } };
}

/** The line about how a user signs in, without a secret. */
export function credentialText(u: DataStoreUser): string {
  const parts: string[] = [];
  if (u.user) parts.push(`as ${u.user}${u.userFrom ? ` (${u.userFrom})` : ""}`);
  if (u.iamAuth) parts.push("AWS IAM token");
  else if (u.passwordFrom) parts.push(`password from ${u.passwordFrom}`);
  if (u.apiKeyFrom) parts.push(`API key from ${u.apiKeyFrom}`);
  if (!parts.length) parts.push(u.user ? "no password in the env" : "no credentials in the env");
  return parts.join(" · ");
}

/** Where a store is reached from, in words (the detail panel). */
export function reachText(s: DataStore): string | undefined {
  if (s.inVpc === true) return "inside the cluster's VPC: reached through a relay pod (or a VPN)";
  if (s.inVpc === false) return "public endpoint: reached directly from this machine";
  if (s.provider === "cluster") return "in the cluster: a port-forward";
  if (s.provider === "sidecar") return "a sidecar on localhost in the app's pod: a port-forward to the pod";
  if (isManaged(s.provider)) return "in AWS: usually only from the cluster's VPC (relay pod) or a VPN";
  return undefined;
}
