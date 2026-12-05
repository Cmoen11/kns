// Mock of SearchBackend (contract/search.ts). Pods named like a search server (opensearch,
// elasticsearch, search) run OpenSearch 2.17 in the cluster; app rows (api, orders, checkout, web,
// worker) point at an Amazon OpenSearch Service domain in the VPC (`vpc-shop-logs-…`, SigV4 with
// the context's AWS profile, through a relay pod) and, for api, also at the in-cluster one. The
// `staging` context's domain uses a master user whose password is `secret`. Indices: orders by
// month (alias `orders`), customers, products, the `logs-app` data stream and system indices.
import type { SearchBackend, SearchCandidate, SearchHits, SearchIndex, SearchIndexInfo, SearchTarget } from "../types";
import { delay, fail, mockContextFlags, mockId } from "./shared";

type Doc = { _id: string; _source: Record<string, unknown> };
interface MockIndex {
  name: string;
  docs: Doc[];
  mapping: Record<string, unknown>;
  health: string;
  replicas: number;
  aliases?: string[];
  dataStream?: string;
}

const NAMES = ["Ada Lovelace", "Grace Hopper", "Linus Torvalds", "Margaret Hamilton", "Ken Thompson", "Barbara Liskov", "Edsger Dijkstra", "Frances Allen"];
const COUNTRIES = ["NO", "SE", "DK", "DE", "NL", "GB"];
const at = (i: number, month = 11) => new Date(Date.UTC(2026, month, 1) + i * 3_600_000 * 5).toISOString();
const kw = { type: "keyword" };
const text = { type: "text", fields: { keyword: { type: "keyword", ignore_above: 256 } } };

