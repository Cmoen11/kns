//! Search view (`:search`, docs/tools.md#opensearch): browse an OpenSearch or Elasticsearch cluster
//! from inside kns: a server in a pod, or the one an app's env points at (Amazon OpenSearch
//! Service, OpenSearch Serverless, a Service in the cluster, another host).
//!
//! - **Detect.** A container whose image is OpenSearch / Elasticsearch (or that listens on 9200)
//!   is the server; else every container's env is read for endpoints (`crate::endpoints`):
//!   `OPENSEARCH_URL`, `ELASTICSEARCH_HOSTS`, `SPRING_ELASTICSEARCH_URIS`, `ES_HOST` + `ES_PORT`,
//!   any http(s) URL to `*.es.amazonaws.com` / `*.aoss.amazonaws.com`, ...
//! - **Route.** A server pod or a sidecar (localhost): a port-forward to the pod. A Service in the
//!   cluster: a port-forward to a running pod behind it. Anything else: a relay pod in the app's
//!   namespace (`crate::relay`, a cluster write: refused in a read-only context) or a connection
//!   straight from this machine. One HTTP/1.1 connection is kept per session and reopened when the
//!   server closes it.
//! - **TLS.** An AWS endpoint named with http is reached over https ([`upgrade_aws`]). To a
//!   remote host: verified with the platform's trust store against the real host
//!   name (SNI too), whatever the bytes travel through. Over a port-forward to a pod: not verified
//!   (the stream runs inside the API server's authenticated tunnel and in-cluster certificates are
//!   mostly self-signed); http or https is tried in turn when the env does not say.
//! - **Auth.** Basic auth or an API key from the env (passwords stay in Rust), else for an AWS
//!   endpoint SigV4 (service `es` / `aoss`, region from the host) with the credentials of the
//!   context's AWS profile, from `aws configure export-credentials`. Signing is done here
//!   ([`sigv4_authorization`]).
//! - **Read-only by default.** GET and HEAD, and POST to the reading APIs ([`is_read_request`]:
//!   `_search`, `_count`, `_msearch`, `_mget`, `_explain`, `_validate/query`, `_field_caps`,
//!   `_sql`, ...; an SQL statement must read: [`sql_reads`]). Anything else needs writes on:
//!   refused in a read-only context, and a protected context needs the cluster name typed
//!   (checked here). Responses are capped, every request has
//!   a timeout, and server text is redacted before it reaches the window.
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::client::conn::http1;
use hyper_util::rt::TokioIo;
use sha2::{Digest, Sha256};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

use crate::{
    contract::{
        SearchAuth, SearchAuthKind, SearchCandidate, SearchCluster, SearchConnectRequest, SearchDocsRequest, SearchField, SearchFlavor, SearchFound, SearchHit, SearchHits,
        SearchIndex, SearchIndexInfo, SearchIndexRequest, SearchIndices, SearchMode, SearchRawRequest, SearchRawResponse, SearchRoute, SearchSession, SearchTarget,
    },
    endpoints::{self, Provider, SearchEndpoint},
    env::{self, RawEnv},
    forward::pod_spec,
    ipc::{BackendError, Gvr, Json, ObjRef, Result},
    objects, redact,
    relay::{self, BoxIo, Tunnel},
    session::{Session, api_path, with_query},
    state::{AppState, lock},
};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// Sessions nobody used for this long are closed when another one opens.
const IDLE_CLOSE: Duration = Duration::from_secs(30 * 60);
/// A response body is read up to this size.
const MAX_BODY: usize = 8 * 1024 * 1024;
/// The console shows this much of a body.
const MAX_SHOWN: usize = 1024 * 1024;
/// A cell longer than this is cut (characters).
const MAX_CELL: usize = 2000;
const MAX_COLUMNS: usize = 200;
const MAX_SIZE: u32 = 500;
/// AWS credentials are fetched again after this long when they carry no expiry.
const CREDS_TTL: Duration = Duration::from_secs(10 * 60);

// ───────────────────────── small helpers ─────────────────────────

fn arr(v: Option<&Json>) -> &[Json] {
    v.and_then(Json::as_array).map(Vec::as_slice).unwrap_or_default()
}

fn s<'a>(v: &'a Json, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Json::as_str)
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn cut(v: &str, max: usize) -> String {
    match v.char_indices().nth(max) {
        Some((i, _)) => format!("{}…", &v[..i]),
        None => v.to_string(),
    }
}

fn origin(e: &RawEnv) -> String {
    match &e.from {
        Some(f) => format!("env {} ({f})", e.key),
        None => format!("env {}", e.key),
    }
}

fn first<'a>(env: &'a [RawEnv], keys: &[&str]) -> Option<&'a RawEnv> {
    keys.iter().find_map(|k| env.iter().find(|e| e.key == *k && e.value.as_deref().is_some_and(|v| !v.is_empty())))
}

fn env_is(env: &[RawEnv], keys: &[&str], want: &str) -> bool {
    first(env, keys).and_then(|e| e.value.as_deref()).is_some_and(|v| v.trim().eq_ignore_ascii_case(want))
}

// ───────────────────────── SigV4 (pure) ─────────────────────────

/// HMAC-SHA256 (RFC 2104).
pub fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    const BLOCK: usize = 64;
    let mut k = [0u8; BLOCK];
    if key.len() > BLOCK {
        k[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    inner.update(k.map(|b| b ^ 0x36));
    inner.update(data);
    let mut outer = Sha256::new();
    outer.update(k.map(|b| b ^ 0x5c));
    outer.update(inner.finalize());
    outer.finalize().into()
}

/// RFC 3986 percent-encoding of everything but the unreserved characters (and `/` when `keep_slash`).
pub fn uri_encode(s: &str, keep_slash: bool) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') || (keep_slash && b == b'/') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// AWS credentials (Rust only).
#[derive(Clone)]
pub struct AwsCreds {
    pub access_key: String,
    pub secret_key: String,
    pub token: Option<String>,
}

impl std::fmt::Debug for AwsCreds {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AwsCreds(..)")
    }
}

/// The signing key of a day, region and service.
pub fn sigv4_key(secret: &str, date: &str, region: &str, service: &str) -> [u8; 32] {
    let k = hmac_sha256(format!("AWS4{secret}").as_bytes(), date.as_bytes());
    let k = hmac_sha256(&k, region.as_bytes());
    let k = hmac_sha256(&k, service.as_bytes());
    hmac_sha256(&k, b"aws4_request")
}

/// The `Authorization` header of a request (AWS Signature Version 4). `path` is the canonical URI
/// (already encoded as the service expects), `query` the canonical query string, `headers` the
/// headers to sign (`host` and `x-amz-date` at least), `amz_date` `YYYYMMDDTHHMMSSZ`.
#[allow(clippy::too_many_arguments)]
pub fn sigv4_authorization(creds: &AwsCreds, region: &str, service: &str, method: &str, path: &str, query: &str, headers: &[(String, String)], payload_sha256: &str, amz_date: &str) -> String {
    let mut hs: Vec<(String, String)> = headers.iter().map(|(k, v)| (k.to_ascii_lowercase(), v.split_whitespace().collect::<Vec<_>>().join(" "))).collect();
    hs.sort();
    let canonical_headers: String = hs.iter().map(|(k, v)| format!("{k}:{v}\n")).collect();
    let signed: String = hs.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>().join(";");
    let canonical = format!("{method}\n{path}\n{query}\n{canonical_headers}\n{signed}\n{payload_sha256}");
    let date = &amz_date[..8.min(amz_date.len())];
    let scope = format!("{date}/{region}/{service}/aws4_request");
    let to_sign = format!("AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}", hex(&Sha256::digest(canonical.as_bytes())));
    let sig = hex(&hmac_sha256(&sigv4_key(&creds.secret_key, date, region, service), to_sign.as_bytes()));
    format!("AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed}, Signature={sig}", creds.access_key)
}

// ───────────────────────── requests (pure) ─────────────────────────

/// A request path as typed (`/orders/_search?size=5`), decoded into segments and query pairs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApiPath {
    pub segments: Vec<String>,
    pub query: Vec<(String, Option<String>)>,
}

impl ApiPath {
    pub fn parse(p: &str) -> Result<ApiPath> {
        let p = p.trim();
        if p.len() > 8192 || p.chars().any(|c| c.is_control()) || p.contains('#') {
            return Err(BackendError::invalid("not a request path"));
        }
        let p = if p.starts_with('/') { p.to_string() } else { format!("/{p}") };
        if p.starts_with("//") {
            return Err(BackendError::invalid("the path must start with a single /"));
        }
        let (path, q) = p.split_once('?').unwrap_or((&p, ""));
        let dec = |s: &str| percent_encoding::percent_decode_str(&s.replace('+', "%20")).decode_utf8_lossy().into_owned();
        let segments: Vec<String> = path.split('/').filter(|s| !s.is_empty()).map(|s| percent_encoding::percent_decode_str(s).decode_utf8_lossy().into_owned()).collect();
        if segments.iter().any(|s| s == "." || s == ".." || s.contains('/')) {
            return Err(BackendError::invalid("the path may not contain . or .. segments"));
        }
        let query = q
            .split('&')
            .filter(|kv| !kv.is_empty())
            .map(|kv| match kv.split_once('=') {
                Some((k, v)) => (dec(k), Some(dec(v))),
                None => (dec(kv), None),
            })
            .collect();
        Ok(ApiPath { segments, query })
    }

    /// The path on the wire (each segment encoded), under `base` (`""` or `/prefix`).
    pub fn wire_path(&self, base: &str) -> String {
        let p: String = self.segments.iter().map(|s| format!("/{}", uri_encode(s, false))).collect();
        let p = format!("{base}{p}");
        if p.is_empty() { "/".into() } else { p }
    }

    /// The query on the wire, sorted (also the canonical query of SigV4).
    pub fn wire_query(&self) -> String {
        let mut pairs: Vec<(String, String)> = self.query.iter().map(|(k, v)| (uri_encode(k, false), uri_encode(v.as_deref().unwrap_or(""), false))).collect();
        pairs.sort();
        pairs.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&")
    }

    /// The segments from the first API segment (`_search`, `_cat`, ...) on, lowercase; `_all` is
    /// an index expression (`/_all/_search`).
    fn api(&self) -> Vec<String> {
        let i = self.segments.iter().position(|s| s.starts_with('_') && s != "_all").unwrap_or(self.segments.len());
        self.segments[i..].iter().map(|s| s.to_ascii_lowercase()).collect()
    }
}

/// Requests that only read: GET and HEAD, and POST to a reading API. Everything else (PUT,
/// DELETE, POST to an index, `_bulk`, `_update_by_query`, `_reindex`, `_doc`, ...) needs writes on.
pub fn is_read_request(method: &str, path: &ApiPath) -> bool {
    match method.to_ascii_uppercase().as_str() {
        "GET" | "HEAD" => true,
        "POST" => {
            let api = path.api();
            let a: Vec<&str> = api.iter().map(String::as_str).collect();
            matches!(
                a.as_slice(),
                ["_search"]
                    | ["_search", "template"]
                    | ["_search", "scroll"]
                    | ["_msearch"]
                    | ["_msearch", "template"]
                    | ["_count"]
                    | ["_mget"]
                    | ["_explain", _]
                    | ["_validate", "query"]
                    | ["_field_caps"]
                    | ["_analyze"]
                    | ["_termvectors"]
                    | ["_termvectors", _]
                    | ["_mtermvectors"]
                    | ["_render", "template"]
                    | ["_render", "template", _]
                    | ["_rank_eval"]
                    | ["_sql"]
                    | ["_sql", "translate"]
                    | ["_plugins", "_sql"]
                    | ["_plugins", "_sql", "_explain"]
                    | ["_plugins", "_ppl"]
                    | ["_plugins", "_ppl", "_explain"]
                    | ["_opendistro", "_sql"]
            )
        }
        _ => false,
    }
}

