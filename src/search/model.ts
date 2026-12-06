// Pure helpers of the search view (src/search): which rows the row menu offers it on, the index
// list's filter, labels, the console's `METHOD /path` + body format and which requests only read.
import type { SearchAuth, SearchCandidate, SearchHits, SearchIndex, SearchMode, SearchProvider } from "../ipc/types";
import type { ObjectRef } from "../types";

/** Kinds the search view can open: a pod or something that has pods. */
export function canOpen(ref: ObjectRef): boolean {
  const { group, resource } = ref.gvr;
  if (group === "" && (resource === "pods" || resource === "services")) return true;
  return group === "apps" && (resource === "statefulsets" || resource === "deployments" || resource === "replicasets");
}

const SEARCH_NAME = /(opensearch|elasticsearch|elastic|(^|[-_.])(search|es)($|[-_.\d]))/i;
/** Names that only sit next to a search cluster (dashboards, exporters, shippers, operators). */
const TOOL_NAME = /(dashboards|kibana|exporter|operator|curator|logstash|fluent|beat|agent|prepper|vector|proxy)/i;
/** Namespaces and names of the cluster's own machinery. */
const SYSTEM_NS = /(^kube-|-system$|^cert-manager$|^ingress|^istio|^linkerd|^argocd$|^flux)/;
const INFRA_NAME = /(postgres|mysql|maria|redis|valkey|memcache|kafka|zookeeper|rabbit|nats|mongo|nginx|ingress|coredns|traefik|envoy|istio|linkerd|prometheus|grafana|loki|tempo|alertmanager|cert-manager|controller|operator|exporter|backup|kube-)/i;

/** The row is named like a search server (opensearch-0, elasticsearch-master, search). */
export function looksLikeSearch(ref: ObjectRef): boolean {
  return canOpen(ref) && SEARCH_NAME.test(ref.name) && !TOOL_NAME.test(ref.name);
}

/** An app's row (pod or workload) whose env may name a search cluster; Rust says when it names none. */
export function mayUseSearch(ref: ObjectRef): boolean {
  const { group, resource } = ref.gvr;
  const app = (group === "" && (resource === "pods" || resource === "services")) || (group === "apps" && (resource === "deployments" || resource === "statefulsets" || resource === "daemonsets"));
  if (!app || SYSTEM_NS.test(ref.namespace ?? "")) return false;
  return !INFRA_NAME.test(ref.name) && !TOOL_NAME.test(ref.name);
}

/** Whether the row menu offers "open OpenSearch": a search server's row, or an app's. */
export function offerSearch(ref: ObjectRef): boolean {
  return looksLikeSearch(ref) || mayUseSearch(ref);
}

/** Indices whose name, alias or data stream contains the filter; system (`.`) indices only when shown. */
export function filterIndices(indices: readonly SearchIndex[], filter: string, showSystem: boolean): SearchIndex[] {
  const f = filter.trim().toLowerCase();
  return indices.filter((i) => {
    if (i.system && !showSystem && !(f && i.name.toLowerCase().startsWith(f))) return false;
    if (!f) return true;
    return i.name.toLowerCase().includes(f) || (i.aliases ?? []).some((a) => a.toLowerCase().includes(f)) || (i.dataStream ?? "").toLowerCase().includes(f);
  });
}

/** green / yellow / red as a status tone. */
export function healthTone(h: string | undefined): "ok" | "warn" | "error" | "muted" {
  switch (h) {
    case "green": return "ok";
    case "yellow": return "warn";
    case "red": return "error";
    default: return "muted";
  }
}

/** 5242880 → 5.0 MB. */
export function formatBytes(n: number | undefined): string {
  if (n === undefined) return "";
  const units = ["B", "kB", "MB", "GB", "TB", "PB"];
  let v = n;
  let u = 0;
  while (v >= 1000 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  return u === 0 ? `${v} B` : `${v.toFixed(v < 10 ? 1 : 0)} ${units[u]}`;
}

/** 1234 → 1.2k, 1234567 → 1.2M. */
export function formatCount(n: number | undefined): string {
  if (n === undefined) return "";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, "")}k`;
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0).replace(/\.0$/, "")}M`;
}

/** Where an endpoint runs, in words. */
export function providerLabel(p: SearchProvider): string {
  switch (p.kind) {
    case "awsOpenSearch": return `Amazon OpenSearch Service · ${p.region}`;
    case "awsOpenSearchServerless": return `OpenSearch Serverless · ${p.region}`;
    case "inCluster": return "in the cluster";
    case "loopback": return "sidecar (localhost)";
    case "external": return "external host";
    default: return "region" in p ? `AWS · ${p.region}` : "";
  }
}