function makeIndices(): MockIndex[] {
  const order = (i: number, month: number): Doc => ({
    _id: `o-${month}-${i + 1}`,
    _source: {
      order_id: 10_000 + month * 1000 + i,
      status: ["paid", "shipped", "pending", "refunded"][i % 4],
      total: Number(((i * 37) % 900 + 9.5).toFixed(2)),
      currency: "NOK",
      created_at: at(i, month - 1),
      customer: { id: (i % 42) + 1, name: NAMES[i % NAMES.length], email: `user${(i % 42) + 1}@example.com`, country: COUNTRIES[i % COUNTRIES.length] },
      lines: Array.from({ length: (i % 3) + 1 }, (_, j) => ({ sku: `SKU-${(i * 13 + j) % 50}`, qty: (j % 4) + 1, price: 99 + j * 50 })),
      tags: i % 7 === 0 ? ["gift", "express"] : i % 3 === 0 ? ["express"] : [],
    },
  });
  const orderMapping = {
    properties: {
      order_id: { type: "long" }, status: kw, total: { type: "scaled_float", scaling_factor: 100 }, currency: kw, created_at: { type: "date" },
      customer: { properties: { id: { type: "long" }, name: text, email: kw, country: kw } },
      lines: { type: "nested", properties: { sku: kw, qty: { type: "integer" }, price: { type: "float" } } },
      tags: kw,
    },
  };
  const log = (i: number): Doc => ({
    _id: `l-${i}`,
    _source: {
      "@timestamp": new Date(Date.UTC(2026, 11, 5, 9) - i * 47_000).toISOString(),
      level: i % 17 === 0 ? "ERROR" : i % 5 === 0 ? "WARN" : "INFO",
      service: ["orders-api", "checkout", "worker"][i % 3],
      message: i % 17 === 0 ? "payment provider timed out after 30s" : i % 5 === 0 ? "slow query: 812 ms" : `handled ${["GET", "POST"][i % 2]} /api/orders`,
      trace_id: `4bf92f3577b34da6a3ce929d0e0e${(4736 + i).toString(16)}`,
      http: { method: ["GET", "POST"][i % 2], status: i % 17 === 0 ? 504 : 200, path: "/api/orders" },
    },
  });
  const logMapping = { properties: { "@timestamp": { type: "date" }, level: kw, service: kw, message: { type: "text" }, trace_id: kw, http: { properties: { method: kw, status: { type: "short" }, path: kw } } } };
  return [
    { name: "orders-2026.11", docs: Array.from({ length: 640 }, (_, i) => order(i, 11)), mapping: orderMapping, health: "green", replicas: 1, aliases: ["orders"] },
    { name: "orders-2026.12", docs: Array.from({ length: 212 }, (_, i) => order(i, 12)), mapping: orderMapping, health: "green", replicas: 1, aliases: ["orders", "orders-current"] },
    {
      name: "customers", health: "green", replicas: 1,
      docs: Array.from({ length: 42 }, (_, i) => ({ _id: String(i + 1), _source: { id: i + 1, name: NAMES[i % NAMES.length], email: `user${i + 1}@example.com`, country: COUNTRIES[i % COUNTRIES.length], created_at: at(i, 1), vip: i % 9 === 0 } })),
      mapping: { properties: { id: { type: "long" }, name: text, email: kw, country: kw, created_at: { type: "date" }, vip: { type: "boolean" } } },
    },
    {
      name: "products", health: "yellow", replicas: 2,
      docs: Array.from({ length: 50 }, (_, i) => ({ _id: `SKU-${i}`, _source: { sku: `SKU-${i}`, title: ["Mechanical keyboard", "USB-C hub", "4K monitor", "Desk lamp", "Headphones"][i % 5] + ` ${i}`, price: 99 + (i % 10) * 50, stock: (i * 7) % 30, categories: ["office", i % 2 ? "audio" : "video"] } })),
      mapping: { properties: { sku: kw, title: text, price: { type: "float" }, stock: { type: "integer" }, categories: kw } },
    },
    { name: ".ds-logs-app-2026.12.04-000001", docs: Array.from({ length: 300 }, (_, i) => log(i + 300)), mapping: logMapping, health: "green", replicas: 1, dataStream: "logs-app" },
    { name: ".ds-logs-app-2026.12.05-000002", docs: Array.from({ length: 300 }, (_, i) => log(i)), mapping: logMapping, health: "green", replicas: 1, dataStream: "logs-app" },
    { name: ".kibana_1", docs: [{ _id: "config:2.17.0", _source: { type: "config", config: { buildNum: 7800 } } }], mapping: { properties: { type: kw } }, health: "green", replicas: 1 },
    { name: ".opendistro-job-scheduler-lock", docs: [], mapping: { properties: {} }, health: "green", replicas: 1 },
    { name: ".plugins-ml-config", docs: [{ _id: "master_key", _source: { type: "ml_config" } }], mapping: { properties: { type: kw } }, health: "green", replicas: 1 },
  ];
}

interface MockSession {
  context: string;
  confirmName: string;
  indices: MockIndex[];
}
const sessions = new Map<string, MockSession>();

const SERVER_NAME = /(opensearch|elastic|(^|[-_.])(search|es)($|[-_.\d]))/i;
const APP_NAME = /(^|[-_.])(api|orders|checkout|web|worker)($|[-_.\d])/i;
const awsDomain = (context: string) => (context === "staging" ? "search-shop-staging-k2j4h1.eu-north-1.es.amazonaws.com" : "vpc-shop-logs-abc123xyz.eu-west-1.es.amazonaws.com");