/// The SQL plugin's statement of a request is a reading one (`SELECT`, `SHOW`, `DESCRIBE`,
/// `EXPLAIN`, `WITH`; one statement), or the request is no SQL one. OpenSearch runs `DELETE`
/// through `_plugins/_sql` when `plugins.sql.delete.enabled` is on; a statement kns cannot find
/// (not JSON, no `query`) does not count as reading, a cursor's next page does.
pub fn sql_reads(path: &ApiPath, body: Option<&str>) -> bool {
    let api = path.api();
    let a: Vec<&str> = api.iter().map(String::as_str).collect();
    if !matches!(a.as_slice(), ["_sql", ..] | ["_plugins", "_sql", ..] | ["_opendistro", "_sql", ..]) || a.last() == Some(&"_explain") || a == ["_sql", "translate"] {
        return true;
    }
    let body: Option<Json> = match body.map(str::trim).filter(|b| !b.is_empty()) {
        Some(b) => match serde_json::from_str(b) {
            Ok(v) => Some(v),
            Err(_) => return false,
        },
        None => None,
    };
    let from_query = path.query.iter().find(|(k, _)| k == "sql" || k == "query").and_then(|(_, v)| v.clone());
    let statement = body.as_ref().and_then(|b| s(b, "query").map(str::to_string)).or(from_query);
    match statement {
        Some(q) => {
            let q = q.trim().trim_end_matches(';');
            !q.contains(';') && matches!(crate::database::first_keyword(q).as_str(), "select" | "show" | "describe" | "desc" | "explain" | "with")
        }
        None => body.as_ref().is_some_and(|b| s(b, "cursor").is_some()),
    }
}

/// [`is_read_request`] and [`sql_reads`]: a request the read-only view sends.
pub fn is_read(method: &str, path: &ApiPath, body: Option<&str>) -> bool {
    is_read_request(method, path) && sql_reads(path, body)
}

/// `_msearch` and `_bulk` take newline-delimited JSON.
fn content_type(path: &ApiPath) -> &'static str {
    let api = path.api();
    if api.first().is_some_and(|a| a == "_bulk" || a == "_msearch") { "application/x-ndjson" } else { "application/json" }
}

// ───────────────────────── responses (pure) ─────────────────────────

/// A JSON leaf as a cell: strings as is, arrays and objects as JSON, `null` as none.
fn cell(v: &Json) -> Option<String> {
    match v {
        Json::Null => None,
        Json::String(s) => Some(cut(s, MAX_CELL)),
        Json::Bool(_) | Json::Number(_) => Some(v.to_string()),
        Json::Array(_) | Json::Object(_) => Some(cut(&v.to_string(), MAX_CELL)),
    }
}

/// (dotted path, cell) pairs of a document.
pub type Flat = Vec<(String, Option<String>)>;

/// `_source` as (dotted path, value) pairs: objects are walked, arrays are one value.
pub fn flatten(source: &Json) -> Flat {
    fn walk(prefix: &str, v: &Json, out: &mut Flat) {
        match v {
            Json::Object(m) if !m.is_empty() => {
                for (k, x) in m {
                    let p = if prefix.is_empty() { k.clone() } else { format!("{prefix}.{k}") };
                    walk(&p, x, out);
                }
            }
            _ if prefix.is_empty() => out.push(("_source".into(), cell(v))),
            _ => out.push((prefix.to_string(), cell(v))),
        }
    }
    let mut out = Vec::new();
    walk("", source, &mut out);
    out
}

/// A search response as a page of hits with `_source` flattened into columns (by name, first hit first).
pub fn hits_of(resp: &Json, request: String) -> SearchHits {
    let mut columns: Vec<String> = Vec::new();
    let mut flat: Vec<(SearchHit, Flat)> = Vec::new();
    for h in arr(resp.pointer("/hits/hits")) {
        let source = h.get("_source").cloned().unwrap_or(Json::Null);
        let pairs = flatten(&source);
        for (k, _) in &pairs {
            if columns.len() < MAX_COLUMNS && !columns.contains(k) {
                columns.push(k.clone());
            }
        }
        let pretty = serde_json::to_string_pretty(&source).unwrap_or_default();
        let hit = SearchHit {
            id: s(h, "_id").unwrap_or_default().to_string(),
            index: s(h, "_index").unwrap_or_default().to_string(),
            score: h.get("_score").and_then(Json::as_f64),
            values: Vec::new(),
            source: cut(&pretty, 256 * 1024),
        };
        flat.push((hit, pairs));
    }
    let hits = flat
        .into_iter()
        .map(|(mut hit, pairs)| {
            let map: HashMap<String, Option<String>> = pairs.into_iter().collect();
            hit.values = columns.iter().map(|c| map.get(c).cloned().flatten()).collect();
            hit
        })
        .collect();
    // 7.x+: {"value": n, "relation": "eq"}; 6.x: a number
    let total = resp.pointer("/hits/total");
    let (total, total_exact) = match total {
        Some(Json::Number(n)) => (n.as_u64(), true),
        Some(t) => (t.get("value").and_then(Json::as_u64), s(t, "relation") != Some("gte")),
        None => (None, false),
    };
    SearchHits { columns, hits, total, total_exact, took_ms: resp.get("took").and_then(Json::as_u64), request }
}

/// The search body of a documents page.
pub fn docs_body(req: &SearchDocsRequest) -> Result<Json> {
    const TOP: [&str; 16] =
        ["query", "aggs", "aggregations", "sort", "_source", "size", "from", "post_filter", "highlight", "fields", "docvalue_fields", "track_total_hits", "search_after", "collapse", "script_fields", "min_score"];
    let mut body = match req.dsl.as_deref().map(str::trim).filter(|d| !d.is_empty()) {
        Some(d) => {
            let v: Json = serde_json::from_str(d).map_err(|e| BackendError::invalid(format!("the query is not JSON: {e}")))?;
            let Json::Object(m) = v else { return Err(BackendError::invalid("the query must be a JSON object")) };
            // a bare query clause ({"match": ...}) goes under "query"
            if m.keys().any(|k| TOP.contains(&k.as_str())) { Json::Object(m) } else { serde_json::json!({ "query": Json::Object(m) }) }
        }
        None => match req.query.as_deref().map(str::trim).filter(|q| !q.is_empty()) {
            Some(q) => serde_json::json!({ "query": { "query_string": { "query": q } } }),
            None => serde_json::json!({ "query": { "match_all": {} } }),
        },
    };
    body["from"] = req.from.into();
    body["size"] = req.size.clamp(1, MAX_SIZE).into();
    if let Some(f) = req.sort.as_deref().filter(|f| !f.is_empty()) {
        let order = if req.desc { "desc" } else { "asc" };
        body["sort"] = serde_json::json!([{ f: { "order": order, "unmapped_type": "keyword" } }]);
    }
    Ok(body)
}