/** How kns signs in, in words. */
export function authLabel(a: SearchAuth): string {
  switch (a.kind) {
    case "basic": return `as ${a.user ?? "?"}${a.from ? ` · ${a.from}` : ""}`;
    case "apiKey": return `API key${a.from ? ` · ${a.from}` : ""}`;
    case "sigv4": return `SigV4 (${a.service ?? "es"}) · ${a.profile ? `AWS profile ${a.profile}` : "default AWS credentials"}`;
    default: return "no auth";
  }
}

/** The candidate `:datastores` asked to open first: same host and port, else same host (`svc.ns.svc.cluster.local` = `svc.ns`). */
export function preferredCandidate(cands: readonly SearchCandidate[], prefer: { host: string; port: number } | undefined): SearchCandidate | undefined {
  if (!prefer) return undefined;
  const norm = (h: string) => h.trim().toLowerCase().replace(/\.$/, "").replace(/\.svc(\.cluster\.local)?$/, "");
  const hits = cands.filter((c) => norm(c.host) === norm(prefer.host));
  return hits.find((c) => c.port === prefer.port) ?? hits[0];
}

/** One line for a candidate in the picker. */
export function candidateLabel(c: SearchCandidate): string {
  const where = providerLabel(c.provider);
  return `${c.url}${where ? ` · ${where}` : ""}`;
}

/** The mode to open a candidate with: the suggested one, but never a relay pod in a read-only context. */
export function defaultMode(c: SearchCandidate, readOnly: boolean): SearchMode {
  if (c.route !== "remote") return "auto";
  if (readOnly) return "direct";
  return c.suggestedMode ?? "relay";
}

/** Whether connecting needs the human's go-ahead first (a relay pod is a cluster write). */
export function needsAsk(c: SearchCandidate, mode: SearchMode): boolean {
  return c.route === "remote" && mode === "relay";
}

const READS = /^(_search(\/(template|scroll))?|_msearch(\/template)?|_count|_mget|_explain\/[^/]+|_validate\/query|_field_caps|_analyze|_termvectors(\/[^/]+)?|_mtermvectors|_render\/template(\/[^/]+)?|_rank_eval|_sql(\/translate)?|_plugins\/_sql(\/_explain)?|_plugins\/_ppl(\/_explain)?|_opendistro\/_sql)$/i;

/** Requests that only read (the same rule as search.rs `is_read_request`, for the console's hint). */
export function isReadRequest(method: string, path: string): boolean {
  const m = method.trim().toUpperCase();
  if (m === "GET" || m === "HEAD") return true;
  if (m !== "POST") return false;
  const segs = path.split("?")[0].split("/").filter(Boolean).map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  });
  const i = segs.findIndex((s) => s.startsWith("_") && s !== "_all");
  return i >= 0 && READS.test(segs.slice(i).join("/"));
}

export interface ConsoleRequest {
  method: string;
  path: string;
  body?: string;
}

/**
 * The console's text: the first non-empty line is `METHOD /path` (Kibana / Dev Tools style), the
 * rest is the body. A missing method is GET; a missing leading slash is added.
 */
export function parseConsole(text: string): ConsoleRequest | null {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const i = lines.findIndex((l) => l.trim() && !l.trim().startsWith("#") && !l.trim().startsWith("//"));
  if (i < 0) return null;
  const head = lines[i].trim();
  const m = head.match(/^(GET|HEAD|POST|PUT|DELETE|PATCH)\s+(\S+)\s*$/i) ?? head.match(/^(\S+)$/);
  if (!m) return null;
  const [method, rawPath] = m.length === 3 ? [m[1].toUpperCase(), m[2]] : ["GET", m[1]];
  if (!rawPath.startsWith("/") && /^[A-Z]+$/.test(rawPath)) return null;
  const path = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  const body = lines.slice(i + 1).join("\n").trim();
  return { method, path, body: body || undefined };
}

/** One line under a page of documents. */
export function hitsSummary(h: SearchHits, from: number): string {
  const total = h.total === undefined ? "" : ` of ${h.total.toLocaleString("en-US")}${h.totalExact ? "" : "+"}`;
  const range = h.hits.length ? `${from + 1}–${from + h.hits.length}` : "0";
  return `${range}${total}${h.tookMs !== undefined ? ` · ${h.tookMs} ms` : ""}`;
}

/** Copyable text of a page: tab-separated with a header (`_id` first). */
export function hitsTsv(h: SearchHits): string {
  const esc = (v: string | null) => (v ?? "").replace(/[\t\n\r]/g, " ");
  return [["_id", ...h.columns].join("\t"), ...h.hits.map((x) => [x.id, ...x.values].map(esc).join("\t"))].join("\n");
}

/** The console's starting text for an index. */
export function consoleTemplate(index: string | null): string {
  if (!index) return "GET /_cat/indices?v&s=index\n";
  const i = /^[\w.*,-]+$/.test(index) ? index : encodeURIComponent(index);
  return `POST /${i}/_search\n{\n  "size": 20,\n  "query": { "match_all": {} }\n}\n`;
}