function target(context: string, ns: string, name: string, resource: string): SearchTarget | null {
  const pod = resource === "pods" ? name : `${name}-7d9f8b6c4-x2k9p`;
  if (SERVER_NAME.test(name)) {
    const c: SearchCandidate = {
      id: "0", flavor: "opensearch", url: `https://${resource === "pods" ? name : `${name}-0`}:9200`, host: resource === "pods" ? name : `${name}-0`, port: 9200, scheme: "https", schemeGuessed: true,
      provider: { kind: "inCluster" }, route: "pod", container: "opensearch", keys: [],
      auth: { kind: "basic", user: "admin", from: "env OPENSEARCH_INITIAL_ADMIN_PASSWORD (secret/opensearch-admin:password)" },
    };
    return { found: "server", namespace: ns, pod: resource === "pods" ? name : `${name}-0`, candidates: [c] };
  }
  if (/^helpdesk/.test(name)) {
    const host = "es.helpdesk-vendor.example.net";
    const c: SearchCandidate = {
      id: "0", flavor: "elasticsearch", url: `https://${host}:9243`, host, port: 9243, scheme: "https", schemeGuessed: false,
      provider: { kind: "external" }, route: "remote", container: "helpdesk", keys: ["ELASTICSEARCH_URL", "ELASTICSEARCH_API_KEY"],
      auth: { kind: "apiKey", from: "env ELASTICSEARCH_API_KEY (secret/helpdesk-search:apiKey)" }, suggestedMode: "direct",
    };
    return { found: "app", namespace: ns, pod, candidates: [c] };
  }
  if (!APP_NAME.test(name)) return null;
  const staging = context === "staging";
  const host = awsDomain(context);
  const region = staging ? "eu-north-1" : "eu-west-1";
  const readOnly = mockContextFlags(context).readOnly;
  const aws: SearchCandidate = {
    id: "0", flavor: "opensearch", url: `https://${host}:443`, host, port: 443, scheme: "https", schemeGuessed: false,
    provider: { kind: "awsOpenSearch", region }, route: "remote", inVpc: !staging, container: "app",
    auth: staging
      ? { kind: "basic", user: "master", from: "env OPENSEARCH_PASSWORD (secret/search-master:password)" }
      : { kind: "sigv4", profile: context === "default" ? undefined : "sso-dev-eks", service: "es", region },
    keys: staging ? ["OPENSEARCH_URL", "OPENSEARCH_USERNAME", "OPENSEARCH_PASSWORD"] : ["OPENSEARCH_URL"],
    suggestedMode: readOnly || staging ? "direct" : "relay",
  };
  const candidates = [aws];
  if (/api/.test(name)) {
    candidates.push({
      id: "1", flavor: "opensearch", url: "http://opensearch.search.svc.cluster.local:9200", host: "opensearch.search.svc.cluster.local", port: 9200, scheme: "http", schemeGuessed: false,
      provider: { kind: "inCluster" }, route: "cluster", container: "app", auth: { kind: "none" }, keys: ["SPRING_ELASTICSEARCH_URIS"],
    });
  }
  return { found: "app", namespace: ns, pod, candidates, notes: staging ? undefined : ["secret search-readonly is not readable (Forbidden)"] };
}

// ── query evaluation (a small subset: field:value terms, free text, match_all/term/match/range DSL) ──

function flatten(v: unknown, prefix = "", out: [string, string | null][] = []): [string, string | null][] {
  if (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length) {
    for (const k of Object.keys(v as object).sort()) flatten((v as Record<string, unknown>)[k], prefix ? `${prefix}.${k}` : k, out);
  } else if (!prefix) out.push(["_source", v === null ? null : JSON.stringify(v)]);
  else out.push([prefix, v === null || v === undefined ? null : typeof v === "string" ? v : JSON.stringify(v)]);
  return out;
}

const get = (src: Record<string, unknown>, path: string): unknown => path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), src);
const has = (v: unknown, want: string): boolean => (Array.isArray(v) ? v.some((x) => has(x, want)) : String(v ?? "").toLowerCase().includes(want.toLowerCase()));

function matchQueryString(q: string, d: Doc): boolean {
  const terms = q.replace(/\bAND\b/g, " ").split(/\s+/).filter(Boolean);
  return terms.every((t) => {
    const m = t.match(/^([\w.@]+):(.*)$/);
    if (!m) return has(d._source, t.replace(/\*/g, "")) || JSON.stringify(d._source).toLowerCase().includes(t.replace(/\*/g, "").toLowerCase());
    const [, field, raw] = m;
    const val = raw.replace(/^"|"$/g, "");
    const v = get(d._source, field.replace(/\.keyword$/, ""));
    const range = val.match(/^([<>]=?)(.+)$/);
    if (range) {
      const [a, b] = [Number(v), Number(range[2])];
      return range[1] === ">" ? a > b : range[1] === ">=" ? a >= b : range[1] === "<" ? a < b : a <= b;
    }
    return val === "*" ? v !== undefined : has(v, val.replace(/\*/g, ""));
  });
}