fn num(v: Option<&Json>) -> Option<u64> {
    match v? {
        Json::Number(n) => n.as_u64(),
        Json::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

/// `_cat/indices?format=json` rows, with aliases (`_cat/aliases`) and data streams (`_data_stream`).
pub fn indices_of(cat: &Json, aliases: Option<&Json>, streams: Option<&Json>) -> SearchIndices {
    let mut by_index: HashMap<String, Vec<String>> = HashMap::new();
    for a in aliases.map(|a| arr(Some(a))).unwrap_or_default() {
        if let (Some(al), Some(ix)) = (s(a, "alias"), s(a, "index")) {
            by_index.entry(ix.to_string()).or_default().push(al.to_string());
        }
    }
    let mut stream_of: HashMap<String, String> = HashMap::new();
    let mut data_streams = Vec::new();
    for d in streams.map(|d| arr(d.get("data_streams"))).unwrap_or_default() {
        let Some(name) = s(d, "name") else { continue };
        data_streams.push(name.to_string());
        for i in arr(d.get("indices")) {
            if let Some(ix) = s(i, "index_name") {
                stream_of.insert(ix.to_string(), name.to_string());
            }
        }
    }
    let mut indices: Vec<SearchIndex> = arr(Some(cat))
        .iter()
        .filter_map(|r| {
            let name = s(r, "index")?.to_string();
            let mut aliases = by_index.remove(&name).unwrap_or_default();
            aliases.sort();
            Some(SearchIndex {
                health: s(r, "health").map(str::to_string),
                status: s(r, "status").map(str::to_string),
                docs: num(r.get("docs.count")),
                bytes: num(r.get("store.size")),
                primaries: num(r.get("pri")).and_then(|n| u32::try_from(n).ok()),
                replicas: num(r.get("rep")).and_then(|n| u32::try_from(n).ok()),
                aliases,
                data_stream: stream_of.get(&name).cloned(),
                system: name.starts_with('.'),
                name,
            })
        })
        .collect();
    indices.sort_by(|a, b| a.name.cmp(&b.name));
    data_streams.sort();
    SearchIndices { indices, data_streams }
}

/// The fields of a mapping (`properties` walked, multi-fields as `name.sub`), by name.
pub fn mapping_fields(properties: &Json, prefix: &str, out: &mut Vec<SearchField>) {
    let Some(m) = properties.as_object() else { return };
    for (k, v) in m {
        let name = if prefix.is_empty() { k.clone() } else { format!("{prefix}.{k}") };
        let ty = s(v, "type").unwrap_or(if v.get("properties").is_some() { "object" } else { "unknown" });
        out.push(SearchField { name: name.clone(), type_name: ty.to_string() });
        if let Some(p) = v.get("properties") {
            mapping_fields(p, &name, out);
        }
        if let Some(Json::Object(subs)) = v.get("fields") {
            for (sub, sv) in subs {
                out.push(SearchField { name: format!("{name}.{sub}"), type_name: s(sv, "type").unwrap_or("unknown").to_string() });
            }
        }
    }
}

/// The mapping and settings of the first index in `_mapping` / `_settings` responses.
pub fn index_info_of(mapping: &Json, settings: &Json) -> SearchIndexInfo {
    let first_value = |v: &Json| v.as_object().and_then(|m| m.values().next()).cloned().unwrap_or(Json::Null);
    let m = first_value(mapping);
    let mappings = m.get("mappings").cloned().unwrap_or(Json::Null);
    // 6.x: mappings by type name
    let props = mappings.get("properties").cloned().or_else(|| mappings.as_object().and_then(|o| o.values().find_map(|t| t.get("properties").cloned()))).unwrap_or(Json::Null);
    let mut fields = Vec::new();
    mapping_fields(&props, "", &mut fields);
    let st = first_value(settings);
    let ix = st.pointer("/settings/index").cloned().unwrap_or(Json::Null);
    let created = num(ix.get("creation_date")).and_then(|ms| jiff::Timestamp::from_millisecond(i64::try_from(ms).ok()?).ok()).map(|t| t.to_string());
    SearchIndexInfo {
        fields,
        mapping: serde_json::to_string_pretty(&mappings).unwrap_or_default(),
        settings: serde_json::to_string_pretty(st.get("settings").unwrap_or(&Json::Null)).unwrap_or_default(),
        shards: num(ix.get("number_of_shards")).and_then(|n| u32::try_from(n).ok()),
        replicas: num(ix.get("number_of_replicas")).and_then(|n| u32::try_from(n).ok()),
        created,
    }
}

/// `GET /` and `GET /_cluster/health`.
pub fn cluster_of(root: Option<&Json>, health: Option<&Json>, serverless: bool) -> SearchCluster {
    let dist = root.and_then(|r| r.pointer("/version/distribution")).and_then(Json::as_str);
    let distribution = if serverless {
        "serverless"
    } else if dist == Some("opensearch") || root.and_then(|r| s(r, "tagline")).is_some_and(|t| t.contains("OpenSearch")) {
        "opensearch"
    } else {
        "elasticsearch"
    };
    let u = |k: &str| health.and_then(|h| h.get(k)).and_then(Json::as_u64).and_then(|n| u32::try_from(n).ok());
    SearchCluster {
        name: root.and_then(|r| s(r, "cluster_name")).or_else(|| health.and_then(|h| s(h, "cluster_name"))).map(|n| redact::clean_untrusted(n, 200)),
        version: root.and_then(|r| r.pointer("/version/number")).and_then(Json::as_str).map(|v| redact::clean_untrusted(v, 50)),
        distribution: distribution.into(),
        health: health.and_then(|h| s(h, "status")).map(str::to_string),
        nodes: u("number_of_nodes"),
        active_shards: u("active_shards"),
        unassigned_shards: u("unassigned_shards"),
    }
}

/// The message of an error response (`error.root_cause[0].reason`, `error.reason`, AWS `message`).
pub fn error_message(status: u16, body: &[u8]) -> String {
    let text = String::from_utf8_lossy(body);
    let msg = match serde_json::from_str::<Json>(&text) {
        Ok(v) => {
            let e = v.get("error");
            let reason = e
                .and_then(|e| e.pointer("/root_cause/0/reason").or_else(|| e.get("reason")))
                .and_then(Json::as_str)
                .or_else(|| e.and_then(Json::as_str))
                .or_else(|| s(&v, "message").or_else(|| s(&v, "Message")));
            let ty = e.and_then(|e| e.pointer("/root_cause/0/type").or_else(|| e.get("type"))).and_then(Json::as_str);
            match (ty, reason) {
                (Some(t), Some(r)) => format!("{t}: {r}"),
                (None, Some(r)) => r.to_string(),
                _ => text.to_string(),
            }
        }
        Err(_) => text.to_string(),
    };
    let msg = msg.trim();
    let msg = if msg.is_empty() { format!("HTTP {status}") } else { format!("HTTP {status}: {msg}") };
    redact::clean_untrusted(&msg, 2000)
}

fn status_err(status: u16, body: &[u8]) -> BackendError {
    let reason = match status {
        401 => "SearchAuth",
        403 => "SearchForbidden",
        404 => "NotFound",
        _ => "Search",
    };
    BackendError::new(0, reason, error_message(status, body))
}

// ───────────────────────── detection (pure parts) ─────────────────────────

/// Secrets and routing of a candidate (Rust only).
#[derive(Clone, Default)]
struct Secret {
    user: Option<String>,
    password: Option<String>,
    api_key: Option<String>,
    /// (pod, port) to port-forward to: a server pod or the app's own pod
    forward: Option<(String, u16)>,
}

/// The users a search server's env configures (official, Bitnami images): (user, password row).
fn server_credentials(flavor: SearchFlavor, env: &[RawEnv]) -> Option<(String, &RawEnv)> {
    match flavor {
        SearchFlavor::OpenSearch => first(env, &["OPENSEARCH_INITIAL_ADMIN_PASSWORD", "OPENSEARCH_PASSWORD"]).map(|p| {
            let user = first(env, &["OPENSEARCH_USERNAME"]).and_then(|u| u.value.clone()).unwrap_or_else(|| "admin".into());
            (user, p)
        }),
        SearchFlavor::Elasticsearch => first(env, &["ELASTIC_PASSWORD", "ELASTICSEARCH_PASSWORD"]).map(|p| ("elastic".to_string(), p)),
    }
}

/// The scheme a search server's env says it serves: (scheme, guessed).
fn server_scheme(flavor: SearchFlavor, env: &[RawEnv]) -> (&'static str, bool) {
    let off = env_is(env, &["DISABLE_SECURITY_PLUGIN", "plugins.security.disabled"], "true")
        || env_is(env, &["xpack.security.enabled"], "false")
        || env_is(env, &["plugins.security.ssl.http.enabled", "xpack.security.http.ssl.enabled"], "false");
    if off {
        return ("http", false);
    }
    if env_is(env, &["plugins.security.ssl.http.enabled", "xpack.security.http.ssl.enabled"], "true") {
        return ("https", false);
    }
    match flavor {
        // the security plugin's demo configuration serves https
        SearchFlavor::OpenSearch => ("https", true),
        SearchFlavor::Elasticsearch => (if first(env, &["ELASTIC_PASSWORD"]).is_some() { "https" } else { "http" }, true),
    }
}

fn route_of(provider: &Provider) -> SearchRoute {
    match provider {
        Provider::Loopback => SearchRoute::Pod,
        Provider::InCluster => SearchRoute::Cluster,
        _ => SearchRoute::Remote,
    }
}

fn auth_shown(ep_user: Option<&str>, from: Option<String>, api_key_from: Option<String>, provider: &Provider, service: Option<&str>, profile: Option<&str>) -> SearchAuth {
    let none = SearchAuth { kind: SearchAuthKind::None, user: None, from: None, profile: None, service: None, region: None };
    if api_key_from.is_some() {
        return SearchAuth { kind: SearchAuthKind::ApiKey, from: api_key_from, ..none };
    }
    if from.is_some() {
        return SearchAuth { kind: SearchAuthKind::Basic, user: ep_user.map(str::to_string), from, ..none };
    }
    if let Some(svc) = service {
        return SearchAuth { kind: SearchAuthKind::Sigv4, profile: profile.map(str::to_string), service: Some(svc.into()), region: provider.region().map(str::to_string), ..none };
    }
    none
}

/// A candidate from an app's env endpoint.
fn candidate_of(id: usize, container: &str, ep: &SearchEndpoint, profile: Option<&str>, read_only: bool) -> SearchCandidate {
    let route = route_of(&ep.provider);
    let in_vpc = endpoints::opensearch_in_vpc(&ep.host);
    let suggested_mode = (route == SearchRoute::Remote).then(|| if read_only || in_vpc == Some(false) { SearchMode::Direct } else { SearchMode::Relay });
    let mut c = SearchCandidate {
        id: id.to_string(),
        flavor: ep.flavor,
        url: ep.url(),
        host: ep.host.clone(),
        port: ep.port,
        scheme: ep.scheme.clone(),
        scheme_guessed: ep.scheme_guessed,
        provider: ep.provider.clone(),
        route,
        in_vpc,
        container: container.to_string(),
        auth: auth_shown(ep.user.as_deref(), ep.password.as_ref().and(ep.password_from.clone()), ep.api_key.as_ref().and(ep.api_key_from.clone()), &ep.provider, ep.sigv4_service(), profile),
        keys: ep.keys.clone(),
        suggested_mode,
    };
    upgrade_aws(&mut c);
    c
}

// ───────────────────────── detect ─────────────────────────

struct Found {
    target: SearchTarget,
    secrets: Vec<Secret>,
}

/// The pod to read: the object itself, else a running pod behind it; a workload with no running
/// pod is read from its template (`None` pod).
async fn pick(state: &AppState, obj: &ObjRef) -> Result<(Arc<Session>, Json, Option<String>)> {
    let sess = state.session(&obj.context).await?;
    let pods_gvr = Gvr::new("", "v1", "pods");
    if obj.gvr.group.is_empty() && obj.gvr.resource == "pods" {
        let pod = sess.get(&api_path(&pods_gvr, obj.ns(), Some(&obj.name))).await?;
        return Ok((sess, pod, Some(obj.name.clone())));
    }
    let running: Vec<String> = objects::pods_for(state, obj).await?.into_iter().filter(|p| p.phase == "Running").map(|p| p.name).collect();
    for name in running.iter().take(6) {
        if let Ok(pod) = sess.get(&api_path(&pods_gvr, obj.ns(), Some(name))).await {
            return Ok((sess, pod, Some(name.clone())));
        }
    }
    let o = sess.get(&api_path(&obj.gvr, obj.ns(), Some(&obj.name))).await?;
    if pod_spec(&o).is_none() {
        return Err(BackendError::new(404, "NotFound", format!("no running pod behind {} {}", obj.gvr.resource, obj.name)));
    }
    Ok((sess, o, None))
}

async fn read_secret(sess: &Session, ns: &str, name: &str) -> std::result::Result<std::collections::BTreeMap<String, String>, String> {
    sess.get(&api_path(&Gvr::new("", "v1", "secrets"), Some(ns), Some(name))).await.map(|o| env::object_data(&o, true)).map_err(|e| e.reason)
}

/// The admin user Secret of an operator-run cluster (ECK `<name>-es-elastic-user`, OpenSearch operator `<name>-admin-password`).
async fn operator_secret(sess: &Session, ns: &str, labels: &Json, notes: &mut Vec<String>) -> Option<(String, String, String)> {
    let l = |k: &str| labels.get(k).and_then(Json::as_str).map(str::to_string);
    if let Some(c) = l("elasticsearch.k8s.elastic.co/cluster-name") {
        let name = format!("{c}-es-elastic-user");
        match read_secret(sess, ns, &name).await {
            Ok(d) => return d.get("elastic").map(|p| ("elastic".into(), p.clone(), format!("secret/{name}:elastic"))),
            Err(r) => notes.push(format!("secret {name} is not readable ({r})")),
        }
    }
    if let Some(c) = l("opster.io/opensearch-cluster") {
        let name = format!("{c}-admin-password");
        match read_secret(sess, ns, &name).await {
            Ok(d) => return d.get("password").map(|p| (d.get("username").cloned().unwrap_or_else(|| "admin".into()), p.clone(), format!("secret/{name}:password"))),
            Err(r) => notes.push(format!("secret {name} is not readable ({r})")),
        }
    }
    None
}

/// The AWS profile of a context's kubeconfig user, when it signs in with the AWS CLI.
async fn context_profile(context: &str) -> Option<String> {
    let (kubeconfig, _) = crate::session::load_kubeconfig().await.ok()?;
    crate::awslogin::context_profile(&kubeconfig, context)
}

async fn detect_full(state: &AppState, obj: &ObjRef) -> Result<Found> {
    let (sess, o, pod) = pick(state, obj).await?;
    let ns = o.pointer("/metadata/namespace").and_then(Json::as_str).or(obj.ns()).unwrap_or_default().to_string();
    let spec = pod_spec(&o).ok_or_else(|| BackendError::invalid("the object has no pod spec"))?;
    let read_ref = match &pod {
        Some(p) => ObjRef { context: obj.context.clone(), gvr: Gvr::new("", "v1", "pods"), namespace: Some(ns.clone()), name: p.clone() },
        None => obj.clone(),
    };
    let shown_pod = pod.clone().unwrap_or_else(|| format!("{} {} (template)", obj.gvr.resource, obj.name));
    let mut notes = Vec::new();

    // a search server in the pod
    if let Some((container, _image, flavor, port)) = endpoints::detect_search_container(spec) {
        let loaded = env::load(state, &obj.context, &read_ref, Some(&container)).await?;
        notes.extend(loaded.warnings.iter().map(|w| redact::clean_untrusted(w, 300)));
        let raw = loaded.rows;
        let (scheme, guessed) = server_scheme(flavor, &raw);
        let labels = o.pointer("/metadata/labels").cloned().unwrap_or(Json::Null);
        let eck = labels.get("elasticsearch.k8s.elastic.co/cluster-name").is_some();
        let (scheme, guessed) = if eck && guessed { ("https", true) } else { (scheme, guessed) };
        let mut secret = Secret { forward: pod.clone().map(|p| (p, port)), ..Default::default() };
        let mut auth = SearchAuth { kind: SearchAuthKind::None, user: None, from: None, profile: None, service: None, region: None };
        if let Some((user, pw, from)) = operator_secret(&sess, &ns, &labels, &mut notes).await {
            auth = SearchAuth { kind: SearchAuthKind::Basic, user: Some(user.clone()), from: Some(from), ..auth };
            (secret.user, secret.password) = (Some(user), Some(pw));
        } else if let Some((user, row)) = server_credentials(flavor, &raw) {
            auth = SearchAuth { kind: SearchAuthKind::Basic, user: Some(user.clone()), from: Some(origin(row)), ..auth };
            (secret.user, secret.password) = (Some(user), row.value.clone());
        }
        if pod.is_none() {
            notes.push(format!("no running pod behind {} {}: start one to connect", obj.gvr.resource, obj.name));
        }
        let c = SearchCandidate {
            id: "0".into(),
            flavor,
            url: format!("{scheme}://{shown_pod}:{port}"),
            host: pod.clone().unwrap_or_default(),
            port,
            scheme: scheme.into(),
            scheme_guessed: guessed,
            provider: Provider::InCluster,
            route: SearchRoute::Pod,
            in_vpc: None,
            container,
            auth,
            keys: vec![],
            suggested_mode: None,
        };
        return Ok(Found { target: SearchTarget { found: SearchFound::Server, namespace: ns, pod: shown_pod, candidates: vec![c], notes }, secrets: vec![secret] });
    }

    // an app: endpoints in any container's env
    let read_only = crate::ctxflags::effective(state, &obj.context).map(|f| f.read_only).unwrap_or(true);
    let mut profile: Option<Option<String>> = None;
    let mut candidates: Vec<SearchCandidate> = Vec::new();
    let mut secrets = Vec::new();
    for c in arr(spec.get("containers")) {
        let Some(name) = s(c, "name") else { continue };
        let loaded = match env::load(state, &obj.context, &read_ref, Some(name)).await {
            Ok(l) => l,
            Err(e) => {
                notes.push(format!("env of container {name} is not readable ({})", e.reason));
                continue;
            }
        };
        notes.extend(loaded.warnings.iter().map(|w| redact::clean_untrusted(w, 300)));
        for ep in endpoints::search_endpoints(&loaded.rows) {
            if candidates.iter().any(|x| x.url == ep.url()) {
                continue;
            }
            if ep.provider.is_aws() && profile.is_none() {
                profile = Some(context_profile(&obj.context).await);
            }
            let cand = candidate_of(candidates.len(), name, &ep, profile.clone().flatten().as_deref(), read_only);
            let forward = (ep.provider == Provider::Loopback).then(|| pod.clone().map(|p| (p, ep.port))).flatten();
            secrets.push(Secret { user: ep.user.clone(), password: ep.password.clone(), api_key: ep.api_key.clone(), forward });
            candidates.push(cand);
        }
    }
    if candidates.is_empty() {
        return Err(BackendError::new(
            404,
            "NoSearch",
            format!(
                "no OpenSearch or Elasticsearch found in {shown_pod}: no container runs one (image, port 9200) and no env names one (OPENSEARCH_URL, ELASTICSEARCH_HOSTS, ES_HOST, a *.es.amazonaws.com URL, ...)"
            ),
        ));
    }
    Ok(Found { target: SearchTarget { found: SearchFound::App, namespace: ns, pod: shown_pod, candidates, notes }, secrets })
}

pub async fn detect(state: &AppState, obj: &ObjRef) -> Result<SearchTarget> {
    Ok(detect_full(state, obj).await?.target)
}

// ───────────────────────── AWS credentials ─────────────────────────

struct CachedCreds {
    creds: AwsCreds,
    fetched: Instant,
    expires: Option<jiff::Timestamp>,
}

#[derive(Default)]
struct AwsCache(Mutex<HashMap<String, CachedCreds>>);

/// `aws configure export-credentials --format process` output.
pub fn parse_process_creds(out: &str) -> Option<(AwsCreds, Option<jiff::Timestamp>)> {
    let v: Json = serde_json::from_str(out.trim()).ok()?;
    let creds = AwsCreds { access_key: s(&v, "AccessKeyId")?.to_string(), secret_key: s(&v, "SecretAccessKey")?.to_string(), token: s(&v, "SessionToken").map(str::to_string) };
    Some((creds, s(&v, "Expiration").and_then(|e| e.parse().ok())))
}

async fn aws_creds(state: &AppState, profile: Option<&str>) -> Result<AwsCreds> {
    let key = profile.unwrap_or("").to_string();
    {
        let cache = state.ext::<AwsCache>();
        let map = lock(&cache.0);
        if let Some(c) = map.get(&key) {
            let fresh = match c.expires {
                Some(e) => jiff::Timestamp::now() + jiff::SignedDuration::from_secs(120) < e,
                None => c.fetched.elapsed() < CREDS_TTL,
            };
            if fresh {
                return Ok(c.creds.clone());
            }
        }
    }
    let mut args = vec!["configure".to_string(), "export-credentials".into(), "--format".into(), "process".into()];
    if let Some(p) = profile {
        args.extend(["--profile".into(), p.to_string()]);
    }
    let mut cmd = tokio::process::Command::new("aws");
    cmd.args(&args).env("PATH", crate::awslogin::tool_path()).stdin(std::process::Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let shown = format!("aws {}", args.join(" "));
    let out = timeout(Duration::from_secs(30), cmd.output())
        .await
        .map_err(|_| BackendError::new(0, "AwsCredentials", format!("`{shown}` timed out")))?
        .map_err(|e| BackendError::new(0, "AwsCredentials", format!("could not run `{shown}`: {e} (is the AWS CLI v2 installed?)")))?;
    if !out.status.success() {
        let err = redact::clean_untrusted(String::from_utf8_lossy(&out.stderr).trim(), 600);
        let hint = if err.contains("SSO") || err.contains("expired") || err.contains("Token") { " Sign in again (aws sso login) and retry." } else { "" };
        return Err(BackendError::new(0, "AwsCredentials", format!("`{shown}` failed: {err}.{hint}")));
    }
    let (creds, expires) = parse_process_creds(&String::from_utf8_lossy(&out.stdout)).ok_or_else(|| BackendError::new(0, "AwsCredentials", format!("`{shown}` printed no credentials")))?;
    lock(&state.ext::<AwsCache>().0).insert(key, CachedCreds { creds: creds.clone(), fetched: Instant::now(), expires });
    Ok(creds)
}

// ───────────────────────── HTTP over a stream ─────────────────────────

/// Accepts any certificate: only over a port-forward to a pod (see the module docs).
#[derive(Debug)]
struct AnyCert(Arc<rustls::crypto::CryptoProvider>);

impl rustls::client::danger::ServerCertVerifier for AnyCert {
    fn verify_server_cert(
        &self,
        _end_entity: &rustls::pki_types::CertificateDer<'_>,
        _intermediates: &[rustls::pki_types::CertificateDer<'_>],
        _server_name: &rustls::pki_types::ServerName<'_>,
        _ocsp_response: &[u8],
        _now: rustls::pki_types::UnixTime,
    ) -> std::result::Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> std::result::Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }
    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> std::result::Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }
    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

/// TLS to `name`: verified with the platform's trust store, or (pod routes) not at all.
struct Tls {
    connector: tokio_rustls::TlsConnector,
    name: rustls::pki_types::ServerName<'static>,
}

fn tls(host: &str, verify: bool) -> Result<Tls> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let builder = rustls::ClientConfig::builder_with_provider(provider.clone()).with_safe_default_protocol_versions().map_err(|e| BackendError::internal(e.to_string()))?.dangerous();
    let mut cfg = if verify {
        let v = rustls_platform_verifier::Verifier::new(provider).map_err(|e| BackendError::internal(format!("the system's certificates: {e}")))?;
        builder.with_custom_certificate_verifier(Arc::new(v)).with_no_client_auth()
    } else {
        builder.with_custom_certificate_verifier(Arc::new(AnyCert(provider))).with_no_client_auth()
    };
    cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
    // a pod name is not a DNS name the certificate has; any valid name does without verification
    let sni = if endpoints::valid_host(host) && !host.is_empty() { host.to_string() } else { "localhost".into() };
    let name = rustls::pki_types::ServerName::try_from(sni).map_err(|e| BackendError::invalid(format!("TLS server name: {e}")))?;
    Ok(Tls { connector: tokio_rustls::TlsConnector::from(Arc::new(cfg)), name })
}

/// How a session gets a byte stream to the server.
enum Way {
    /// a relay pod or a direct connection
    Tunnel(Tunnel),
    /// port-forwards to a pod
    Pod { sess: Arc<Session>, ns: String, pod: String, port: u16, cancel: CancellationToken },
}

impl Way {
    async fn stream(&self) -> Result<BoxIo> {
        match self {
            Way::Tunnel(t) => t.stream().await,
            Way::Pod { sess, ns, pod, port, cancel } => relay::forward(sess, ns, pod, *port, cancel).await,
        }
    }
    fn close(&self) {
        match self {
            Way::Tunnel(t) => t.close(),
            Way::Pod { cancel, .. } => cancel.cancel(),
        }
    }
    fn shown(&self) -> String {
        match self {
            Way::Tunnel(t) => match t.relay() {
                Some((ns, pod)) => format!("relay pod {pod} in {ns}"),
                None => "direct from this machine".into(),
            },
            Way::Pod { ns, pod, port, .. } => format!("port-forward to pod {ns}/{pod}:{port}"),
        }
    }
}

enum Auth {
    None,
    Basic(String),
    ApiKey(String),
    Sigv4 { profile: Option<String>, service: String, region: String },
}

type Sender = http1::SendRequest<Full<Bytes>>;

/// One HTTP response, body capped at [`MAX_BODY`].
struct Reply {
    status: u16,
    content_type: Option<String>,
    body: Vec<u8>,
    truncated: bool,
}

struct Client {
    way: Way,
    tls: Option<Tls>,
    /// `Host` header (and SigV4's host)
    host_header: String,
    base_path: String,
    auth: Auth,
    sender: tokio::sync::Mutex<Option<Sender>>,
}

fn http_err(e: hyper::Error) -> BackendError {
    BackendError::new(0, "Network", redact::clean_untrusted(&format!("HTTP: {e}"), 500))
}

impl Client {
    async fn connect(&self) -> Result<Sender> {
        let io = self.way.stream().await?;
        let (sender, conn) = match &self.tls {
            Some(t) => {
                let tls = timeout(CONNECT_TIMEOUT, t.connector.connect(t.name.clone(), io))
                    .await
                    .map_err(|_| BackendError::new(0, "Tls", "the TLS handshake timed out"))?
                    .map_err(|e| BackendError::new(0, "Tls", redact::clean_untrusted(&format!("TLS: {e}"), 500)))?;
                let (sender, conn) = http1::handshake::<_, Full<Bytes>>(TokioIo::new(tls)).await.map_err(http_err)?;
                (sender, tokio::spawn(async move { let _ = conn.await; }))
            }
            None => {
                let (sender, conn) = http1::handshake::<_, Full<Bytes>>(TokioIo::new(io)).await.map_err(http_err)?;
                (sender, tokio::spawn(async move { let _ = conn.await; }))
            }
        };
        drop(conn);
        Ok(sender)
    }

    async fn headers(&self, state: &AppState, method: &str, path: &ApiPath, wire_path: &str, body: &[u8]) -> Result<Vec<(String, String)>> {
        let mut h = vec![("host".to_string(), self.host_header.clone()), ("user-agent".into(), "kns".into())];
        if !body.is_empty() {
            h.push(("content-type".into(), content_type(path).into()));
        }
        match &self.auth {
            Auth::None => {}
            Auth::Basic(v) => h.push(("authorization".into(), v.clone())),
            Auth::ApiKey(k) => h.push(("authorization".into(), format!("ApiKey {k}"))),
            Auth::Sigv4 { profile, service, region } => {
                let creds = aws_creds(state, profile.as_deref()).await?;
                let amz_date = jiff::Timestamp::now().strftime("%Y%m%dT%H%M%SZ").to_string();
                let payload = hex(&Sha256::digest(body));
                let mut signed = vec![("host".to_string(), self.host_header.clone()), ("x-amz-date".into(), amz_date.clone()), ("x-amz-content-sha256".into(), payload.clone())];
                if let Some(t) = &creds.token {
                    signed.push(("x-amz-security-token".into(), t.clone()));
                }
                // the canonical URI is the wire path encoded once more (all services but S3)
                let canonical_path = uri_encode(wire_path, true);
                let auth = sigv4_authorization(&creds, region, service, method, &canonical_path, &path.wire_query(), &signed, &payload, &amz_date);
                h.extend(signed.into_iter().filter(|(k, _)| k != "host"));
                h.push(("authorization".into(), auth));
            }
        }
        Ok(h)
    }

    /// Sends one request on the session's connection (reopened when the server closed it).
    async fn send(&self, state: &AppState, method: &str, path: &ApiPath, body: Option<&str>) -> Result<Reply> {
        let method_h = hyper::Method::from_bytes(method.to_ascii_uppercase().as_bytes()).map_err(|_| BackendError::invalid("not an HTTP method"))?;
        let wire_path = path.wire_path(&self.base_path);
        let q = path.wire_query();
        let uri = if q.is_empty() { wire_path.clone() } else { format!("{wire_path}?{q}") };
        let body = Bytes::from(body.unwrap_or("").to_string());
        let headers = self.headers(state, method_h.as_str(), path, &wire_path, &body).await?;
        let build = || {
            let mut b = hyper::Request::builder().method(method_h.clone()).uri(uri.as_str());
            for (k, v) in &headers {
                b = b.header(k.as_str(), v.as_str());
            }
            b.body(Full::new(body.clone())).map_err(|e| BackendError::invalid(format!("request: {e}")))
        };
        let run = async {
            let mut guard = self.sender.lock().await;
            let mut req = build()?;
            for attempt in 0..2 {
                if guard.as_ref().is_none_or(|s| s.is_closed()) {
                    *guard = Some(self.connect().await?);
                }
                let Some(sender) = guard.as_mut() else { continue };
                if sender.ready().await.is_err() {
                    *guard = None;
                    continue;
                }
                match sender.try_send_request(req).await {
                    Ok(resp) => {
                        let (parts, mut body) = resp.into_parts();
                        let mut buf = Vec::new();
                        let mut truncated = false;
                        while let Some(frame) = body.frame().await {
                            let frame = frame.map_err(http_err)?;
                            if let Ok(d) = frame.into_data() {
                                if buf.len() + d.len() > MAX_BODY {
                                    buf.extend_from_slice(&d[..MAX_BODY - buf.len()]);
                                    truncated = true;
                                    break;
                                }
                                buf.extend_from_slice(&d);
                            }
                        }
                        if truncated {
                            // the rest of the body is still on the wire
                            *guard = None;
                        }
                        let content_type = parts.headers.get(hyper::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(str::to_string);
                        return Ok(Reply { status: parts.status.as_u16(), content_type, body: buf, truncated });
                    }
                    Err(mut e) => {
                        *guard = None;
                        match e.take_message() {
                            // not sent: the connection was closed; once more on a new one
                            Some(r) if attempt == 0 => req = r,
                            _ => return Err(http_err(e.into_error())),
                        }
                    }
                }
            }
            Err(BackendError::new(0, "Network", "the server closed the connection"))
        };
        timeout(REQUEST_TIMEOUT, run).await.map_err(|_| BackendError::new(0, "Network", format!("{method} {} timed out after {} s", cut(&uri, 200), REQUEST_TIMEOUT.as_secs())))?
    }

    /// A request whose answer must be JSON with a 2xx status.
    async fn json(&self, state: &AppState, method: &str, path: &str, body: Option<&str>) -> Result<Json> {
        let p = ApiPath::parse(path)?;
        let r = self.send(state, method, &p, body).await?;
        if !(200..300).contains(&r.status) {
            return Err(status_err(r.status, &r.body));
        }
        if r.truncated {
            return Err(BackendError::new(0, "TooLarge", format!("the response is larger than {} MiB", MAX_BODY / 1024 / 1024)));
        }
        serde_json::from_slice(&r.body).map_err(|e| BackendError::new(0, "Search", format!("the server's answer is not JSON: {e}")))
    }
}

// ───────────────────────── sessions ─────────────────────────

struct SearchConn {
    context: String,
    client: Client,
    confirm_name: String,
    used: Mutex<Instant>,
}

impl SearchConn {
    fn touch(&self) {
        *lock(&self.used) = Instant::now();
    }
}

#[derive(Default)]
struct SearchSessions(Mutex<HashMap<String, Arc<SearchConn>>>);

fn session_of(state: &AppState, id: &str) -> Result<Arc<SearchConn>> {
    let s = state.ext::<SearchSessions>();
    let c = lock(&s.0).get(id).cloned().ok_or_else(|| BackendError::new(404, "SearchClosed", "the search connection is closed; open it again"))?;
    c.touch();
    Ok(c)
}

/// Closes sessions that were left open (a reloaded window).
fn sweep(state: &AppState) {
    let s = state.ext::<SearchSessions>();
    let mut map = lock(&s.0);
    let stale: Vec<String> = map.iter().filter(|(_, c)| lock(&c.used).elapsed() > IDLE_CLOSE).map(|(k, _)| k.clone()).collect();
    for k in stale {
        if let Some(c) = map.remove(&k) {
            c.client.way.close();
        }
    }
}

/// A running, ready pod behind a cluster DNS name and the port to forward to.
async fn service_pod(sess: &Session, home_ns: &str, host: &str, port: u16) -> Result<(String, String, u16)> {
    let cn = endpoints::cluster_name(host).ok_or_else(|| BackendError::invalid(format!("{host} is not a Service name")))?;
    let ns = cn.namespace.clone().unwrap_or_else(|| home_ns.to_string());
    let svc = sess.get(&api_path(&Gvr::new("", "v1", "services"), Some(&ns), Some(&cn.service))).await.map_err(|e| {
        BackendError::new(e.code, e.reason, format!("Service {ns}/{}: {} (connect through a relay pod instead)", cn.service, e.message))
    })?;
    if let Some(ext) = svc.pointer("/spec/externalName").and_then(Json::as_str) {
        return Err(BackendError::new(0, "ExternalName", format!("Service {ns}/{} points at {ext}: connect through a relay pod or directly", cn.service)));
    }
    let sp = arr(svc.pointer("/spec/ports")).iter().find(|p| p.get("port").and_then(Json::as_u64) == Some(u64::from(port))).cloned();
    let target = sp.as_ref().and_then(|p| p.get("targetPort")).cloned();
    let pick_port = |pod: &Json| -> u16 {
        match &target {
            Some(Json::Number(n)) => n.as_u64().and_then(|n| u16::try_from(n).ok()).unwrap_or(port),
            Some(Json::String(name)) => arr(pod.pointer("/spec/containers"))
                .iter()
                .flat_map(|c| arr(c.get("ports")))
                .find(|p| s(p, "name") == Some(name.as_str()))
                .and_then(|p| p.get("containerPort").and_then(Json::as_u64))
                .and_then(|n| u16::try_from(n).ok())
                .unwrap_or(port),
            _ => port,
        }
    };
    let pods_gvr = Gvr::new("", "v1", "pods");
    if let Some(p) = &cn.pod {
        let pod = sess.get(&api_path(&pods_gvr, Some(&ns), Some(p))).await?;
        return Ok((ns, p.clone(), pick_port(&pod)));
    }
    let selector: Vec<String> = svc.pointer("/spec/selector").and_then(Json::as_object).map(|m| m.iter().filter_map(|(k, v)| v.as_str().map(|v| format!("{k}={v}"))).collect()).unwrap_or_default();
    if selector.is_empty() {
        return Err(BackendError::new(0, "NoSelector", format!("Service {ns}/{} has no selector: connect through a relay pod instead", cn.service)));
    }
    let list = sess.get(&with_query(&api_path(&pods_gvr, Some(&ns), None), &[("labelSelector", &selector.join(","))])).await?;
    let ready = |p: &&Json| {
        p.pointer("/status/phase").and_then(Json::as_str) == Some("Running")
            && arr(p.pointer("/status/conditions")).iter().any(|c| s(c, "type") == Some("Ready") && s(c, "status") == Some("True"))
    };
    let items = arr(list.get("items"));
    let pod = items.iter().find(ready).or_else(|| items.iter().find(|p| p.pointer("/status/phase").and_then(Json::as_str) == Some("Running")));
    let pod = pod.ok_or_else(|| BackendError::new(404, "NotFound", format!("no running pod behind Service {ns}/{}", cn.service)))?;
    let name = pod.pointer("/metadata/name").and_then(Json::as_str).unwrap_or_default().to_string();
    Ok((ns, name, pick_port(pod)))
}

/// An AWS endpoint the env names with http is reached over https (port 80 becomes 443): a domain
/// always serves https, and SigV4 headers (a session token) or a password do not go out in clear.
fn upgrade_aws(c: &mut SearchCandidate) {
    if c.provider.is_aws() && c.scheme != "https" {
        c.scheme = "https".into();
        c.scheme_guessed = false;
        if c.port == 80 {
            c.port = 443;
        }
        let path = endpoints::parse_url(&c.url).map(|u| u.path).unwrap_or_default();
        c.url = format!("https://{}:{}{path}", endpoints::bracket(&c.host), c.port);
    }
}

fn host_header(host: &str, port: u16, scheme: &str) -> String {
    let default = (scheme == "https" && port == 443) || (scheme == "http" && port == 80);
    if default { endpoints::bracket(host) } else { format!("{}:{port}", endpoints::bracket(host)) }
}

pub async fn connect(state: &AppState, req: SearchConnectRequest) -> Result<SearchSession> {
    sweep(state);
    let found = detect_full(state, &req.obj_ref).await?;
    let i = found.target.candidates.iter().position(|c| c.id == req.candidate).ok_or_else(|| BackendError::new(404, "NotFound", "that endpoint is no longer in the env; detect again"))?;
    let cand = found.target.candidates[i].clone();
    let secret = found.secrets[i].clone();
    let context = req.obj_ref.context.clone();
    let ns = found.target.namespace.clone();

    // auth: typed, else from the env, else SigV4 for AWS
    let mut shown = cand.auth.clone();
    let auth = if let Some(u) = req.user.as_deref().filter(|u| !u.trim().is_empty()) {
        shown = SearchAuth { kind: SearchAuthKind::Basic, user: Some(u.trim().to_string()), from: Some("typed".into()), profile: None, service: None, region: None };
        Auth::Basic(basic(u.trim(), req.password.as_deref().unwrap_or("")))
    } else if let Some(k) = &secret.api_key {
        Auth::ApiKey(k.clone())
    } else if let Some(p) = &secret.password {
        let user = secret.user.clone().unwrap_or_else(|| if cand.flavor == SearchFlavor::Elasticsearch { "elastic".into() } else { "admin".into() });
        shown.user = Some(user.clone());
        Auth::Basic(basic(&user, p))
    } else if let (SearchAuthKind::Sigv4, Some(svc), Some(region)) = (cand.auth.kind, cand.auth.service.clone(), cand.auth.region.clone()) {
        Auth::Sigv4 { profile: cand.auth.profile.clone(), service: svc, region }
    } else {
        Auth::None
    };

    // the way there
    let mode = match req.mode {
        SearchMode::Auto => match cand.route {
            SearchRoute::Remote => cand.suggested_mode.unwrap_or(SearchMode::Direct),
            _ => SearchMode::Auto,
        },
        m => m,
    };
    let cancel = CancellationToken::new();
    // certificates are checked for hosts outside the cluster, whatever the bytes travel through
    let verify = cand.route == SearchRoute::Remote;
    let way = match mode {
        SearchMode::Relay => Way::Tunnel(Tunnel::open(state, &context, relay::Mode::Relay { namespace: ns.clone() }, &cand.host, cand.port, &cancel).await?),
        SearchMode::Direct => Way::Tunnel(Tunnel::open(state, &context, relay::Mode::Direct, &cand.host, cand.port, &cancel).await?),
        SearchMode::Auto => {
            let sess = state.session(&context).await?;
            let (fns, pod, port) = match (cand.route, &secret.forward) {
                (SearchRoute::Pod, Some((pod, port))) => (ns.clone(), pod.clone(), *port),
                (SearchRoute::Pod, None) => return Err(BackendError::new(404, "NotFound", "no running pod to port-forward to")),
                _ => service_pod(&sess, &ns, &cand.host, cand.port).await?,
            };
            Way::Pod { sess, ns: fns, pod, port, cancel: cancel.clone() }
        }
    };
    let serverless = matches!(cand.provider, Provider::AwsOpenSearchServerless { .. });
    let base_path = endpoints::parse_url(&cand.url).map(|u| u.path.trim_end_matches('/').to_string()).filter(|p| p.starts_with('/')).unwrap_or_default();
    // http and https in turn when the env did not say (pod and Service routes)
    let schemes: Vec<&str> = match (cand.scheme_guessed && !verify, cand.scheme.as_str()) {
        (true, "https") => vec!["https", "http"],
        (true, _) => vec!["http", "https"],
        (false, s) => vec![if s == "https" { "https" } else { "http" }],
    };
    let mut auth = Some(auth);
    let mut last: Option<BackendError> = None;
    let mut way = Some(way);
    for (n, scheme) in schemes.iter().enumerate() {
        let client = Client {
            way: way.take().ok_or_else(|| BackendError::internal("no way"))?,
            tls: if *scheme == "https" { Some(tls(&cand.host, verify)?) } else { None },
            host_header: host_header(&cand.host, cand.port, scheme),
            base_path: base_path.clone(),
            auth: auth.take().unwrap_or(Auth::None),
            sender: tokio::sync::Mutex::new(None),
        };
        let probe = if serverless { "/_cat/indices?format=json&h=index" } else { "/" };
        match client.json(state, "GET", probe, None).await {
            Ok(root) => {
                let health = if serverless { None } else { client.json(state, "GET", "/_cluster/health", None).await.ok() };
                let cluster = cluster_of((!serverless).then_some(&root), health.as_ref(), serverless);
                let confirm_name = cluster.name.clone().map(|n| n.rsplit(':').next().unwrap_or(&n).to_string()).unwrap_or_else(|| cand.host.clone());
                let url = if cand.route == SearchRoute::Pod && cand.provider != Provider::Loopback { format!("{scheme}://{}:{}", found.target.pod, cand.port) } else { format!("{scheme}://{}:{}{base_path}", endpoints::bracket(&cand.host), cand.port) };
                let id = state.next_id("os-");
                let via = client.way.shown();
                let conn = Arc::new(SearchConn { context: context.clone(), client, confirm_name: confirm_name.clone(), used: Mutex::new(Instant::now()) });
                lock(&state.ext::<SearchSessions>().0).insert(id.clone(), conn);
                return Ok(SearchSession { id, url, via, auth: shown, cluster, confirm_name });
            }
            Err(e) => {
                let transport = matches!(e.reason.as_str(), "Tls" | "Network");
                // keep the way and the auth for the other scheme
                if transport && n + 1 < schemes.len() {
                    way = Some(client.way);
                    auth = Some(client.auth);
                    last = Some(e);
                    continue;
                }
                let mut e = e;
                if transport
                    && let Way::Tunnel(t) = &client.way
                    && let Some(log) = t.relay_log().await
                {
                    e.message.push_str(&format!(" (relay log: {log})"));
                }
                client.way.close();
                return Err(e);
            }
        }
    }
    cancel.cancel();
    Err(last.unwrap_or_else(|| BackendError::new(0, "Network", "could not reach the server")))
}

fn basic(user: &str, password: &str) -> String {
    use base64::Engine;
    format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(format!("{user}:{password}")))
}

pub async fn close(state: &AppState, id: &str) -> Result<()> {
    if let Some(c) = lock(&state.ext::<SearchSessions>().0).remove(id) {
        c.client.way.close();
    }
    Ok(())
}

// ───────────────────────── browse ─────────────────────────

fn index_segment(index: &str) -> Result<String> {
    let i = index.trim();
    if i.is_empty() || i.len() > 512 || i.chars().any(|c| c.is_whitespace() || c.is_control() || matches!(c, '/' | '\\' | '?' | '#' | '"')) || i.starts_with('_') {
        return Err(BackendError::invalid(format!("\"{}\" is not an index name", redact::clean_untrusted(i, 100))));
    }
    Ok(uri_encode(i, false))
}

pub async fn indices(state: &AppState, id: &str) -> Result<SearchIndices> {
    let c = session_of(state, id)?;
    let cat = c.client.json(state, "GET", "/_cat/indices?format=json&bytes=b&expand_wildcards=all&h=health,status,index,docs.count,store.size,pri,rep", None).await?;
    let aliases = c.client.json(state, "GET", "/_cat/aliases?format=json&h=alias,index", None).await.ok();
    let streams = c.client.json(state, "GET", "/_data_stream", None).await.ok();
    Ok(indices_of(&cat, aliases.as_ref(), streams.as_ref()))
}

pub async fn index_info(state: &AppState, req: &SearchIndexRequest) -> Result<SearchIndexInfo> {
    let c = session_of(state, &req.session)?;
    let ix = index_segment(&req.index)?;
    let mapping = c.client.json(state, "GET", &format!("/{ix}/_mapping"), None).await?;
    let settings = c.client.json(state, "GET", &format!("/{ix}/_settings"), None).await.unwrap_or(Json::Null);
    Ok(index_info_of(&mapping, &settings))
}

pub async fn docs(state: &AppState, req: &SearchDocsRequest) -> Result<SearchHits> {
    let c = session_of(state, &req.session)?;
    let ix = index_segment(&req.index)?;
    let body = docs_body(req)?;
    let text = body.to_string();
    let resp = c.client.json(state, "POST", &format!("/{ix}/_search"), Some(&text)).await?;
    Ok(hits_of(&resp, serde_json::to_string_pretty(&body).unwrap_or(text)))
}

pub async fn request(state: &AppState, req: &SearchRawRequest) -> Result<SearchRawResponse> {
    let c = session_of(state, &req.session)?;
    let method = req.method.trim().to_ascii_uppercase();
    if !matches!(method.as_str(), "GET" | "HEAD" | "POST" | "PUT" | "DELETE") {
        return Err(BackendError::invalid("the method must be GET, HEAD, POST, PUT or DELETE"));
    }
    let path = ApiPath::parse(&req.path)?;
    let body = req.body.as_deref().filter(|b| !b.trim().is_empty());
    if !is_read(&method, &path, body) {
        if !req.write {
            return Err(BackendError::new(403, "SearchReadOnly", format!("{method} {} can change data: turn writes on to send it (the view is read-only)", cut(req.path.trim(), 120))));
        }
        let flags = crate::ctxflags::effective(state, &c.context)?;
        if flags.read_only {
            return Err(BackendError::new(403, "ReadOnly", format!("{} is read-only: writes to the cluster are off", c.context)));
        }
        if flags.protected && !env::confirm_text_ok(&c.confirm_name, req.confirm_text.as_deref()) {
            return Err(BackendError::new(409, "ConfirmText", format!("{} is a protected context: type {} to write", c.context, c.confirm_name)));
        }
    }
    let started = Instant::now();
    let r = c.client.send(state, &method, &path, body).await?;
    let text = String::from_utf8_lossy(&r.body);
    let pretty = if r.truncated { None } else { serde_json::from_str::<Json>(&text).ok().and_then(|v| serde_json::to_string_pretty(&v).ok()) };
    let shown = pretty.unwrap_or_else(|| text.into_owned());
    let mut truncated = r.truncated;
    let shown = if shown.len() > MAX_SHOWN {
        truncated = true;
        let mut end = MAX_SHOWN;
        while !shown.is_char_boundary(end) {
            end -= 1;
        }
        shown[..end].to_string()
    } else {
        shown
    };
    Ok(SearchRawResponse {
        status: r.status,
        body: redact::clean_untrusted(&shown, usize::MAX),
        truncated,
        content_type: r.content_type.map(|c| cut(&c, 100)),
        elapsed_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
    })
}

pub mod cmd {
    use crate::{
        contract::{SearchConnectRequest, SearchDetectRequest, SearchDocsRequest, SearchHits, SearchIndexInfo, SearchIndexRequest, SearchIndices, SearchRawRequest, SearchRawResponse, SearchSession, SearchTarget},
        ipc::Result,
        state::AppState,
    };

    #[tauri::command]
    pub async fn search_detect(state: tauri::State<'_, AppState>, req: SearchDetectRequest) -> Result<SearchTarget> {
        super::detect(&state, &req.obj_ref).await
    }
    #[tauri::command]
    pub async fn search_connect(state: tauri::State<'_, AppState>, req: SearchConnectRequest) -> Result<SearchSession> {
        super::connect(&state, req).await
    }
    #[tauri::command]
    pub async fn search_close(state: tauri::State<'_, AppState>, session: String) -> Result<()> {
        super::close(&state, &session).await
    }
    #[tauri::command]
    pub async fn search_indices(state: tauri::State<'_, AppState>, session: String) -> Result<SearchIndices> {
        super::indices(&state, &session).await
    }
    #[tauri::command]
    pub async fn search_index(state: tauri::State<'_, AppState>, req: SearchIndexRequest) -> Result<SearchIndexInfo> {
        super::index_info(&state, &req).await
    }
    #[tauri::command]
    pub async fn search_docs(state: tauri::State<'_, AppState>, req: SearchDocsRequest) -> Result<SearchHits> {
        super::docs(&state, &req).await
    }
    #[tauri::command]
    pub async fn search_request(state: tauri::State<'_, AppState>, req: SearchRawRequest) -> Result<SearchRawResponse> {
        super::request(&state, &req).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::EnvSource;
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn env(pairs: &[(&str, &str)]) -> Vec<RawEnv> {
        pairs.iter().map(|(k, v)| RawEnv { key: k.to_string(), source: EnvSource::Literal, from: None, value: Some(v.to_string()) }).collect()
    }

    fn unhex(s: &str) -> Vec<u8> {
        (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
    }

    #[test]
    fn hmac_rfc4231() {
        // test cases 1, 2 and 6 (a key longer than the block)
        assert_eq!(hex(&hmac_sha256(&[0x0b; 20], b"Hi There")), "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7");
        assert_eq!(hex(&hmac_sha256(b"Jefe", b"what do ya want for nothing?")), "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
        assert_eq!(
            hex(&hmac_sha256(&[0xaa; 131], b"Test Using Larger Than Block-Size Key - Hash Key First")),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
        assert_eq!(unhex("0b0c"), vec![0x0b, 0x0c]);
    }

    const AK: &str = "AKIDEXAMPLE";
    const SK: &str = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";

    fn creds() -> AwsCreds {
        AwsCreds { access_key: AK.into(), secret_key: SK.into(), token: None }
    }

    #[test]
    fn sigv4_signing_key_aws_docs() {
        // "Examples of how to derive a signing key for Signature Version 4" (AWS docs)
        assert_eq!(hex(&sigv4_key(SK, "20120215", "us-east-1", "iam")), "f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d");
    }

    #[test]
    fn sigv4_aws_test_suite() {
        // aws-sig-v4-test-suite: get-vanilla, get-vanilla-query-order-key-case, post-vanilla
        let date = "20150830T123600Z";
        let h = vec![("Host".to_string(), "example.amazonaws.com".to_string()), ("X-Amz-Date".to_string(), date.to_string())];
        let empty = hex(&Sha256::digest(b""));
        let a = sigv4_authorization(&creds(), "us-east-1", "service", "GET", "/", "", &h, &empty, date);
        assert_eq!(
            a,
            "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"
        );
        let q = ApiPath::parse("/?Param2=value2&Param1=value1").unwrap();
        assert_eq!(q.wire_query(), "Param1=value1&Param2=value2");
        let a = sigv4_authorization(&creds(), "us-east-1", "service", "GET", "/", &q.wire_query(), &h, &empty, date);
        assert!(a.ends_with("Signature=b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500"), "{a}");
        let a = sigv4_authorization(&creds(), "us-east-1", "service", "POST", "/", "", &h, &empty, date);
        assert!(a.ends_with("Signature=5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b"), "{a}");
    }

    #[test]
    fn paths_and_encoding() {
        let p = ApiPath::parse("orders-2026.12,logs-*/_search?q=status:paid&size=5&pretty").unwrap();
        assert_eq!(p.segments, vec!["orders-2026.12,logs-*", "_search"]);
        assert_eq!(p.wire_path(""), "/orders-2026.12%2Clogs-%2A/_search");
        assert_eq!(p.wire_path("/es"), "/es/orders-2026.12%2Clogs-%2A/_search");
        assert_eq!(p.wire_query(), "pretty=&q=status%3Apaid&size=5");
        assert_eq!(ApiPath::parse("/").unwrap().wire_path(""), "/");
        assert_eq!(ApiPath::parse("/my%20index/_count").unwrap().segments[0], "my index");
        // SigV4's canonical URI encodes the wire path once more
        assert_eq!(uri_encode("/a%2Cb/_search", true), "/a%252Cb/_search");
        for bad in ["/../_cluster", "//evil.example/x", "/a\r\nHost: x", "/a#b", "/x/%2E%2E/_search", "/a%2Fb"] {
            assert!(ApiPath::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn reading_requests() {
        let r = |m: &str, p: &str| is_read_request(m, &ApiPath::parse(p).unwrap());
        for (m, p) in [
            ("GET", "/_cat/indices"),
            ("HEAD", "/orders"),
            ("get", "/orders/_doc/1"),
            ("POST", "/orders/_search"),
            ("POST", "/_search"),
            ("POST", "/orders,logs/_count"),
            ("POST", "/_msearch"),
            ("POST", "/orders/_mget"),
            ("POST", "/orders/_explain/1"),
            ("POST", "/orders/_validate/query?explain"),
            ("POST", "/orders/_field_caps?fields=*"),
            ("POST", "/_search/scroll"),
            ("POST", "/_sql?format=txt"),
            ("POST", "/_plugins/_sql"),
            ("POST", "/_plugins/_ppl"),
            ("POST", "/_opendistro/_sql"),
            ("POST", "/orders/_search/template"),
            ("POST", "/_S%65ARCH"),
        ] {
            assert!(r(m, p), "{m} {p}");
        }
        for (m, p) in [
            ("PUT", "/orders"),
            ("DELETE", "/orders"),
            ("DELETE", "/_search/scroll"),
            ("POST", "/orders/_doc"),
            ("POST", "/orders"),
            ("POST", "/orders/_doc/_search"),
            ("POST", "/_bulk"),
            ("POST", "/orders/_update_by_query"),
            ("POST", "/orders/_delete_by_query"),
            ("POST", "/_reindex"),
            ("POST", "/orders/_close"),
            ("POST", "/orders/_forcemerge"),
            ("POST", "/_aliases"),
            ("POST", "/orders/_update/1"),
            ("POST", "/_search/extra"),
            ("PATCH", "/orders/_search"),
            ("POST", "/_plugins/_security/api/internalusers"),
        ] {
            assert!(!r(m, p), "{m} {p}");
        }
        assert_eq!(content_type(&ApiPath::parse("/_msearch").unwrap()), "application/x-ndjson");
        assert_eq!(content_type(&ApiPath::parse("/x/_search").unwrap()), "application/json");
    }

    #[test]
    fn sql_statements_and_all() {
        let r = |m: &str, p: &str, b: Option<&str>| is_read(m, &ApiPath::parse(p).unwrap(), b);
        assert!(r("POST", "/_all/_search", None));
        assert!(!r("POST", "/_all/_bulk", None));
        for (p, b) in [
            ("/_plugins/_sql", r#"{"query": "SELECT * FROM orders LIMIT 5"}"#),
            ("/_plugins/_sql?format=jdbc", r#"{"query": "  -- x\n show tables like %"}"#),
            ("/_opendistro/_sql", r#"{"query": "describe tables like orders;"}"#),
            ("/_sql?format=txt", r#"{"query": "select 1"}"#),
            ("/_plugins/_sql", r#"{"cursor": "d:abc"}"#),
            ("/_plugins/_sql/_explain", r#"{"query": "DELETE FROM orders"}"#),
            ("/_sql/translate", r#"{"query": "select 1"}"#),
            ("/_plugins/_ppl", r#"{"query": "source=orders | head 5"}"#),
        ] {
            assert!(r("POST", p, Some(b)), "{p} {b}");
        }
        for (m, p, b) in [
            ("POST", "/_plugins/_sql", Some(r#"{"query": "DELETE FROM orders WHERE 1=1"}"#)),
            ("POST", "/_opendistro/_sql", Some(r#"{"query": "/* x */ delete from orders"}"#)),
            ("POST", "/_plugins/_sql", Some(r#"{"query": "SELECT 1; DELETE FROM orders"}"#)),
            ("POST", "/_plugins/_sql", Some("DELETE FROM orders")),
            ("POST", "/_plugins/_sql", Some("{}")),
            ("POST", "/_plugins/_sql", None),
            ("GET", "/_opendistro/_sql?sql=DELETE%20FROM%20orders", None),
        ] {
            assert!(!r(m, p, b), "{m} {p} {b:?}");
        }
        assert!(r("GET", "/_opendistro/_sql?sql=SELECT%20*%20FROM%20orders", None));
    }

    #[test]
    fn aws_endpoints_go_over_https() {
        let e = env(&[("OPENSEARCH_URL", "http://vpc-logs-abc123.eu-west-1.es.amazonaws.com/")]);
        let ep = endpoints::search_endpoints(&e).remove(0);
        let c = candidate_of(0, "app", &ep, Some("prod"), false);
        assert_eq!((c.scheme.as_str(), c.port, c.url.as_str()), ("https", 443, "https://vpc-logs-abc123.eu-west-1.es.amazonaws.com:443"));
        let e = env(&[("OPENSEARCH_URL", "http://search.internal:9200")]);
        let c = candidate_of(0, "app", &endpoints::search_endpoints(&e).remove(0), None, false);
        assert_eq!((c.scheme.as_str(), c.port), ("http", 9200));
    }

    #[test]
    fn hits_are_flattened() {
        let resp = json!({
            "took": 3,
            "hits": {
                "total": { "value": 10000, "relation": "gte" },
                "hits": [
                    { "_index": "orders", "_id": "1", "_score": 1.5, "_source": { "status": "paid", "total": 12.5, "customer": { "name": "Ada", "tags": ["a", "b"] }, "note": null } },
                    { "_index": "orders", "_id": "2", "_score": null, "_source": { "status": "open", "lines": [{ "sku": "A" }], "customer": {} } },
                ]
            }
        });
        let h = hits_of(&resp, "{}".into());
        // keys in serde_json's order (sorted), first hit first
        assert_eq!(h.columns, vec!["customer.name", "customer.tags", "note", "status", "total", "customer", "lines"]);
        assert_eq!(h.hits[0].values, vec![Some("Ada".into()), Some("[\"a\",\"b\"]".into()), None, Some("paid".into()), Some("12.5".into()), None, None]);
        assert_eq!(h.hits[1].values[5].as_deref(), Some("{}"));
        assert_eq!(h.hits[1].values[6].as_deref(), Some("[{\"sku\":\"A\"}]"));
        assert_eq!((h.hits[0].score, h.hits[1].score), (Some(1.5), None));
        assert_eq!((h.total, h.total_exact, h.took_ms), (Some(10000), false, Some(3)));
        assert!(h.hits[0].source.contains("\"status\": \"paid\""));
        // 6.x total, a non-object source
        let h = hits_of(&json!({ "hits": { "total": 2, "hits": [{ "_id": "x", "_source": "raw" }] } }), String::new());
        assert_eq!((h.total, h.total_exact), (Some(2), true));
        assert_eq!(h.columns, vec!["_source"]);
        // long values are cut
        let long = "x".repeat(MAX_CELL + 10);
        let h = hits_of(&json!({ "hits": { "hits": [{ "_id": "x", "_source": { "v": long } }] } }), String::new());
        assert!(h.hits[0].values[0].as_ref().unwrap().ends_with('…'));
    }

    fn docs_req(query: Option<&str>, dsl: Option<&str>) -> SearchDocsRequest {
        SearchDocsRequest { session: "s".into(), index: "orders".into(), query: query.map(Into::into), dsl: dsl.map(Into::into), from: 50, size: 9999, sort: None, desc: false }
    }

    #[test]
    fn documents_bodies() {
        assert_eq!(docs_body(&docs_req(None, None)).unwrap(), json!({ "query": { "match_all": {} }, "from": 50, "size": 500 }));
        assert_eq!(docs_body(&docs_req(Some(" status:paid "), None)).unwrap()["query"], json!({ "query_string": { "query": "status:paid" } }));
        // a bare clause goes under query; a full body is kept
        assert_eq!(docs_body(&docs_req(None, Some(r#"{"term":{"status":"paid"}}"#))).unwrap()["query"], json!({ "term": { "status": "paid" } }));
        let b = docs_body(&SearchDocsRequest { sort: Some("created_at".into()), desc: true, ..docs_req(None, Some(r#"{"query":{"match_all":{}},"aggs":{"s":{"terms":{"field":"status"}}},"size":1}"#)) }).unwrap();
        assert!(b.get("aggs").is_some());
        assert_eq!(b["size"], 500);
        assert_eq!(b["sort"], json!([{ "created_at": { "order": "desc", "unmapped_type": "keyword" } }]));
        assert!(docs_body(&docs_req(None, Some("[1]"))).is_err());
        assert!(docs_body(&docs_req(None, Some("{nope"))).is_err());
    }

    #[test]
    fn indices_mappings_cluster_errors() {
        let cat = json!([
            { "health": "green", "status": "open", "index": "orders-2026.12", "docs.count": "1234", "store.size": "5242880", "pri": "1", "rep": "1" },
            { "health": "yellow", "status": "open", "index": ".ds-logs-app-000001", "docs.count": null, "store.size": null, "pri": "1", "rep": "1" },
            { "index": ".kibana_1" },
        ]);
        let aliases = json!([{ "alias": "orders", "index": "orders-2026.12" }, { "alias": "all", "index": "orders-2026.12" }]);
        let streams = json!({ "data_streams": [{ "name": "logs-app", "indices": [{ "index_name": ".ds-logs-app-000001" }] }] });
        let ix = indices_of(&cat, Some(&aliases), Some(&streams));
        assert_eq!(ix.indices.iter().map(|i| i.name.as_str()).collect::<Vec<_>>(), vec![".ds-logs-app-000001", ".kibana_1", "orders-2026.12"]);
        let o = &ix.indices[2];
        assert_eq!((o.docs, o.bytes, o.primaries, o.aliases.clone(), o.system), (Some(1234), Some(5_242_880), Some(1), vec!["all".to_string(), "orders".into()], false));
        assert_eq!(ix.indices[0].data_stream.as_deref(), Some("logs-app"));
        assert!(ix.indices[1].system && ix.indices[1].health.is_none());
        assert_eq!(ix.data_streams, vec!["logs-app"]);

        let mapping = json!({ "orders-2026.12": { "mappings": { "properties": {
            "status": { "type": "keyword" },
            "title": { "type": "text", "fields": { "keyword": { "type": "keyword", "ignore_above": 256 } } },
            "customer": { "properties": { "name": { "type": "text" } } },
            "lines": { "type": "nested", "properties": { "sku": { "type": "keyword" } } },
        } } } });
        let settings = json!({ "orders-2026.12": { "settings": { "index": { "number_of_shards": "3", "number_of_replicas": "1", "creation_date": "1764547200000" } } } });
        let info = index_info_of(&mapping, &settings);
        let f: Vec<(String, String)> = info.fields.iter().map(|f| (f.name.clone(), f.type_name.clone())).collect();
        let want = [("customer", "object"), ("customer.name", "text"), ("lines", "nested"), ("lines.sku", "keyword"), ("status", "keyword"), ("title", "text"), ("title.keyword", "keyword")];
        assert_eq!(f, want.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect::<Vec<_>>());
        assert_eq!((info.shards, info.replicas), (Some(3), Some(1)));
        assert_eq!(info.created.as_deref(), Some("2025-12-01T00:00:00Z"));
        assert!(info.mapping.contains("\"properties\""));
        // 6.x: by type
        let old = json!({ "o": { "mappings": { "_doc": { "properties": { "a": { "type": "long" } } } } } });
        assert_eq!(index_info_of(&old, &Json::Null).fields[0].name, "a");

        let root = json!({ "name": "n1", "cluster_name": "123456789012:shop-logs", "version": { "distribution": "opensearch", "number": "2.17.0" }, "tagline": "The OpenSearch Project: https://opensearch.org/" });
        let health = json!({ "status": "yellow", "number_of_nodes": 3, "active_shards": 10, "unassigned_shards": 2 });
        let c = cluster_of(Some(&root), Some(&health), false);
        assert_eq!((c.name.as_deref(), c.version.as_deref(), c.distribution.as_str(), c.health.as_deref(), c.nodes), (Some("123456789012:shop-logs"), Some("2.17.0"), "opensearch", Some("yellow"), Some(3)));
        let es = json!({ "cluster_name": "es", "version": { "number": "8.15.0", "build_flavor": "default" }, "tagline": "You Know, for Search" });
        assert_eq!(cluster_of(Some(&es), None, false).distribution, "elasticsearch");
        assert_eq!(cluster_of(None, None, true).distribution, "serverless");

        let e = br#"{"error":{"root_cause":[{"type":"index_not_found_exception","reason":"no such index [x]"}],"type":"index_not_found_exception","reason":"no such index [x]"},"status":404}"#;
        assert_eq!(error_message(404, e), "HTTP 404: index_not_found_exception: no such index [x]");
        assert_eq!(error_message(403, br#"{"message":"User: arn:aws:iam::1:user/x is not authorized"}"#), "HTTP 403: User: arn:aws:iam::1:user/x is not authorized");
        assert_eq!(error_message(401, b""), "HTTP 401");
        assert_eq!(error_message(500, b"oops\x1b[31m"), "HTTP 500: oops");
        assert_eq!(status_err(401, b"").reason, "SearchAuth");
    }

    #[test]
    fn server_env_and_app_candidates() {
        let os = env(&[("OPENSEARCH_INITIAL_ADMIN_PASSWORD", "S3cret!"), ("discovery.type", "single-node")]);
        let (user, row) = server_credentials(SearchFlavor::OpenSearch, &os).unwrap();
        assert_eq!((user.as_str(), row.key.as_str()), ("admin", "OPENSEARCH_INITIAL_ADMIN_PASSWORD"));
        assert_eq!(server_scheme(SearchFlavor::OpenSearch, &os), ("https", true));
        assert_eq!(server_scheme(SearchFlavor::OpenSearch, &env(&[("DISABLE_SECURITY_PLUGIN", "true")])), ("http", false));
        assert_eq!(server_scheme(SearchFlavor::Elasticsearch, &env(&[("xpack.security.enabled", "false")])), ("http", false));
        assert_eq!(server_scheme(SearchFlavor::Elasticsearch, &env(&[])), ("http", true));
        assert_eq!(server_credentials(SearchFlavor::Elasticsearch, &env(&[("ELASTIC_PASSWORD", "x")])).unwrap().0, "elastic");
        assert!(server_credentials(SearchFlavor::Elasticsearch, &env(&[])).is_none());

        // an app with an Amazon OpenSearch Service domain in its VPC: SigV4 through a relay
        let app = env(&[("OPENSEARCH_URL", "https://vpc-shop-logs-abc123.eu-west-1.es.amazonaws.com"), ("LOG_LEVEL", "info")]);
        let eps = endpoints::search_endpoints(&app);
        let c = candidate_of(0, "api", &eps[0], Some("shop-prod"), false);
        assert_eq!((c.route, c.in_vpc, c.suggested_mode, c.port), (SearchRoute::Remote, Some(true), Some(SearchMode::Relay), 443));
        assert_eq!((c.auth.kind, c.auth.service.as_deref(), c.auth.region.as_deref(), c.auth.profile.as_deref()), (SearchAuthKind::Sigv4, Some("es"), Some("eu-west-1"), Some("shop-prod")));
        // read-only context: direct
        assert_eq!(candidate_of(0, "api", &eps[0], None, true).suggested_mode, Some(SearchMode::Direct));
        // a public domain with a master user: basic auth, direct
        let app = env(&[("ELASTICSEARCH_URL", "https://search-shop-abc.us-east-1.es.amazonaws.com"), ("ELASTICSEARCH_USERNAME", "master"), ("ELASTICSEARCH_PASSWORD", "pw")]);
        let c = candidate_of(1, "api", &endpoints::search_endpoints(&app)[0], None, false);
        assert_eq!((c.auth.kind, c.auth.user.as_deref(), c.suggested_mode), (SearchAuthKind::Basic, Some("master"), Some(SearchMode::Direct)));
        assert_eq!(c.auth.from.as_deref(), Some("env ELASTICSEARCH_PASSWORD"));
        // serverless
        let app = env(&[("AOSS_ENDPOINT", "https://abc123xyz.us-east-1.aoss.amazonaws.com")]);
        let c = candidate_of(0, "api", &endpoints::search_endpoints(&app)[0], None, false);
        assert_eq!((c.auth.kind, c.auth.service.as_deref()), (SearchAuthKind::Sigv4, Some("aoss")));
        // a Service in the cluster and a sidecar
        let app = env(&[("SPRING_ELASTICSEARCH_URIS", "http://opensearch.search.svc.cluster.local:9200"), ("ES_HOST", "localhost"), ("ES_PORT", "9201")]);
        let eps = endpoints::search_endpoints(&app);
        let routes: Vec<SearchRoute> = eps.iter().enumerate().map(|(i, e)| candidate_of(i, "api", e, None, false).route).collect();
        assert_eq!(routes, vec![SearchRoute::Cluster, SearchRoute::Pod]);
        assert_eq!(candidate_of(0, "api", &eps[0], None, false).suggested_mode, None);
    }

    #[test]
    fn aws_process_credentials() {
        let (c, exp) = parse_process_creds(r#"{"Version":1,"AccessKeyId":"AKIA1","SecretAccessKey":"sk","SessionToken":"tok","Expiration":"2026-12-05T12:00:00+00:00"}"#).unwrap();
        assert_eq!((c.access_key.as_str(), c.token.as_deref()), ("AKIA1", Some("tok")));
        assert_eq!(exp.unwrap().to_string(), "2026-12-05T12:00:00Z");
        assert!(!format!("{c:?}").contains("sk"));
        assert!(parse_process_creds("nope").is_none());
        assert_eq!(host_header("h.example.com", 443, "https"), "h.example.com");
        assert_eq!(host_header("h", 9200, "http"), "h:9200");
        assert_eq!(host_header("::1", 9200, "http"), "[::1]:9200");
        assert!(index_segment("_all").is_err() && index_segment("a/b").is_err() && index_segment("a b").is_err());
        assert_eq!(index_segment("logs-*,orders").unwrap(), "logs-%2A%2Corders");
    }

    // ── a fake cluster over a direct tunnel ──

    type Seen = Arc<Mutex<Vec<String>>>;

    /// An HTTP/1.1 server on loopback: answers by path, records "METHOD /path\nheaders" per request.
    async fn fake_cluster() -> (u16, Seen) {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen: Seen = Arc::default();
        let seen2 = seen.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut tcp, _)) = listener.accept().await else { return };
                let seen = seen2.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    loop {
                        let head_end = loop {
                            if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                                break i + 4;
                            }
                            let mut chunk = [0u8; 4096];
                            match tcp.read(&mut chunk).await {
                                Ok(0) | Err(_) => return,
                                Ok(n) => buf.extend_from_slice(&chunk[..n]),
                            }
                        };
                        let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                        let len: usize = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap_or(0))).unwrap_or(0);
                        while buf.len() < head_end + len {
                            let mut chunk = [0u8; 4096];
                            match tcp.read(&mut chunk).await {
                                Ok(0) | Err(_) => return,
                                Ok(n) => buf.extend_from_slice(&chunk[..n]),
                            }
                        }
                        let body = String::from_utf8_lossy(&buf[head_end..head_end + len]).to_string();
                        buf.drain(..head_end + len);
                        let line = head.lines().next().unwrap_or_default().to_string();
                        lock(&seen).push(format!("{head}{body}"));
                        let (status, out) = if line.starts_with("GET / ") {
                            (200, json!({ "cluster_name": "fake", "version": { "number": "2.17.0", "distribution": "opensearch" } }).to_string())
                        } else if line.contains("/_cluster/health") {
                            (200, json!({ "status": "green", "number_of_nodes": 1 }).to_string())
                        } else if line.contains("/_cat/indices") {
                            (200, json!([{ "index": "orders", "health": "green", "status": "open", "docs.count": "2", "store.size": "100", "pri": "1", "rep": "0" }]).to_string())
                        } else if line.contains("/orders/_search") {
                            (200, json!({ "took": 1, "hits": { "total": { "value": 2, "relation": "eq" }, "hits": [{ "_index": "orders", "_id": "1", "_source": { "a": 1 } }] } }).to_string())
                        } else if line.contains("/missing/") {
                            (404, json!({ "error": { "type": "index_not_found_exception", "reason": "no such index [missing]" }, "status": 404 }).to_string())
                        } else {
                            (200, "{\"acknowledged\":true}".to_string())
                        };
                        let resp = format!("HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{out}", out.len());
                        if tcp.write_all(resp.as_bytes()).await.is_err() {
                            return;
                        }
                    }
                });
            }
        });
        (port, seen)
    }

    async fn put(state: &AppState, port: u16, auth: Auth) -> String {
        let cancel = CancellationToken::new();
        let tunnel = Tunnel::open(state, "test", relay::Mode::Direct, "127.0.0.1", port, &cancel).await.unwrap();
        let client = Client { way: Way::Tunnel(tunnel), tls: None, host_header: host_header("127.0.0.1", port, "http"), base_path: String::new(), auth, sender: tokio::sync::Mutex::new(None) };
        let conn = SearchConn { context: "test".into(), client, confirm_name: "fake".into(), used: Mutex::new(Instant::now()) };
        lock(&state.ext::<SearchSessions>().0).insert("s".into(), Arc::new(conn));
        "s".into()
    }

    fn raw(method: &str, path: &str, write: bool) -> SearchRawRequest {
        SearchRawRequest { session: "s".into(), method: method.into(), path: path.into(), body: None, write, confirm_text: None }
    }

    #[tokio::test]
    async fn fake_cluster_session() {
        let (port, seen) = fake_cluster().await;
        let state = AppState::default();
        put(&state, port, Auth::Basic(basic("admin", "pw"))).await;
        let ix = indices(&state, "s").await.unwrap();
        assert_eq!(ix.indices[0].name, "orders");
        let h = docs(&state, &docs_req(Some("a:1"), None)).await.unwrap();
        assert_eq!((h.columns.clone(), h.total), (vec!["a".to_string()], Some(2)));
        assert!(h.request.contains("query_string"));
        let e = index_info(&state, &SearchIndexRequest { session: "s".into(), index: "missing".into() }).await.unwrap_err();
        assert_eq!((e.reason.as_str(), e.message.as_str()), ("NotFound", "HTTP 404: index_not_found_exception: no such index [missing]"));
        let r = request(&state, &raw("get", "/_cluster/health", false)).await.unwrap();
        assert_eq!(r.status, 200);
        assert!(r.body.contains("\"status\": \"green\""));
        // one connection for all of it, with the auth header and the Host
        let all = lock(&seen).clone();
        assert!(all.iter().all(|r| r.to_ascii_lowercase().contains("authorization: basic ywrtaw46chc=")), "{all:?}");
        assert!(all.iter().all(|r| r.contains(&format!("host: 127.0.0.1:{port}"))), "{all:?}");
        assert!(all.iter().any(|r| r.starts_with("POST /orders/_search ") && r.contains("content-type: application/json")));

        // writes: refused unless on; then ctxflags: not loaded, read-only, protected
        assert_eq!(request(&state, &raw("DELETE", "/orders", false)).await.unwrap_err().reason, "SearchReadOnly");
        assert_eq!(request(&state, &raw("POST", "/orders/_doc", false)).await.unwrap_err().reason, "SearchReadOnly");
        assert_eq!(request(&state, &raw("DELETE", "/orders", true)).await.unwrap_err().reason, "NotLoaded");
        let set = |p: bool, ro: bool| crate::ctxflags::set(&state, Some(HashMap::from([("test".to_string(), crate::ctxflags::CtxFlags { protected: p, read_only: ro })])));
        set(false, true);
        assert_eq!(request(&state, &raw("DELETE", "/orders", true)).await.unwrap_err().reason, "ReadOnly");
        set(true, false);
        assert_eq!(request(&state, &raw("DELETE", "/orders", true)).await.unwrap_err().reason, "ConfirmText");
        let n = lock(&seen).len();
        let r = request(&state, &SearchRawRequest { confirm_text: Some("fake".into()), ..raw("DELETE", "/orders", true) }).await.unwrap();
        assert_eq!((r.status, lock(&seen).len()), (200, n + 1));
        assert!(lock(&seen).last().unwrap().starts_with("DELETE /orders "));
        // reads pass in a read-only context
        set(false, true);
        assert!(request(&state, &raw("POST", "/orders/_search", false)).await.is_ok());
        assert_eq!(request(&state, &raw("PATCH", "/orders", true)).await.unwrap_err().reason, "Invalid");

        close(&state, "s").await.unwrap();
        assert_eq!(indices(&state, "s").await.unwrap_err().reason, "SearchClosed");
    }

    #[tokio::test]
    async fn reconnects_after_the_server_closes() {
        // a server that answers one request per connection and closes
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((mut tcp, _)) = listener.accept().await else { return };
                let mut buf = [0u8; 4096];
                let _ = tcp.read(&mut buf).await;
                let out = "[]";
                let _ = tcp.write_all(format!("HTTP/1.1 200 OK\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{out}", out.len()).as_bytes()).await;
            }
        });
        let state = AppState::default();
        put(&state, port, Auth::None).await;
        for _ in 0..3 {
            assert_eq!(indices(&state, "s").await.unwrap().indices.len(), 0);
        }
    }
}
