// Pure helpers of the database view (src/database): which rows look like a database, the tree's
// filter, and how results are shown.
import type { DbCredential, DbExternal, DbResult, DbSchemaEntry, DbSession, DbTarget, DbVia } from "../ipc/types";
import type { ObjectRef } from "../types";

/** Kinds the database view can open: a pod, something that has pods, or a CloudNativePG cluster. */
export function canOpen(ref: ObjectRef): boolean {
  const { group, resource } = ref.gvr;
  if (group === "postgresql.cnpg.io" && resource === "clusters") return true;
  if (group === "" && (resource === "pods" || resource === "services")) return true;
  return group === "apps" && (resource === "statefulsets" || resource === "deployments" || resource === "replicasets");
}

const DB_NAME = /(postgres|postgis|psql|pgsql|timescale|cnpg|mysql|maria|percona|galera|(^|[-_.])(pg|db|database|rdbms)($|[-_.\d]))/i;
/** Names that only sit next to a database (exporters, poolers, admin UIs, backups). */
const TOOL_NAME = /(exporter|bouncer|pgadmin|phpmyadmin|adminer|backup|pooler|operator|proxy|metrics|migrat)/i;

/**
 * Whether the row menu offers "open database" for a row: its name says database. Rust decides from
 * the pod spec; `:db` runs on any row of a kind that can have one.
 */
export function looksLikeDatabase(ref: ObjectRef): boolean {
  if (!canOpen(ref)) return false;
  if (ref.gvr.group === "postgresql.cnpg.io") return true;
  return DB_NAME.test(ref.name) && !TOOL_NAME.test(ref.name);
}

/** Namespaces and names of the cluster's own machinery, which does not keep app data in SQL. */
const SYSTEM_NS = /(^kube-|-system$|^cert-manager$|^monitoring$|^ingress|^istio|^linkerd|^argocd$|^flux)/;
const INFRA_NAME = /(redis|valkey|memcache|kafka|zookeeper|rabbit|nats|nginx|ingress|coredns|traefik|envoy|istio|linkerd|prometheus|grafana|loki|tempo|alertmanager|fluent|vector|cert-manager|controller|operator|exporter|proxy|backup|cache|search|elastic|opensearch|mongo|kube-)/i;

/**
 * Whether the row menu offers "open database" on an app's row: a pod, workload or Service whose env may
 * name a database outside it (Aurora, RDS, another host). Rust reads the env and says when it names none.
 */
export function mayUseDatabase(ref: ObjectRef): boolean {
  const { group, resource } = ref.gvr;
  const app = (group === "" && (resource === "pods" || resource === "services")) || (group === "apps" && (resource === "deployments" || resource === "statefulsets" || resource === "daemonsets"));
  if (!app || SYSTEM_NS.test(ref.namespace ?? "")) return false;
  return !INFRA_NAME.test(ref.name) && !TOOL_NAME.test(ref.name);
}

/** How a way to a database outside the pod reads in the view. */
export function viaLabel(via: DbVia): string {
  switch (via) {
    case "relay": return "relay pod";
    case "direct": return "direct";
    case "service": return "port-forward to the Service";
    case "pod": return "port-forward to the pod";
  }
}

/** The way to open first: the first one offered, but no relay pod in a read-only context (it is a cluster write). */
export function defaultVia(ext: DbExternal, readOnly: boolean): DbVia | undefined {
  return ext.via.find((v) => !(readOnly && v === "relay"));
}

/** `host:port` (IPv6 in brackets). */
export function hostPort(host: string, port: number): string {
  return `${host.includes(":") ? `[${host}]` : host}:${port}`;
}

/** One line for a target in the picker and the bar: what and where. */
export function targetLabel(t: DbTarget): string {
  if (!t.external) return `${t.engine === "postgres" ? "PostgreSQL" : "MySQL"} in ${t.pod} · ${t.container}`;
  const region = t.external.region ? ` · ${t.external.region}` : "";
  return `${t.external.label} · ${hostPort(t.external.host, t.port)}${region}`;
}

/** Every target behind an object, the first one first. */
export function allTargets(t: DbTarget): DbTarget[] {
  return [{ ...t, others: undefined }, ...(t.others ?? [])];
}