function matchDsl(q: Record<string, unknown> | undefined, d: Doc): boolean {
  if (!q || "match_all" in q) return true;
  const [kind, body] = Object.entries(q)[0] ?? [];
  const field = body && typeof body === "object" ? Object.entries(body as object)[0] : undefined;
  if (kind === "query_string") return matchQueryString(String((body as { query?: string }).query ?? ""), d);
  if ((kind === "term" || kind === "match" || kind === "match_phrase") && field) {
    const want = typeof field[1] === "object" && field[1] ? ((field[1] as { value?: unknown; query?: unknown }).value ?? (field[1] as { query?: unknown }).query) : field[1];
    return has(get(d._source, field[0].replace(/\.keyword$/, "")), String(want));
  }
  if (kind === "range" && field) {
    const v = Number(get(d._source, field[0])) || Date.parse(String(get(d._source, field[0])));
    const r = field[1] as Record<string, unknown>;
    const n = (x: unknown) => (typeof x === "number" ? x : Number(x) || Date.parse(String(x)));
    return (r.gte === undefined || v >= n(r.gte)) && (r.gt === undefined || v > n(r.gt)) && (r.lte === undefined || v <= n(r.lte)) && (r.lt === undefined || v < n(r.lt));
  }
  if (kind === "bool") {
    const b = body as { must?: unknown; filter?: unknown; must_not?: unknown; should?: unknown };
    const list = (x: unknown) => (Array.isArray(x) ? x : x ? [x] : []) as Record<string, unknown>[];
    return list(b.must).concat(list(b.filter)).every((c) => matchDsl(c, d)) && !list(b.must_not).some((c) => matchDsl(c, d)) && (list(b.should).length === 0 || list(b.should).some((c) => matchDsl(c, d)));
  }
  return true;
}

function resolve(s: MockSession, pattern: string): MockIndex[] {
  const parts = pattern.split(",");
  const re = (p: string) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
  return s.indices.filter((ix) => parts.some((p) => re(p).test(ix.name) || ix.aliases?.includes(p) || ix.dataStream === p));
}

function search(s: MockSession, pattern: string, body: Record<string, unknown>): Record<string, unknown> {
  const ixs = resolve(s, pattern);
  if (!ixs.length) throw { status: 404, error: { type: "index_not_found_exception", reason: `no such index [${pattern}]` } };
  let docs = ixs.flatMap((ix) => ix.docs.map((d) => ({ ...d, _index: ix.name })));
  docs = docs.filter((d) => matchDsl(body.query as Record<string, unknown> | undefined, d));
  const sort = (body.sort as Record<string, { order?: string }>[] | undefined)?.[0];
  if (sort) {
    const [field, spec] = Object.entries(sort)[0];
    const dir = spec?.order === "desc" ? -1 : 1;
    const f = field.replace(/\.keyword$/, "");
    if (/^(title|message|name|customer\.name)$/.test(field)) throw { status: 400, error: { type: "illegal_argument_exception", reason: `Text fields are not optimised for operations that require per-document field data like aggregations and sorting, so these operations are disabled by default. Please use a keyword field instead. Alternatively, set fielddata=true on [${field}] in order to load field data by uninverting the inverted index.` } };
    docs = [...docs].sort((a, b) => {
      const x = get(a._source, f), y = get(b._source, f);
      if (x === undefined) return 1;
      if (y === undefined) return -1;
      return (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y))) * dir;
    });
  }
  const from = Number(body.from ?? 0), size = Number(body.size ?? 10);
  const total = docs.length;
  const scored = !sort && body.query && !("match_all" in (body.query as object));
  return {
    took: 2 + (total % 7), timed_out: false, _shards: { total: ixs.length, successful: ixs.length, skipped: 0, failed: 0 },
    hits: { total: { value: Math.min(total, 10000), relation: total > 10000 ? "gte" : "eq" }, max_score: scored ? 2.3 : 1, hits: docs.slice(from, from + size).map((d, i) => ({ _index: d._index, _id: d._id, _score: sort ? null : scored ? Number((2.3 - i * 0.07).toFixed(3)) : 1, _source: d._source })) },
  };
}

function fields(props: Record<string, unknown>, prefix = ""): { name: string; type: string }[] {
  const out: { name: string; type: string }[] = [];
  for (const k of Object.keys(props).sort()) {
    const v = props[k] as { type?: string; properties?: Record<string, unknown>; fields?: Record<string, { type?: string }> };
    const name = prefix ? `${prefix}.${k}` : k;
    out.push({ name, type: v.type ?? (v.properties ? "object" : "unknown") });
    if (v.properties) out.push(...fields(v.properties, name));
    for (const [sub, sv] of Object.entries(v.fields ?? {})) out.push({ name: `${name}.${sub}`, type: sv.type ?? "unknown" });
  }
  return out;
}

const READS = /^(_search(\/(template|scroll))?|_msearch(\/template)?|_count|_mget|_explain\/[^/]+|_validate\/query|_field_caps|_analyze|_termvectors(\/[^/]+)?|_mtermvectors|_render\/template(\/[^/]+)?|_rank_eval|_sql(\/translate)?|_plugins\/_sql(\/_explain)?|_plugins\/_ppl(\/_explain)?|_opendistro\/_sql)$/i;
function isRead(method: string, path: string): boolean {
  const m = method.toUpperCase();
  if (m === "GET" || m === "HEAD") return true;
  if (m !== "POST") return false;
  const segs = path.split("?")[0].split("/").filter(Boolean);
  const i = segs.findIndex((s) => s.startsWith("_"));
  return i >= 0 && READS.test(segs.slice(i).join("/"));
}

const sessionOf = (id: string) => sessions.get(id);
const closed = () => fail("SearchClosed", "the search connection is closed; open it again", 404);
const pretty = (v: unknown) => JSON.stringify(v, null, 2);