/** A host as the cluster's DNS reads it: `svc.ns.svc.cluster.local` and `svc.ns.svc` → `svc.ns`. */
export function sameHost(a: string, b: string): boolean {
  const norm = (h: string) => h.trim().toLowerCase().replace(/\.$/, "").replace(/\.svc(\.cluster\.local)?$/, "");
  return norm(a) === norm(b);
}

/** The target `:datastores` asked to open first: same host (or Service) and port, else same host. */
export function preferredTarget(targets: readonly DbTarget[], prefer: { host: string; port: number } | undefined): DbTarget | undefined {
  if (!prefer) return undefined;
  const hostOf = (t: DbTarget) => [t.external?.host, t.external?.service].filter((h): h is string => !!h);
  const hits = targets.filter((t) => hostOf(t).some((h) => sameHost(h, prefer.host)));
  return hits.find((t) => t.port === prefer.port) ?? hits[0];
}

/** Stable key of a target (the picker's value). */
export function targetKey(t: DbTarget): string {
  return t.external ? `${t.engine}/${t.external.host}:${t.port}` : `${t.engine}/pod/${t.pod}/${t.container}:${t.port}`;
}

/** How an open connection reaches its database, for the bar: `via relay pod kns-relay-x7k2p in payments`. */
export function routeLabel(s: DbSession): string {
  if (s.relay) return `via relay pod ${s.relay.pod} in ${s.relay.namespace}`;
  if (s.via === "direct") return "direct from this machine";
  return s.via ? `via ${viaLabel(s.via)}` : "";
}

/** The schemas and tables whose names contain the filter (case-insensitive); a matching schema keeps every table. */
export function filterTree(schemas: readonly DbSchemaEntry[], filter: string): DbSchemaEntry[] {
  const f = filter.trim().toLowerCase();
  if (!f) return [...schemas];
  const out: DbSchemaEntry[] = [];
  for (const s of schemas) {
    if (s.name.toLowerCase().includes(f)) out.push(s);
    else {
      const tables = s.tables.filter((t) => t.name.toLowerCase().includes(f));
      if (tables.length) out.push({ ...s, tables });
    }
  }
  return out;
}

/** 1200 → 1.2k: the server's estimate of a table's rows. */
export function approxRows(n: number | undefined): string {
  if (n === undefined) return "";
  if (n < 1000) return `~${n}`;
  if (n < 1_000_000) return `~${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, "")}k`;
  return `~${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0).replace(/\.0$/, "")}M`;
}

/** One line under a result: rows, the command tag, time. */
export function resultSummary(r: DbResult): string {
  const parts: string[] = [];
  if (r.columns.length) parts.push(`${r.rows.length}${r.truncated ? "+" : ""} ${r.rows.length === 1 && !r.truncated ? "row" : "rows"}`);
  else if (r.affected !== undefined) parts.push(`${r.affected} ${r.affected === 1 ? "row" : "rows"} changed`);
  if (r.command && !r.columns.length) parts.unshift(r.command);
  parts.push(`${r.elapsedMs} ms`);
  return parts.join(" · ");
}

/** A credential as the "connect as" picker shows it. */
export function credentialLabel(c: DbCredential): string {
  const db = c.database ? ` → ${c.database}` : "";
  return `${c.user}${db}${c.from ? ` · ${c.from}` : " · no password"}`;
}

/** The default SQL for a table. */
export function selectSql(engine: "postgres" | "mysql", schema: string, table: string): string {
  const q = (s: string) => (engine === "postgres" ? `"${s.replace(/"/g, '""')}"` : `\`${s.replace(/`/g, "``")}\``);
  const plain = (s: string) => /^[a-z_][a-z0-9_]*$/.test(s);
  const name = (s: string) => (plain(s) ? s : q(s));
  return `SELECT * FROM ${name(schema)}.${name(table)} LIMIT 100;`;
}

/** Copyable text of a result: tab-separated with a header, NULL as an empty field. */
export function toTsv(r: DbResult): string {
  const esc = (v: string | null) => (v ?? "").replace(/[\t\n\r]/g, " ");
  return [r.columns.map((c) => c.name).join("\t"), ...r.rows.map((row) => row.map(esc).join("\t"))].join("\n");
}