export const searchMock: SearchBackend = {
  searchDetect: (req) => {
    const t = target(req.ref.context, req.ref.namespace ?? "default", req.ref.name, req.ref.gvr.resource);
    if (!t) return fail("NoSearch", `no OpenSearch or Elasticsearch found in ${req.ref.name}: no container runs one (image, port 9200) and no env names one (OPENSEARCH_URL, ELASTICSEARCH_HOSTS, ES_HOST, a *.es.amazonaws.com URL, ...)`, 404);
    return delay(t, 250);
  },
  searchConnect: (req) => {
    const t = target(req.ref.context, req.ref.namespace ?? "default", req.ref.name, req.ref.gvr.resource);
    const c = t?.candidates.find((x) => x.id === req.candidate);
    if (!t || !c) return fail("NotFound", "that endpoint is no longer in the env; detect again", 404);
    const mode = req.mode === "auto" ? (c.route === "remote" ? (c.suggestedMode ?? "direct") : "auto") : req.mode;
    if (mode === "relay" && mockContextFlags(req.ref.context).readOnly) {
      return fail("ReadOnly", `context "${req.ref.context}" is read-only in kns settings: kns does not start a relay pod there; connect directly instead`, 403);
    }
    if (mode === "direct" && c.inVpc) return fail("Network", `connecting to ${c.host}:443 timed out`, 0);
    if (c.auth.kind === "basic" && req.ref.context === "staging" && req.password !== "secret") return fail("SearchAuth", "HTTP 401: Unauthorized", 0);
    const id = mockId("os-");
    const name = c.provider.kind === "awsOpenSearch" ? (req.ref.context === "staging" ? "shop-staging" : "shop-logs") : "opensearch";
    sessions.set(id, { context: req.ref.context, confirmName: name, indices: makeIndices() });
    const suffix = Math.random().toString(36).slice(2, 7);
    const via = mode === "relay" ? `relay pod kns-relay-${suffix} in ${t.namespace}` : mode === "direct" ? "direct from this machine" : c.route === "cluster" ? "port-forward to pod search/opensearch-0:9200" : `port-forward to pod ${t.namespace}/${t.pod}:9200`;
    const auth = req.user ? { kind: "basic" as const, user: req.user, from: "typed" } : c.auth;
    return delay(
      {
        id, url: c.url, via, auth, confirmName: name,
        cluster: { name: c.provider.kind === "awsOpenSearch" ? `123456789012:${name}` : name, version: "2.17.0", distribution: "opensearch", health: "yellow", nodes: 3, activeShards: 17, unassignedShards: 1 },
      },
      mode === "relay" ? 1400 : 350,
    );
  },
  searchClose: (id) => {
    sessions.delete(id);
    return delay(undefined);
  },
  searchIndices: (id) => {
    const s = sessionOf(id);
    if (!s) return closed();
    const indices: SearchIndex[] = s.indices.map((ix) => ({
      name: ix.name, health: ix.health, status: "open", docs: ix.docs.length, bytes: ix.docs.length * 2400 + 20_800, primaries: 1, replicas: ix.replicas,
      aliases: ix.aliases, dataStream: ix.dataStream, system: ix.name.startsWith("."),
    }));
    return delay({ indices: indices.sort((a, b) => a.name.localeCompare(b.name)), dataStreams: ["logs-app"] }, 150);
  },
  searchIndex: (req) => {
    const s = sessionOf(req.session);
    if (!s) return closed();
    const ix = resolve(s, req.index)[0];
    if (!ix) return fail("NotFound", `HTTP 404: index_not_found_exception: no such index [${req.index}]`);
    const settings = { index: { number_of_shards: "1", number_of_replicas: String(ix.replicas), creation_date: String(Date.UTC(2026, 10, 1)), uuid: "Zq3uX6k5Rk2yq1f9w3b8Lg", provided_name: ix.name, refresh_interval: "1s", version: { created: "136377827" } } };
    const info: SearchIndexInfo = { fields: fields((ix.mapping.properties ?? {}) as Record<string, unknown>), mapping: pretty(ix.mapping), settings: pretty(settings), shards: 1, replicas: ix.replicas, created: new Date(Date.UTC(2026, 10, 1)).toISOString() };
    return delay(info, 90);
  },
  searchDocs: (req) => {
    const s = sessionOf(req.session);
    if (!s) return closed();
    let body: Record<string, unknown>;
    if (req.dsl?.trim()) {
      try {
        body = JSON.parse(req.dsl);
      } catch (e) {
        return fail("Invalid", `the query is not JSON: ${(e as Error).message}`);
      }
      if (!["query", "aggs", "sort", "_source", "size", "from"].some((k) => k in body)) body = { query: body };
    } else body = { query: req.query?.trim() ? { query_string: { query: req.query.trim() } } : { match_all: {} } };
    body.from = req.from;
    body.size = Math.min(Math.max(req.size, 1), 500);
    if (req.sort) body.sort = [{ [req.sort]: { order: req.desc ? "desc" : "asc", unmapped_type: "keyword" } }];
    let resp: Record<string, unknown>;
    try {
      resp = search(s, req.index, body);
    } catch (e) {
      const err = e as { status: number; error: { type: string; reason: string } };
      return fail(err.status === 404 ? "NotFound" : "Search", `HTTP ${err.status}: ${err.error.type}: ${err.error.reason}`);
    }
    const hits = (resp.hits as { total: { value: number; relation: string }; hits: { _id: string; _index: string; _score: number | null; _source: Record<string, unknown> }[] });
    const columns: string[] = [];
    const flat = hits.hits.map((h) => {
      const pairs = flatten(h._source);
      for (const [k] of pairs) if (!columns.includes(k) && columns.length < 200) columns.push(k);
      return new Map(pairs);
    });
    const out: SearchHits = {
      columns,
      hits: hits.hits.map((h, i) => ({ id: h._id, index: h._index, score: h._score ?? undefined, values: columns.map((c) => flat[i].get(c) ?? null), source: pretty(h._source) })),
      total: hits.total.value, totalExact: hits.total.relation === "eq", tookMs: resp.took as number, request: pretty(body),
    };
    return delay(out, 120);
  },
  searchRequest: (req) => {
    const s = sessionOf(req.session);
    if (!s) return closed();
    const method = req.method.trim().toUpperCase();
    if (!["GET", "HEAD", "POST", "PUT", "DELETE"].includes(method)) return fail("Invalid", "the method must be GET, HEAD, POST, PUT or DELETE");
    const path = req.path.trim().startsWith("/") ? req.path.trim() : `/${req.path.trim()}`;
    if (!isRead(method, path)) {
      if (!req.write) return fail("SearchReadOnly", `${method} ${path} can change data: turn writes on to send it (the view is read-only)`, 403);
      const f = mockContextFlags(s.context);
      if (f.readOnly) return fail("ReadOnly", `${s.context} is read-only: writes to the cluster are off`, 403);
      if (f.protected && req.confirmText !== s.confirmName) return fail("ConfirmText", `${s.context} is a protected context: type ${s.confirmName} to write`, 409);
    }
    const started = performance.now();
    const [p, q = ""] = path.split("?");
    const segs = p.split("/").filter(Boolean);
    const reply = (status: number, body: unknown, contentType = "application/json; charset=UTF-8") =>
      delay({ status, body: typeof body === "string" ? body : pretty(body), truncated: false, contentType, elapsedMs: Math.round(performance.now() - started) + 4 }, 110);
    let body: Record<string, unknown> = {};
    if (req.body?.trim()) {
      try {
        body = JSON.parse(req.body);
      } catch (e) {
        return reply(400, { error: { type: "parse_exception", reason: (e as Error).message }, status: 400 });
      }
    }
    if (!segs.length) return reply(200, { name: "c7f2a1b9", cluster_name: `123456789012:${s.confirmName}`, cluster_uuid: "q1w2e3r4t5", version: { distribution: "opensearch", number: "2.17.0", build_type: "tar", lucene_version: "9.11.1" }, tagline: "The OpenSearch Project: https://opensearch.org/" });
    if (segs[0] === "_cluster" && segs[1] === "health") return reply(200, { cluster_name: `123456789012:${s.confirmName}`, status: "yellow", timed_out: false, number_of_nodes: 3, number_of_data_nodes: 3, active_primary_shards: 9, active_shards: 17, relocating_shards: 0, initializing_shards: 0, unassigned_shards: 1 });
    if (segs[0] === "_cat" && segs[1] === "indices") {
      const rows = s.indices.map((ix) => ({ health: ix.health, status: "open", index: ix.name, pri: "1", rep: String(ix.replicas), "docs.count": String(ix.docs.length), "store.size": `${((ix.docs.length * 2400 + 20_800) / 1024).toFixed(1)}kb` }));
      if (/format=json/.test(q)) return reply(200, rows);
      const head = "health status index                          pri rep docs.count store.size";
      return reply(200, [head, ...rows.map((r) => `${r.health.padEnd(6)} ${r.status.padEnd(6)} ${r.index.padEnd(30)} ${r.pri.padStart(3)} ${r.rep.padStart(3)} ${r["docs.count"].padStart(10)} ${r["store.size"].padStart(10)}`)].join("\n") + "\n", "text/plain; charset=UTF-8");
    }
    const api = segs.findIndex((x) => x.startsWith("_"));
    const index = api > 0 ? segs.slice(0, api).join("/") : api < 0 ? segs.join("/") : "_all";
    const op = api >= 0 ? segs[api] : "";
    try {
      if (op === "_search" || op === "_count") {
        const r = search(s, index === "_all" ? "*" : index, op === "_count" ? { query: body.query, size: 0 } : body);
        return op === "_count" ? reply(200, { count: (r.hits as { total: { value: number } }).total.value, _shards: r._shards }) : reply(200, r);
      }
      if (op === "_mapping") return reply(200, Object.fromEntries(resolve(s, index === "_all" ? "*" : index).map((ix) => [ix.name, { mappings: ix.mapping }])));
      if (method === "PUT" && api < 0) return reply(200, { acknowledged: true, shards_acknowledged: true, index });
      if (method === "DELETE" && api < 0) return reply(200, { acknowledged: true });
      if (op === "_doc" && method === "POST") return reply(201, { _index: index, _id: mockId(""), _version: 1, result: "created" });
    } catch (e) {
      const err = e as { status: number; error: unknown };
      return reply(err.status, { error: err.error, status: err.status });
    }
    return reply(404, { error: { root_cause: [{ type: "invalid_index_name_exception", reason: `no handler found for uri [${p}] and method [${method}]` }], type: "invalid_index_name_exception", reason: `no handler found for uri [${p}] and method [${method}]` }, status: 404 });
  },
};
