//! Services an app talks to, read from its container's env (pure): SQL databases (Postgres,
//! MySQL/MariaDB) and search clusters (OpenSearch, Elasticsearch), and where each runs (Aurora,
//! RDS, RDS Proxy, OpenSearch Service, OpenSearch Serverless, another host, a Service in the
//! cluster, the pod itself). Used by the database view and the search view to open a managed
//! service the app uses.
//!
//! - **Forms.** Connection URLs in any key (`postgres://`, `mysql://`, `mariadb://`,
//!   `jdbc:postgresql://`, `jdbc:mysql://`, `jdbc:aws-wrapper:postgresql://`, `jdbc:mysql:aws://`,
//!   `postgresql+asyncpg://`; userinfo, query parameters, percent-encoding, IPv6, several hosts:
//!   the first), a Go MySQL DSN (`user:pass@tcp(host:3306)/db`), and under a database-ish key a
//!   libpq string (`host=... dbname=...`) or an ADO.NET one (`Host=...;Database=...`). Split keys:
//!   `<P>HOST` / `<P>_HOST` (`_HOSTNAME`, `_ENDPOINT`, `_SERVER`, `_ADDRESS`) with `_PORT`,
//!   `_USER(NAME)`, `_PASSWORD`, `_NAME` / `_DATABASE` next to it, where P is `DB`, `PG`, `MYSQL`,
//!   `RDS`, `SPRING_DATASOURCE`, `ORDERS_DB`, ... A URL's missing user and password are taken from
//!   keys with the URL key's prefix (`SPRING_DATASOURCE_URL` -> `SPRING_DATASOURCE_USERNAME`); a
//!   prefix that has none drops its last `_SEGMENT` and tries again (`ORDERS_DB_WRITER_HOST` finds
//!   `ORDERS_DB_PASSWORD`).
//! - **Not the server's own env.** A database or search server's env (`PGDATA`,
//!   `POSTGRES_PASSWORD` with no `POSTGRES_HOST`, `MYSQL_ROOT_PASSWORD`, `discovery.type`, ...)
//!   configures the server and names no endpoint: loopback hosts in it are ignored, as are socket
//!   paths anywhere.
//! - **Secrets stay in Rust.** Passwords and API keys are `#[serde(skip)]` fields; what is shown is
//!   the env key they come from.
//! - **IAM.** An endpoint whose URL or keys ask for AWS IAM database authentication is marked
//!   (`iam_auth`); kns does not mint IAM tokens for SQL.
use std::{collections::HashMap, net::IpAddr};

use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};

use crate::{contract::DbEngine, env::RawEnv, ipc::Json};

// ───────────────────────── types ─────────────────────────

/// Where an endpoint runs, from its host name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Provider {
    /// Aurora cluster (writer) endpoint `x.cluster-<id>.<region>.rds.amazonaws.com`, also a custom one
    AwsAurora { region: String },
    /// Aurora reader endpoint `x.cluster-ro-<id>.<region>.rds.amazonaws.com`
    AwsAuroraReader { region: String },
    /// RDS Proxy `x.proxy-<id>.<region>.rds.amazonaws.com` (and its extra endpoints)
    AwsRdsProxy { region: String },
    /// An RDS (or Aurora) instance endpoint
    AwsRds { region: String },
    /// Amazon OpenSearch Service domain `search-x-<id>.<region>.es.amazonaws.com` / `vpc-...`
    AwsOpenSearch { region: String },
    /// OpenSearch Serverless collection `<id>.<region>.aoss.amazonaws.com`
    AwsOpenSearchServerless { region: String },
    /// A Service (or pod) name the cluster's DNS resolves
    InCluster,
    /// localhost: a sidecar in the app's pod
    Loopback,
    /// Any other host
    External,
}

impl Provider {
    pub fn region(&self) -> Option<&str> {
        match self {
            Self::AwsAurora { region }
            | Self::AwsAuroraReader { region }
            | Self::AwsRdsProxy { region }
            | Self::AwsRds { region }
            | Self::AwsOpenSearch { region }
            | Self::AwsOpenSearchServerless { region } => Some(region),
            Self::InCluster | Self::Loopback | Self::External => None,
        }
    }
    pub fn is_aws(&self) -> bool {
        self.region().is_some()
    }
}

/// A SQL database an app connects to. `password` never leaves Rust.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlEndpoint {
    pub engine: DbEngine,
    pub host: String,
    pub port: u16,
    pub database: Option<String>,
    pub user: Option<String>,
    /// where the user comes from (`env DB_USER`, `env DATABASE_URL (secret/app:url)`)
    pub user_from: Option<String>,
    /// the env key that holds the password (or the URL that has it in its userinfo)
    pub password_key: Option<String>,
    /// where the password comes from, as shown (`env DB_PASSWORD (secret/db:password)`)
    pub password_from: Option<String>,
    /// every env key the endpoint was built from, the host's first
    pub keys: Vec<String>,
    pub provider: Provider,
    /// `sslmode` / `useSSL` / `ssl-mode` / `<P>_SSLMODE` as written
    pub ssl_mode: Option<String>,
    /// the app signs in with an AWS IAM token (no password to find)
    pub iam_auth: bool,
    /// nothing says Postgres or MySQL (an Aurora endpoint under a plain `DB_CLUSTER_ENDPOINT`):
    /// `engine` is Postgres, and the server says which it is when kns connects
    pub engine_guessed: bool,
    /// with no user in the env: the other passwords next to the endpoint's keys
    /// (`DB_ADMIN_PASSWORD` beside `DB_PASSWORD`), to log in with a typed user
    pub other_passwords: Vec<EnvPassword>,
    #[serde(skip)]
    pub password: Option<String>,
}

/// A password in the env, and where it comes from. `value` never leaves Rust.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvPassword {
    pub key: String,
    /// `env DB_ADMIN_PASSWORD (secret/app-secrets:db-admin-password)`
    pub from: String,
    #[serde(skip)]
    pub value: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchFlavor {
    OpenSearch,
    Elasticsearch,
}

/// An OpenSearch / Elasticsearch cluster an app connects to. `password` and `api_key` never leave Rust.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchEndpoint {
    /// a hint from the key names or the image; the REST API is the same for reading
    pub flavor: SearchFlavor,
    /// `http` or `https`
    pub scheme: String,
    /// the env did not say: https for AWS and port 443, else http
    pub scheme_guessed: bool,
    pub host: String,
    pub port: u16,
    /// path prefix the cluster is served under: `""` or `/es` (no trailing slash)
    pub path: String,
    pub user: Option<String>,
    pub user_from: Option<String>,
    pub password_key: Option<String>,
    pub password_from: Option<String>,
    /// where an Elasticsearch API key comes from (`Authorization: ApiKey ...`)
    pub api_key_from: Option<String>,
    pub keys: Vec<String>,
    pub provider: Provider,
    #[serde(skip)]
    pub password: Option<String>,
    #[serde(skip)]
    pub api_key: Option<String>,
}

impl SearchEndpoint {
    /// `scheme://host:port/path` (IPv6 in brackets).
    pub fn url(&self) -> String {
        format!("{}://{}:{}{}", self.scheme, bracket(&self.host), self.port, self.path)
    }
    /// The SigV4 service name an AWS endpoint signs for: `es` or `aoss`.
    pub fn sigv4_service(&self) -> Option<&'static str> {
        match self.provider {
            Provider::AwsOpenSearch { .. } => Some("es"),
            Provider::AwsOpenSearchServerless { .. } => Some("aoss"),
            _ => None,
        }
    }
}

/// `[v6]` for an IPv6 address, anything else as is.
pub fn bracket(host: &str) -> String {
    if host.contains(':') { format!("[{host}]") } else { host.to_string() }
}

pub fn default_port(engine: DbEngine) -> u16 {
    match engine {
        DbEngine::Postgres => 5432,
        DbEngine::Mysql => 3306,
    }
}

// ───────────────────────── hosts ─────────────────────────

/// A host name (letters, digits, `-`, `_`, dots; labels of 1..=63) or an IP address: nothing a
/// command line or URL could read as something else.
pub fn valid_host(host: &str) -> bool {
    if host.parse::<IpAddr>().is_ok() {
        return true;
    }
    let h = host.strip_suffix('.').unwrap_or(host);
    !h.is_empty()
        && h.len() <= 253
        && h.split('.').all(|l| !l.is_empty() && l.len() <= 63 && !l.starts_with('-') && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'))
}

fn is_loopback(h: &str) -> bool {
    h == "localhost" || h.ends_with(".localhost") || h.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback() || ip.is_unspecified())
}

/// `us-east-1`, `eu-west-1`, `us-gov-west-1`, `cn-north-1`.
fn is_region(s: &str) -> bool {
    let parts: Vec<&str> = s.split('-').collect();
    parts.len() >= 3
        && parts.iter().all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()))
        && parts[0].len() == 2
        && parts.last().is_some_and(|p| p.chars().all(|c| c.is_ascii_digit()))
}

/// Index of `svc` in `<name...>.<region>.<svc>.amazonaws.com[.cn]`, with a valid region before it.
fn aws_service(labels: &[&str], svc: &str) -> Option<usize> {
    let i = labels.iter().position(|l| *l == svc)?;
    let tail = &labels[i + 1..];
    (i >= 2 && (tail == ["amazonaws", "com"] || tail == ["amazonaws", "com", "cn"]) && is_region(labels[i - 1])).then_some(i)
}

/// Top-level domains that make `a.b` a public name rather than `<service>.<namespace>`.
const PUBLIC_TLDS: [&str; 16] = ["com", "net", "org", "io", "dev", "app", "cloud", "internal", "local", "lan", "corp", "aws", "co", "ai", "info", "biz"];

/// A cluster DNS name: `svc`, `svc.ns`, `svc.ns.svc[.cluster.local]` or a StatefulSet pod's
/// `pod.svc.ns.svc[.cluster.local]`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClusterName {
    pub service: String,
    pub namespace: Option<String>,
    pub pod: Option<String>,
}

fn dns_label(l: &str) -> bool {
    !l.is_empty() && l.len() <= 63 && l.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') && !l.starts_with('-') && !l.ends_with('-')
}

/// The Service (namespace, pod) a host name names in the cluster's DNS, or `None` for other names.
pub fn cluster_name(host: &str) -> Option<ClusterName> {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    if h.parse::<IpAddr>().is_ok() || is_loopback(&h) {
        return None;
    }
    let labels: Vec<&str> = h.split('.').collect();
    let names: &[&str] = match labels.iter().position(|l| *l == "svc") {
        // svc.ns.svc.<cluster domain>
        Some(j) if j > 0 => &labels[..j],
        Some(_) => return None,
        None if labels.len() == 1 => &labels[..],
        None if labels.len() == 2 && !PUBLIC_TLDS.contains(&labels[1]) && labels[1].len() > 1 => &labels[..],
        None => return None,
    };
    if !names.iter().all(|l| dns_label(l)) {
        return None;
    }
    let own = |s: &&str| s.to_string();
    match names {
        [svc] => Some(ClusterName { service: svc.to_string(), namespace: None, pod: None }),
        [svc, ns] => Some(ClusterName { service: svc.to_string(), namespace: Some(own(ns)), pod: None }),
        [pod, svc, ns] => Some(ClusterName { service: svc.to_string(), namespace: Some(own(ns)), pod: Some(own(pod)) }),
        _ => None,
    }
}

/// Where a host runs.
pub fn classify(host: &str) -> Provider {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    if is_loopback(&h) {
        return Provider::Loopback;
    }
    if h.parse::<IpAddr>().is_ok() {
        return Provider::External;
    }
    let labels: Vec<&str> = h.split('.').collect();
    if let Some(i) = aws_service(&labels, "rds") {
        let region = labels[i - 1].to_string();
        // name.<kind>-<id>.<region>.rds... (an RDS Proxy's extra endpoint: name.endpoint.proxy-<id>...)
        let kinds = &labels[1..i - 1];
        return if kinds.iter().any(|l| l.starts_with("proxy-")) {
            Provider::AwsRdsProxy { region }
        } else if kinds.iter().any(|l| l.starts_with("cluster-ro-")) {
            Provider::AwsAuroraReader { region }
        } else if kinds.iter().any(|l| l.starts_with("cluster-")) {
            Provider::AwsAurora { region }
        } else {
            Provider::AwsRds { region }
        };
    }
    if let Some(i) = aws_service(&labels, "es") {
        return Provider::AwsOpenSearch { region: labels[i - 1].to_string() };
    }
    if let Some(i) = aws_service(&labels, "aoss") {
        return Provider::AwsOpenSearchServerless { region: labels[i - 1].to_string() };
    }
    if cluster_name(&h).is_some() {
        return Provider::InCluster;
    }
    Provider::External
}

/// An OpenSearch Service domain inside a VPC (`vpc-...`) or public (`search-...`); `None` for other hosts.
pub fn opensearch_in_vpc(host: &str) -> Option<bool> {
    if !matches!(classify(host), Provider::AwsOpenSearch { .. }) {
        return None;
    }
    let first = host.split('.').next().unwrap_or_default().to_ascii_lowercase();
    if first.starts_with("vpc-") {
        Some(true)
    } else if first.starts_with("search-") {
        Some(false)
    } else {
        None
    }
}

// ───────────────────────── URLs ─────────────────────────

/// A connection URL, decoded.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedUrl {
    /// lowercase, without `jdbc:`, a sub-protocol (`mysql:aws`) or a driver (`+asyncpg`)
    pub scheme: String,
    pub jdbc: bool,
    /// the AWS JDBC wrapper (`jdbc:aws-wrapper:`, `jdbc:mysql:aws:`)
    pub aws_wrapper: bool,
    pub user: Option<String>,
    pub password: Option<String>,
    /// (host without brackets, port); empty when the URL has none
    pub hosts: Vec<(String, Option<u16>)>,
    /// the raw path, `""` or starting with `/`
    pub path: String,
    pub params: Vec<(String, String)>,
}

impl ParsedUrl {
    /// A query parameter, its name compared without case.
    pub fn param(&self, name: &str) -> Option<&str> {
        self.params.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
    /// The first path segment, decoded (a database name).
    pub fn first_segment(&self) -> Option<String> {
        let seg = self.path.trim_start_matches('/').split('/').next().unwrap_or_default();
        (!seg.is_empty()).then(|| decode(seg))
    }
}

fn decode(s: &str) -> String {
    percent_decode_str(s).decode_utf8_lossy().into_owned()
}

fn strip_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    (s.len() >= prefix.len() && s.is_char_boundary(prefix.len()) && s[..prefix.len()].eq_ignore_ascii_case(prefix)).then(|| &s[prefix.len()..])
}

/// `host`, `host:port`, `[v6]`, `[v6]:port` or a bare IPv6 address; `None` for a bad port.
pub fn parse_host_port(s: &str) -> Option<(String, Option<u16>)> {
    let s = s.trim();
    if let Some(rest) = s.strip_prefix('[') {
        let (host, after) = rest.split_once(']')?;
        let port = match after.strip_prefix(':') {
            Some(p) => Some(p.parse().ok()?),
            None if after.is_empty() => None,
            None => return None,
        };
        return Some((host.to_string(), port));
    }
    if s.matches(':').count() > 1 {
        return s.parse::<IpAddr>().is_ok().then(|| (s.to_string(), None));
    }
    match s.split_once(':') {
        Some((h, p)) => Some((h.to_string(), Some(p.parse().ok()?))),
        None => Some((s.to_string(), None)),
    }
}

/// A `scheme://[user[:password]@]host[:port][,host2...][/path][?query]` URL, also behind `jdbc:`.
pub fn parse_url(s: &str) -> Option<ParsedUrl> {
    let mut out = ParsedUrl::default();
    let mut rest = s.trim();
    if let Some(r) = strip_ci(rest, "jdbc:") {
        out.jdbc = true;
        rest = r;
        if let Some(r) = strip_ci(rest, "aws-wrapper:") {
            out.aws_wrapper = true;
            rest = r;
        }
    }
    let (scheme, after) = rest.split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    let (scheme, sub) = match scheme.split_once(':') {
        Some((a, b)) => (a.to_string(), Some(b.to_string())),
        None => (scheme, None),
    };
    if sub.as_deref() == Some("aws") {
        out.aws_wrapper = true;
    }
    let scheme = scheme.split('+').next().unwrap_or_default().to_string();
    if scheme.is_empty() || !scheme.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.') {
        return None;
    }
    out.scheme = scheme;
    // userinfo ends at the last '@' before the query: passwords with '/' or '@' left unencoded still parse
    let q = after.find('?').unwrap_or(after.len());
    let (userinfo, hostpart) = match after[..q].rfind('@') {
        Some(at) => (Some(&after[..at]), &after[at + 1..]),
        None => (None, after),
    };
    if let Some(ui) = userinfo {
        let (u, p) = match ui.split_once(':') {
            Some((u, p)) => (u, Some(p)),
            None => (ui, None),
        };
        out.user = Some(decode(u)).filter(|u| !u.is_empty());
        out.password = p.map(decode);
    }
    let end = hostpart.find(['/', '?', '#']).unwrap_or(hostpart.len());
    let (authority, tail) = hostpart.split_at(end);
    for item in authority.split(',').filter(|i| !i.is_empty()) {
        out.hosts.push(parse_host_port(&decode(item))?);
    }
    let tail = tail.split('#').next().unwrap_or_default();
    let (path, query) = match tail.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (tail, None),
    };
    out.path = path.to_string();
    for pair in query.unwrap_or_default().split('&').filter(|p| !p.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        out.params.push((decode(k), decode(v)));
    }
    Some(out)
}

/// The engine a URL scheme speaks.
pub fn engine_of_scheme(scheme: &str) -> Option<DbEngine> {
    match scheme {
        "postgres" | "postgresql" | "pgsql" | "postgis" | "timescale" => Some(DbEngine::Postgres),
        "mysql" | "mariadb" | "mysql2" | "aurora-mysql" => Some(DbEngine::Mysql),
        _ => None,
    }
}

/// A Go MySQL driver DSN: `[user[:password]@]tcp(host:port)/db[?params]`.
pub fn parse_go_dsn(s: &str) -> Option<ParsedUrl> {
    let s = s.trim();
    let (userinfo, rest) = match s.rfind("@tcp") {
        Some(i) => (Some(&s[..i]), &s[i + 1..]),
        None if s.starts_with("tcp") => (None, s),
        None => return None,
    };
    let rest = rest.strip_prefix("tcp6(").or_else(|| rest.strip_prefix("tcp("))?;
    let (addr, rest) = rest.split_once(')')?;
    let rest = rest.strip_prefix('/')?;
    let (db, query) = rest.split_once('?').unwrap_or((rest, ""));
    let mut out = ParsedUrl { scheme: "mysql".into(), hosts: vec![parse_host_port(addr)?], path: format!("/{db}"), ..Default::default() };
    if let Some(ui) = userinfo {
        let (u, p) = match ui.split_once(':') {
            Some((u, p)) => (u, Some(p.to_string())),
            None => (ui, None),
        };
        out.user = Some(u.to_string()).filter(|u| !u.is_empty());
        out.password = p;
    }
    out.params = query.split('&').filter(|p| !p.is_empty()).map(|p| p.split_once('=').unwrap_or((p, ""))).map(|(k, v)| (decode(k), decode(v))).collect();
    Some(out)
}

/// A libpq `key=value key='quoted value'` string, keys lowercase; needs `host` or `hostaddr`.
pub fn parse_conninfo(s: &str) -> Option<Vec<(String, String)>> {
    let mut out = Vec::new();
    let mut chars = s.trim().chars().peekable();
    loop {
        while chars.next_if(|c| c.is_whitespace()).is_some() {}
        if chars.peek().is_none() {
            break;
        }
        let mut key = String::new();
        while let Some(c) = chars.next_if(|c| c.is_ascii_alphanumeric() || *c == '_') {
            key.push(c.to_ascii_lowercase());
        }
        while chars.next_if(|c| c.is_whitespace()).is_some() {}
        if key.is_empty() || chars.next() != Some('=') {
            return None;
        }
        while chars.next_if(|c| c.is_whitespace()).is_some() {}
        let mut value = String::new();
        if chars.next_if_eq(&'\'').is_some() {
            loop {
                match chars.next()? {
                    '\\' => value.push(chars.next()?),
                    '\'' => break,
                    c => value.push(c),
                }
            }
        } else {
            while let Some(c) = chars.next_if(|c| !c.is_whitespace()) {
                value.push(c);
            }
        }
        out.push((key, value));
    }
    out.iter().any(|(k, _)| k == "host" || k == "hostaddr").then_some(out)
}

/// An ADO.NET `Key=Value;Key=Value` string, keys lowercase without spaces (`User ID` -> `userid`).
pub fn parse_ado(s: &str) -> Option<Vec<(String, String)>> {
    if !s.contains(';') && !s.contains('=') {
        return None;
    }
    let mut out = Vec::new();
    for part in s.split(';').map(str::trim).filter(|p| !p.is_empty()) {
        let (k, v) = part.split_once('=')?;
        out.push((k.chars().filter(|c| !c.is_whitespace()).collect::<String>().to_ascii_lowercase(), v.trim().to_string()));
    }
    const HOSTS: [&str; 5] = ["host", "server", "datasource", "address", "addr"];
    out.iter().any(|(k, _)| HOSTS.contains(&k.as_str())).then_some(out)
}

// ───────────────────────── env helpers ─────────────────────────

fn get<'a>(env: &'a [RawEnv], key: &str) -> Option<&'a RawEnv> {
    env.iter().find(|e| e.key == key && e.value.as_deref().is_some_and(|v| !v.trim().is_empty()))
}

fn has(env: &[RawEnv], key: &str) -> bool {
    env.iter().any(|e| e.key == key)
}

fn origin(e: &RawEnv) -> String {
    match &e.from {
        Some(f) => format!("env {} ({f})", e.key),
        None => format!("env {}", e.key),
    }
}

fn value(e: &RawEnv) -> String {
    e.value.as_deref().unwrap_or_default().trim().to_string()
}

/// An env name in the `UPPER_SNAKE` form the parsers read: `opensearch.host` -> `OPENSEARCH_HOST`,
/// `spring.datasource.url` -> `SPRING_DATASOURCE_URL`, `opensearch.indexPrefix` ->
/// `OPENSEARCH_INDEX_PREFIX`, `db-host` -> `DB_HOST`. Names already in that form are unchanged.
pub fn normalize_key(key: &str) -> String {
    let mut out = String::with_capacity(key.len() + 4);
    let mut lower_before = false;
    for c in key.chars() {
        if matches!(c, '.' | '-' | '_' | ' ' | '/' | ':') {
            if !out.is_empty() && !out.ends_with('_') {
                out.push('_');
            }
            lower_before = false;
            continue;
        }
        // camelCase: a capital after a small letter or digit starts a word
        if c.is_ascii_uppercase() && lower_before && !out.ends_with('_') {
            out.push('_');
        }
        lower_before = c.is_ascii_lowercase() || c.is_ascii_digit();
        out.push(c.to_ascii_uppercase());
    }
    while out.ends_with('_') {
        out.pop();
    }
    out
}

/// The env with every name normalized ([`normalize_key`]), and the original name of each
/// normalized one that changed, to give the endpoints back their keys as written.
fn normalized(env: &[RawEnv]) -> (Vec<RawEnv>, HashMap<String, String>) {
    let mut names = HashMap::new();
    let rows = env
        .iter()
        .map(|e| {
            let key = normalize_key(&e.key);
            if key != e.key && !key.is_empty() {
                names.entry(key.clone()).or_insert_with(|| e.key.clone());
                RawEnv { key, ..e.clone() }
            } else {
                e.clone()
            }
        })
        .collect();
    (rows, names)
}

/// A key as the app's env writes it.
fn written(key: &str, names: &HashMap<String, String>) -> String {
    names.get(key).cloned().unwrap_or_else(|| key.to_string())
}

/// `env OPENSEARCH_HOST (configmap/x:y)` -> `env opensearch.host (configmap/x:y)`.
fn written_from(from: &str, names: &HashMap<String, String>) -> String {
    let Some(rest) = from.strip_prefix("env ") else { return from.to_string() };
    let end = rest.find([' ', ',']).unwrap_or(rest.len());
    format!("env {}{}", written(&rest[..end], names), &rest[end..])
}

fn written_opt(v: &mut Option<String>, f: impl Fn(&str) -> String) {
    if let Some(x) = v.as_mut() {
        *x = f(x);
    }
}

/// `A_B_C`, `A_B`, `A`.
fn prefix_chain(prefix: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut p = prefix.trim_end_matches('_');
    while !p.is_empty() {
        out.push(p);
        match p.rsplit_once('_') {
            Some((head, _)) => p = head,
            None => break,
        }
    }
    out
}

/// The first `<P>_<SUFFIX>` or `<P><SUFFIX>` with a value, P from `prefix` and its shorter prefixes.
fn sibling<'a>(env: &'a [RawEnv], prefix: &str, suffixes: &[&str]) -> Option<&'a RawEnv> {
    for p in prefix_chain(prefix) {
        for suf in suffixes {
            if let Some(e) = get(env, &format!("{p}_{suf}")).or_else(|| get(env, &format!("{p}{suf}"))) {
                return Some(e);
            }
        }
    }
    None
}

fn truthy(v: &str) -> bool {
    matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on" | "y" | "enabled" | "required" | "require")
}

fn segments(key: &str) -> Vec<&str> {
    key.split(['_', '.', '-']).filter(|s| !s.is_empty()).collect()
}

const USER_KEYS: [&str; 4] = ["USERNAME", "USER", "USER_NAME", "LOGIN"];
const PASSWORD_KEYS: [&str; 4] = ["PASSWORD", "PASS", "PWD", "PASSWD"];

// ───────────────────────── SQL ─────────────────────────

/// Segments that make a key prefix a database's.
const DB_WORDS: [&str; 14] = ["DB", "DATABASE", "DATASOURCE", "POSTGRES", "POSTGRESQL", "PG", "PSQL", "MYSQL", "MARIADB", "RDS", "AURORA", "SQL", "JDBC", "DSN"];
/// Words that make a key prefix another kind of store's, whatever its port.
const NOT_SQL: [&str; 22] = [
    "MONGO", "REDIS", "INFLUX", "CLICKHOUSE", "CASSANDRA", "NEO4J", "COUCH", "ELASTIC", "OPENSEARCH", "DYNAMO", "MSSQL", "SQLSERVER", "ORACLE", "MEMCACHE",
    "KAFKA", "RABBIT", "AMQP", "SMTP", "LDAP", "VALKEY", "ETCD", "NATS",
];
const HOST_SUFFIXES: [&str; 6] = ["HOSTNAME", "HOST", "ENDPOINT", "SERVER", "ADDRESS", "ADDR"];

fn db_ish(key: &str) -> bool {
    let up = key.to_ascii_uppercase();
    segments(&up).iter().any(|s| DB_WORDS.contains(s) || s.ends_with("DB") || s.contains("POSTGRES") || s.contains("MYSQL") || s.contains("MARIA"))
        || up.starts_with("PG")
        || up.contains("CONNECTIONSTRING")
        || up.contains("CONNECTION_STRING")
}

fn not_sql(key: &str) -> bool {
    let up = key.to_ascii_uppercase();
    NOT_SQL.iter().any(|w| up.contains(w))
}

/// The engine some text names (`postgres`, `pgsql`, `aurora-mysql`, `mariadb`, a `PG` prefix).
fn engine_named(text: &str) -> Option<DbEngine> {
    let t = text.to_ascii_lowercase();
    if t.contains("postgres") || t.contains("pgsql") || t.contains("psql") || t.contains("npgsql") || segments(&t).contains(&"pg") || (t.starts_with("pg") && !t.contains('.')) {
        return Some(DbEngine::Postgres);
    }
    if t.contains("mysql") || t.contains("maria") {
        return Some(DbEngine::Mysql);
    }
    None
}

fn engine_of_port(port: Option<u16>) -> Option<DbEngine> {
    match port {
        Some(5432) => Some(DbEngine::Postgres),
        Some(3306) => Some(DbEngine::Mysql),
        _ => None,
    }
}

/// A database server's own env (it configures the server, it names no endpoint).
pub fn is_sql_server_env(env: &[RawEnv]) -> bool {
    const SERVER: [&str; 7] = ["PGDATA", "MYSQL_ROOT_PASSWORD", "MARIADB_ROOT_PASSWORD", "MYSQL_ALLOW_EMPTY_PASSWORD", "MARIADB_ALLOW_EMPTY_ROOT_PASSWORD", "MYSQL_RANDOM_ROOT_PASSWORD", "POSTGRESQL_POSTGRES_PASSWORD"];
    const CLIENT_HOSTS: [&str; 4] = ["POSTGRES_HOST", "POSTGRESQL_HOST", "MYSQL_HOST", "MARIADB_HOST"];
    SERVER.iter().any(|k| has(env, k))
        || (["POSTGRES_PASSWORD", "POSTGRESQL_PASSWORD", "MYSQL_PASSWORD", "MARIADB_PASSWORD"].iter().any(|k| has(env, k)) && !CLIENT_HOSTS.iter().any(|k| has(env, k)))
}

/// A connection string some env key holds, as (engine, url); the key decides the less distinct forms.
fn sql_value(key: &str, v: &str) -> Option<(DbEngine, ParsedUrl)> {
    if let Some(u) = parse_url(v) {
        let engine = engine_of_scheme(&u.scheme)?;
        return Some((engine, u));
    }
    if let Some(u) = parse_go_dsn(v) {
        return Some((DbEngine::Mysql, u));
    }
    if !db_ish(key) || not_sql(key) {
        return None;
    }
    if let Some(kv) = parse_conninfo(v).filter(|_| !v.contains(';')) {
        let g = |k: &str| kv.iter().find(|(x, _)| x == k).map(|(_, v)| v.clone());
        let host = g("host").or_else(|| g("hostaddr"))?;
        let mut u = ParsedUrl { scheme: "postgresql".into(), user: g("user"), password: g("password"), ..Default::default() };
        let port = g("port").map(|p| p.parse().ok()).unwrap_or(None);
        u.hosts = host.split(',').next().map(|h| vec![(h.trim().to_string(), port)]).unwrap_or_default();
        u.path = g("dbname").map(|d| format!("/{}", d.replace('%', "%25").replace('/', "%2F"))).unwrap_or_default();
        u.params = kv.into_iter().filter(|(k, _)| k == "sslmode").collect();
        return Some((DbEngine::Postgres, u));
    }
    if let Some(kv) = parse_ado(v) {
        let g = |ks: &[&str]| ks.iter().find_map(|k| kv.iter().find(|(x, _)| x == k)).map(|(_, v)| v.clone()).filter(|v| !v.is_empty());
        let host = g(&["host", "server", "datasource", "address", "addr"])?;
        let first_host = host.split(',').next().unwrap_or_default().trim().to_string();
        let (h, p) = parse_host_port(&first_host)?;
        let port = g(&["port"]).and_then(|p| p.parse().ok()).or(p);
        let engine = engine_named(key).or_else(|| engine_of_port(port)).or_else(|| engine_named(&h))?;
        let mut u = ParsedUrl {
            scheme: if engine == DbEngine::Postgres { "postgresql".into() } else { "mysql".into() },
            user: g(&["username", "userid", "user", "uid"]),
            password: g(&["password", "pwd"]),
            hosts: vec![(h, port)],
            ..Default::default()
        };
        u.path = g(&["database", "initialcatalog", "dbname"]).map(|d| format!("/{}", d.replace('%', "%25").replace('/', "%2F"))).unwrap_or_default();
        u.params = kv.into_iter().filter(|(k, _)| k == "sslmode").collect();
        return Some((engine, u));
    }
    None
}

/// `KEY` without its last `_SEGMENT` (`SPRING_DATASOURCE_URL` -> `SPRING_DATASOURCE`).
fn url_prefix(key: &str) -> &str {
    key.rsplit_once('_').map_or("", |(p, _)| p)
}

fn iam_param(u: &ParsedUrl) -> bool {
    u.param("wrapperPlugins").is_some_and(|p| p.to_ascii_lowercase().contains("iam"))
        || u.param("authenticationPlugins").is_some_and(|p| p.to_ascii_lowercase().contains("iam"))
        || ["iam", "useIAM", "iamAuth", "aws_iam_auth"].iter().any(|k| u.param(k).is_some_and(truthy))
}

fn iam_sibling(env: &[RawEnv], prefix: &str) -> bool {
    sibling(env, prefix, &["IAM_AUTH", "USE_IAM", "IAM", "IAM_AUTHENTICATION", "USE_IAM_AUTH"]).is_some_and(|e| truthy(&value(e)))
}

fn generic_fallback(engine: DbEngine) -> &'static [&'static str] {
    match engine {
        DbEngine::Postgres => &["PG", "POSTGRES", "POSTGRESQL", "DB", "DATABASE"],
        DbEngine::Mysql => &["MYSQL", "MARIADB", "DB", "DATABASE"],
    }
}

/// The user and password of an endpoint from keys next to `prefix`, then from the engine's usual keys.
fn fill_credentials(ep: &mut SqlEndpoint, env: &[RawEnv], prefix: &str) {
    let mut prefixes = vec![prefix.to_string()];
    if ep.user.is_none() && ep.password.is_none() {
        prefixes.extend(generic_fallback(ep.engine).iter().map(|p| p.to_string()));
    }
    for p in prefixes.iter().filter(|p| !p.is_empty()) {
        if ep.user.is_none()
            && let Some(u) = sibling(env, p, &USER_KEYS)
        {
            ep.user = Some(value(u));
            ep.user_from = Some(origin(u));
            ep.keys.push(u.key.clone());
        }
        if ep.password.is_none()
            && let Some(pw) = sibling(env, p, &PASSWORD_KEYS)
        {
            ep.password = pw.value.clone();
            ep.password_key = Some(pw.key.clone());
            ep.password_from = Some(origin(pw));
            ep.keys.push(pw.key.clone());
        }
    }
    if ep.user.is_none() {
        let found = ep.password_key.clone();
        for p in prefixes.iter().filter(|p| !p.is_empty()) {
            for o in other_passwords(env, p, found.as_deref()) {
                if !ep.other_passwords.iter().any(|x| x.key == o.key) {
                    ep.other_passwords.push(o);
                }
            }
        }
    }
}

fn from_url(env: &[RawEnv], row: &RawEnv, engine: DbEngine, u: ParsedUrl) -> Option<SqlEndpoint> {
    // libpq: an empty host may come as ?host= (a socket directory when it starts with '/')
    let (host, port) = match u.hosts.first().filter(|(h, _)| !h.is_empty()) {
        Some((h, p)) => (h.clone(), *p),
        None => (u.param("host")?.split(',').next()?.to_string(), u.param("port").and_then(|p| p.parse().ok())),
    };
    if !valid_host(&host) {
        return None;
    }
    let port = port.or_else(|| u.param("port").and_then(|p| p.parse().ok())).unwrap_or(default_port(engine));
    let database = u.first_segment().or_else(|| u.param("dbname").or_else(|| u.param("database")).map(str::to_string)).filter(|d| !d.is_empty());
    let user = u.user.clone().or_else(|| u.param("user").or_else(|| u.param("username")).map(str::to_string)).filter(|u| !u.is_empty());
    let password = u.password.clone().or_else(|| u.param("password").map(str::to_string));
    let ssl_mode = ["sslmode", "ssl-mode", "sslMode", "useSSL", "ssl", "tls", "requireSSL"].iter().find_map(|k| u.param(k)).map(str::to_string);
    let iam_auth = iam_param(&u) || iam_sibling(env, url_prefix(&row.key));
    let mut ep = SqlEndpoint {
        engine,
        provider: classify(&host),
        host: host.to_ascii_lowercase(),
        port,
        database,
        user_from: user.as_ref().map(|_| origin(row)),
        user,
        password_key: password.as_ref().map(|_| row.key.clone()),
        password_from: password.as_ref().map(|_| format!("{}, in the URL", origin(row))),
        password,
        keys: vec![row.key.clone()],
        ssl_mode,
        iam_auth,
        engine_guessed: false,
        other_passwords: vec![],
    };
    fill_credentials(&mut ep, env, url_prefix(&row.key));
    Some(ep)
}

/// Words after a host key that say which endpoint of a cluster it is: `DB_CLUSTER_ENDPOINT_READ_WRITE`,
/// `DB_HOST_RO`, `DATABASE_ENDPOINT_WRITER`.
const ROLE_WORDS: [&str; 16] = ["READ", "WRITE", "RW", "RO", "READONLY", "READWRITE", "WRITER", "READER", "PRIMARY", "REPLICA", "MASTER", "SLAVE", "MAIN", "ONLY", "DEFAULT", "CLUSTER"];

/// The prefix of a host key (`DB_HOST` -> `DB`, `PGHOST` -> `PG`, `ORDERS_DB_ENDPOINT` -> `ORDERS_DB`,
/// `DB_CLUSTER_ENDPOINT_READ_WRITE` -> `DB_CLUSTER`).
fn host_prefix(key: &str) -> Option<&str> {
    let mut k = key;
    while let Some((head, last)) = k.rsplit_once('_') {
        if !ROLE_WORDS.contains(&last) {
            break;
        }
        k = head;
    }
    HOST_SUFFIXES.iter().find_map(|suf| k.strip_suffix(suf)).map(|p| p.trim_end_matches('_')).filter(|p| !p.is_empty())
}

/// Keys whose value names the engine of the app's database: a JDBC driver class, a Hibernate
/// dialect, `DB_ENGINE=aurora-postgresql`.
const ENGINE_HINT_WORDS: [&str; 7] = ["DRIVER", "DIALECT", "PLATFORM", "ENGINE", "VENDOR", "ADAPTER", "PROVIDER"];

/// The engine the rest of the env names, when every hint agrees (`SPRING_DATASOURCE_DRIVER_CLASS_NAME=
/// org.postgresql.Driver`, `HIBERNATE_DIALECT=...MySQLDialect`, `FLYWAY_URL=jdbc:postgresql:...`).
fn engine_hint(env: &[RawEnv]) -> Option<DbEngine> {
    let mut found = None;
    for e in env {
        if not_sql(&e.key) {
            continue;
        }
        let segs = segments(&e.key);
        let hint_key = segs.iter().any(|s| ENGINE_HINT_WORDS.contains(s)) && (db_ish(&e.key) || segs.iter().any(|s| ["JPA", "HIBERNATE", "FLYWAY", "LIQUIBASE", "SPRING", "R2DBC", "SQLALCHEMY", "PRISMA", "TYPEORM", "SEQUELIZE", "KNEX", "GORM"].contains(s)));
        let v = value(e);
        let engine = if hint_key {
            engine_named(&v)
        } else if v.starts_with("jdbc:") || v.starts_with("r2dbc:") {
            engine_named(v.split("//").next().unwrap_or_default())
        } else {
            None
        };
        match (found, engine) {
            (_, None) => {}
            (None, Some(x)) => found = Some(x),
            (Some(a), Some(b)) if a != b => return None,
            _ => {}
        }
    }
    found
}

/// With no user in the env, every password next to the endpoint's prefix but the one already found.
fn other_passwords(env: &[RawEnv], prefix: &str, found: Option<&str>) -> Vec<EnvPassword> {
    let mut out: Vec<EnvPassword> = Vec::new();
    for p in prefix_chain(prefix) {
        for e in env {
            let Some(rest) = e.key.strip_prefix(p).and_then(|r| r.strip_prefix('_')) else { continue };
            let last = rest.rsplit('_').next().unwrap_or_default();
            if !PASSWORD_KEYS.contains(&last) || Some(e.key.as_str()) == found || not_sql(&e.key) || e.value.as_deref().is_none_or(|v| v.trim().is_empty()) {
                continue;
            }
            if !out.iter().any(|x| x.key == e.key) {
                out.push(EnvPassword { key: e.key.clone(), from: origin(e), value: e.value.clone() });
            }
        }
    }
    out
}

fn from_split(env: &[RawEnv], row: &RawEnv) -> Option<SqlEndpoint> {
    let prefix = host_prefix(&row.key)?;
    if not_sql(prefix) {
        return None;
    }
    let v = value(row);
    if v.contains("://") || v.starts_with('/') || v.contains(char::is_whitespace) {
        return None;
    }
    let (host, inline_port) = parse_host_port(v.split(',').next().unwrap_or_default())?;
    if !valid_host(&host) {
        return None;
    }
    let provider = classify(&host);
    if !db_ish(prefix) && !matches!(provider, Provider::AwsAurora { .. } | Provider::AwsAuroraReader { .. } | Provider::AwsRds { .. } | Provider::AwsRdsProxy { .. }) {
        return None;
    }
    let port_row = sibling(env, prefix, &["PORT"]);
    let port = inline_port.or_else(|| port_row.and_then(|p| value(p).parse().ok()));
    let engine_row = sibling(env, prefix, &["ENGINE", "DIALECT", "TYPE", "DRIVER", "CONNECTION", "VENDOR", "KIND", "PLATFORM", "ADAPTER"]);
    let named = engine_named(prefix).or_else(|| engine_row.and_then(|e| engine_named(&value(e)))).or_else(|| engine_of_port(port)).or_else(|| engine_named(&host)).or_else(|| engine_hint(env));
    // nothing names it: an RDS / Aurora endpoint on its default port is Postgres or MySQL (RDS
    // also runs Oracle and SQL Server, on other ports): Postgres until the server says which
    // (database.rs reads its greeting). Any other host is skipped, as before.
    let rds = matches!(provider, Provider::AwsAurora { .. } | Provider::AwsAuroraReader { .. } | Provider::AwsRds { .. } | Provider::AwsRdsProxy { .. });
    let (engine, engine_guessed) = match named {
        Some(e) => (e, false),
        None if rds && port.is_none() => (DbEngine::Postgres, true),
        None => return None,
    };
    let mut keys = vec![row.key.clone()];
    keys.extend(port_row.map(|p| p.key.clone()));
    let db_row = sibling(env, prefix, &["NAME", "DATABASE", "DB", "DBNAME", "DB_NAME", "DATABASE_NAME"]).filter(|d| d.key != row.key);
    keys.extend(db_row.map(|d| d.key.clone()));
    let ssl_mode = sibling(env, prefix, &["SSLMODE", "SSL_MODE", "SSL"]).map(|e| {
        keys.push(e.key.clone());
        value(e)
    });
    let mut ep = SqlEndpoint {
        engine,
        host: host.to_ascii_lowercase(),
        port: port.unwrap_or(default_port(engine)),
        database: db_row.map(value).filter(|d| !d.is_empty() && !d.contains("://")),
        user: None,
        user_from: None,
        password_key: None,
        password_from: None,
        keys,
        provider,
        ssl_mode,
        iam_auth: iam_sibling(env, prefix),
        engine_guessed,
        other_passwords: vec![],
        password: None,
    };
    fill_credentials(&mut ep, env, prefix);
    Some(ep)
}

fn merge_sql(out: &mut Vec<SqlEndpoint>, ep: SqlEndpoint) {
    if let Some(x) = out.iter_mut().find(|x| (x.engine == ep.engine || x.engine_guessed || ep.engine_guessed) && x.host == ep.host && x.port == ep.port && (x.database == ep.database || x.database.is_none() || ep.database.is_none())) {
        for k in ep.keys {
            if !x.keys.contains(&k) {
                x.keys.push(k);
            }
        }
        if x.database.is_none() {
            x.database = ep.database;
        }
        if x.password.is_none() && ep.password.is_some() {
            (x.password, x.password_key, x.password_from) = (ep.password, ep.password_key, ep.password_from);
        }
        if x.user.is_none() && ep.user.is_some() {
            (x.user, x.user_from) = (ep.user, ep.user_from);
        }
        x.ssl_mode = x.ssl_mode.take().or(ep.ssl_mode);
        x.iam_auth |= ep.iam_auth;
        if x.engine_guessed && !ep.engine_guessed {
            (x.engine, x.engine_guessed) = (ep.engine, false);
        }
        for o in ep.other_passwords {
            if !x.other_passwords.iter().any(|y| y.key == o.key) && x.password_key.as_ref() != Some(&o.key) {
                x.other_passwords.push(o);
            }
        }
        return;
    }
    out.push(ep);
}

/// The SQL databases a container's env connects to: URLs first, then split keys, in env order;
/// the same server named twice is one endpoint. Names are read in any form (`DB_HOST`,
/// `db.host`, `dbHost`); the endpoints name the keys as the env writes them.
pub fn sql_endpoints(env: &[RawEnv]) -> Vec<SqlEndpoint> {
    let (rows, names) = normalized(env);
    let mut out = sql_endpoints_of(&rows);
    if !names.is_empty() {
        for ep in &mut out {
            ep.keys = ep.keys.iter().map(|k| written(k, &names)).collect();
            written_opt(&mut ep.password_key, |k| written(k, &names));
            written_opt(&mut ep.password_from, |f| written_from(f, &names));
            written_opt(&mut ep.user_from, |f| written_from(f, &names));
            for o in &mut ep.other_passwords {
                o.key = written(&o.key, &names);
                o.from = written_from(&o.from, &names);
            }
        }
    }
    out
}

fn sql_endpoints_of(env: &[RawEnv]) -> Vec<SqlEndpoint> {
    let mut out = Vec::new();
    for row in env {
        let Some(v) = row.value.as_deref().filter(|v| !v.trim().is_empty()) else { continue };
        if let Some(ep) = sql_value(&row.key, v).and_then(|(engine, u)| from_url(env, row, engine, u)) {
            merge_sql(&mut out, ep);
        }
    }
    for row in env.iter().filter(|e| e.value.as_deref().is_some_and(|v| !v.trim().is_empty())) {
        if let Some(ep) = from_split(env, row) {
            merge_sql(&mut out, ep);
        }
    }
    if is_sql_server_env(env) {
        out.retain(|e| e.provider != Provider::Loopback);
    }
    out
}

// ───────────────────────── search ─────────────────────────

const SEARCH_SUFFIXES: [&str; 16] = [
    "CLUSTER_NODES", "ENDPOINTS", "ENDPOINT", "ADDRESSES", "ADDRESS", "HOSTNAME", "SERVERS", "SERVER", "NODES", "HOSTS", "HOST", "URLS", "URIS", "URL", "URI", "NODE",
];
const NOT_SEARCH: [&str; 6] = ["APM", "KIBANA", "DASHBOARDS", "LOGSTASH", "JAVA", "CLOUD"];

/// The flavor a key is written for (`OPENSEARCH_URL`, `SPRING_ELASTICSEARCH_URIS`, `ES_HOST`).
fn search_flavor_of_key(key: &str) -> Option<SearchFlavor> {
    let up = key.to_ascii_uppercase();
    let segs = segments(&up);
    if segs.iter().any(|s| NOT_SEARCH.contains(s)) {
        return None;
    }
    if up.contains("OPENSEARCH") || segs.contains(&"AOSS") {
        Some(SearchFlavor::OpenSearch)
    } else if up.contains("ELASTIC") || segs.contains(&"ES") {
        Some(SearchFlavor::Elasticsearch)
    } else {
        None
    }
}

/// The prefix of a search key and whether its suffix names a host only (no scheme).
fn search_prefix(key: &str) -> Option<&str> {
    SEARCH_SUFFIXES.iter().find_map(|suf| key.strip_suffix(suf)).map(|p| p.trim_end_matches('_'))
}

/// The first item of `http://a:9200,http://b:9200`, `["https://a"]` or `a:9200 b:9200`.
fn first_item(v: &str) -> &str {
    v.trim().trim_start_matches('[').split([',', ' ', ';']).map(|s| s.trim().trim_matches(['"', '\'', '[', ']'])).find(|s| !s.is_empty()).unwrap_or_default()
}

/// A search server's own env.
pub fn is_search_server_env(env: &[RawEnv]) -> bool {
    const SERVER: [&str; 8] =
        ["discovery.type", "cluster.name", "node.name", "OPENSEARCH_JAVA_OPTS", "ES_JAVA_OPTS", "OPENSEARCH_INITIAL_ADMIN_PASSWORD", "DISABLE_SECURITY_PLUGIN", "cluster.initial_master_nodes"];
    SERVER.iter().any(|k| has(env, k))
}

fn search_from_row(env: &[RawEnv], row: &RawEnv) -> Option<SearchEndpoint> {
    let v = value(row);
    let item = first_item(&v);
    let key_flavor = search_flavor_of_key(&row.key);
    let prefix = search_prefix(&row.key);
    let (scheme, host, port, path, user, password) = if item.contains("://") {
        let u = parse_url(item)?;
        if u.scheme != "http" && u.scheme != "https" {
            return None;
        }
        let (h, p) = u.hosts.first()?.clone();
        (Some(u.scheme.clone()), h, p, u.path.trim_end_matches('/').to_string(), u.user.clone(), u.password.clone())
    } else {
        // a bare host only under a host-like key of a search flavor
        prefix?;
        key_flavor?;
        let (h, p) = parse_host_port(item)?;
        (None, h, p, String::new(), None, None)
    };
    if !valid_host(&host) {
        return None;
    }
    let provider = classify(&host);
    let aws = matches!(provider, Provider::AwsOpenSearch { .. } | Provider::AwsOpenSearchServerless { .. });
    let flavor = match key_flavor {
        Some(f) if prefix.is_some() => f,
        _ if aws => SearchFlavor::OpenSearch,
        _ => return None,
    };
    let prefix = prefix.unwrap_or_else(|| url_prefix(&row.key));
    let mut keys = vec![row.key.clone()];
    let port_row = sibling(env, prefix, &["PORT"]).filter(|_| port.is_none());
    let port = port.or_else(|| port_row.and_then(|p| value(p).parse().ok()));
    keys.extend(port_row.map(|p| p.key.clone()));
    let scheme_row = sibling(env, prefix, &["SCHEME", "PROTOCOL"]).filter(|_| scheme.is_none());
    let ssl_row = sibling(env, prefix, &["SSL", "USE_SSL", "TLS", "HTTPS", "SSL_ENABLED", "USE_HTTPS"]).filter(|_| scheme.is_none());
    let (scheme, scheme_guessed) = match (scheme, scheme_row.map(value), ssl_row.map(value)) {
        (Some(s), _, _) => (s, false),
        (None, Some(s), _) if matches!(s.to_ascii_lowercase().as_str(), "http" | "https") => (s.to_ascii_lowercase(), false),
        (None, _, Some(t)) => ((if truthy(&t) { "https" } else { "http" }).to_string(), false),
        _ => ((if aws || port == Some(443) { "https" } else { "http" }).to_string(), true),
    };
    keys.extend(scheme_row.or(ssl_row).map(|r| r.key.clone()).filter(|_| !scheme_guessed));
    if port == Some(9300) {
        // the transport protocol, not REST
        return None;
    }
    let port = port.unwrap_or(if scheme == "https" && aws { 443 } else if aws { 80 } else { 9200 });
    let mut ep = SearchEndpoint {
        flavor,
        scheme,
        scheme_guessed,
        host: host.to_ascii_lowercase(),
        port,
        path,
        user_from: user.as_ref().map(|_| origin(row)),
        user,
        password_key: password.as_ref().map(|_| row.key.clone()),
        password_from: password.as_ref().map(|_| format!("{}, in the URL", origin(row))),
        password,
        api_key_from: None,
        api_key: None,
        keys,
        provider,
    };
    let mut prefixes = vec![prefix];
    prefixes.extend(["OPENSEARCH", "ELASTICSEARCH", "ELASTIC", "ES"]);
    for p in prefixes.into_iter().filter(|p| !p.is_empty()) {
        if ep.user.is_none()
            && let Some(u) = sibling(env, p, &USER_KEYS)
        {
            ep.user = Some(value(u));
            ep.user_from = Some(origin(u));
            ep.keys.push(u.key.clone());
        }
        if ep.password.is_none()
            && let Some(pw) = sibling(env, p, &PASSWORD_KEYS)
        {
            ep.password = pw.value.clone();
            ep.password_key = Some(pw.key.clone());
            ep.password_from = Some(origin(pw));
            ep.keys.push(pw.key.clone());
        }
        if ep.api_key.is_none()
            && let Some(k) = sibling(env, p, &["API_KEY", "APIKEY"])
        {
            ep.api_key = k.value.clone();
            ep.api_key_from = Some(origin(k));
            ep.keys.push(k.key.clone());
        }
    }
    Some(ep)
}

/// The OpenSearch / Elasticsearch clusters a container's env connects to, in env order. Names are
/// read in any form (`OPENSEARCH_HOST`, `opensearch.host`, `spring.elasticsearch.uris`); the
/// endpoints name the keys as the env writes them.
pub fn search_endpoints(env: &[RawEnv]) -> Vec<SearchEndpoint> {
    let (rows, names) = normalized(env);
    let mut out = search_endpoints_of(&rows);
    if is_search_server_env(env) {
        out.retain(|e| e.provider != Provider::Loopback);
    }
    if !names.is_empty() {
        for ep in &mut out {
            ep.keys = ep.keys.iter().map(|k| written(k, &names)).collect();
            written_opt(&mut ep.password_key, |k| written(k, &names));
            written_opt(&mut ep.password_from, |f| written_from(f, &names));
            written_opt(&mut ep.user_from, |f| written_from(f, &names));
            written_opt(&mut ep.api_key_from, |f| written_from(f, &names));
        }
    }
    out
}

fn search_endpoints_of(env: &[RawEnv]) -> Vec<SearchEndpoint> {
    let mut out: Vec<SearchEndpoint> = Vec::new();
    for row in env.iter().filter(|e| e.value.as_deref().is_some_and(|v| !v.trim().is_empty())) {
        let Some(ep) = search_from_row(env, row) else { continue };
        match out.iter_mut().find(|x| x.host == ep.host && x.port == ep.port && x.path == ep.path) {
            Some(x) => {
                x.keys.extend(ep.keys.into_iter().filter(|k| !x.keys.contains(k)).collect::<Vec<_>>());
                if x.scheme_guessed && !ep.scheme_guessed {
                    (x.scheme, x.scheme_guessed) = (ep.scheme, false);
                }
                if x.password.is_none() && ep.password.is_some() {
                    (x.user, x.user_from, x.password, x.password_key, x.password_from) = (ep.user, ep.user_from, ep.password, ep.password_key, ep.password_from);
                }
            }
            None => out.push(ep),
        }
    }
    out
}

// ───────────────────────── search pods ─────────────────────────

fn arr(v: Option<&Json>) -> &[Json] {
    v.and_then(Json::as_array).map(Vec::as_slice).unwrap_or_default()
}

/// The search server a container image runs, or `None` (also for dashboards, exporters, operators).
pub fn search_flavor_of_image(image: &str) -> Option<SearchFlavor> {
    let image = image.to_ascii_lowercase();
    let no_digest = image.split('@').next().unwrap_or_default();
    let path = match no_digest.rsplit_once(':') {
        Some((p, tag)) if !tag.contains('/') => p,
        _ => no_digest,
    };
    let name = path.rsplit('/').next().unwrap_or_default();
    const TOOLS: [&str; 9] = ["dashboards", "exporter", "operator", "kibana", "curator", "prepper", "logstash", "beat", "agent"];
    if TOOLS.iter().any(|t| name.contains(t)) {
        return None;
    }
    if name.contains("opensearch") {
        Some(SearchFlavor::OpenSearch)
    } else if name.contains("elasticsearch") {
        Some(SearchFlavor::Elasticsearch)
    } else {
        None
    }
}

/// The container that runs a search server: (container name, image, flavor, REST port), by image,
/// else by a container port 9200.
pub fn detect_search_container(spec: &Json) -> Option<(String, String, SearchFlavor, u16)> {
    let s = |c: &Json, k: &str| c.get(k).and_then(Json::as_str).map(str::to_string);
    let rest_port = |c: &Json| {
        let ports = arr(c.get("ports"));
        let number = |p: &Json| p.get("containerPort").and_then(Json::as_u64).and_then(|n| u16::try_from(n).ok());
        if ports.iter().any(|p| number(p) == Some(9200)) {
            return 9200;
        }
        ports.iter().find(|p| p.get("name").and_then(Json::as_str).is_some_and(|n| matches!(n, "http" | "rest" | "https"))).and_then(number).unwrap_or(9200)
    };
    let cs = arr(spec.get("containers"));
    for c in cs {
        if let Some(f) = c.get("image").and_then(Json::as_str).and_then(search_flavor_of_image) {
            return Some((s(c, "name")?, s(c, "image").unwrap_or_default(), f, rest_port(c)));
        }
    }
    for c in cs {
        if arr(c.get("ports")).iter().any(|p| p.get("containerPort").and_then(Json::as_u64) == Some(9200)) {
            let image = s(c, "image").unwrap_or_default();
            let flavor = if image.contains("elastic") { SearchFlavor::Elasticsearch } else { SearchFlavor::OpenSearch };
            return Some((s(c, "name")?, image, flavor, 9200));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::EnvSource;
    use serde_json::json;

    fn env(pairs: &[(&str, &str)]) -> Vec<RawEnv> {
        pairs.iter().map(|(k, v)| RawEnv { key: k.to_string(), source: EnvSource::Literal, from: None, value: Some(v.to_string()) }).collect()
    }

    fn region(r: &str) -> String {
        r.to_string()
    }

    #[test]
    fn normalizes_key_forms() {
        for (k, want) in [
            ("opensearch.host", "OPENSEARCH_HOST"),
            ("opensearch.indexPrefix", "OPENSEARCH_INDEX_PREFIX"),
            ("spring.datasource.url", "SPRING_DATASOURCE_URL"),
            ("spring.elasticsearch.uris", "SPRING_ELASTICSEARCH_URIS"),
            ("db-host", "DB_HOST"),
            ("dbHost", "DB_HOST"),
            ("DB_CLUSTER_ENDPOINT_READ_WRITE", "DB_CLUSTER_ENDPOINT_READ_WRITE"),
            ("PGHOST", "PGHOST"),
            ("s3Bucket", "S3_BUCKET"),
            ("__weird..key__", "WEIRD_KEY"),
        ] {
            assert_eq!(normalize_key(k), want, "{k}");
        }
    }

    /// An Aurora endpoint under a plain key, from a ConfigMap; no engine named, no user, two passwords.
    #[test]
    fn aurora_cluster_endpoint_without_engine_or_user() {
        let rows = vec![
            RawEnv { key: "DD_LOG_FORMAT_JSON".into(), source: EnvSource::Literal, from: None, value: Some("true".into()) },
            RawEnv {
                key: "DB_CLUSTER_ENDPOINT_READ_WRITE".into(),
                source: EnvSource::ConfigMap,
                from: Some("configmap/app-config:db-endpoint".into()),
                value: Some("orders.cluster-c9akciq32.eu-north-1.rds.amazonaws.com".into()),
            },
            RawEnv { key: "SPRING_PROFILES_ACTIVE".into(), source: EnvSource::Literal, from: None, value: Some("prod".into()) },
            RawEnv { key: "KAFKA_BOOTSTRAP_SERVERS".into(), source: EnvSource::ConfigMap, from: None, value: Some("kafka.example.com:9092".into()) },
            RawEnv { key: "KAFKA_USER".into(), source: EnvSource::Secret, from: None, value: Some("kafka".into()) },
            RawEnv { key: "KAFKA_PASSWORD".into(), source: EnvSource::Secret, from: None, value: Some("kpw".into()) },
            RawEnv { key: "DB_PASSWORD".into(), source: EnvSource::Secret, from: Some("secret/app-secrets:db-password".into()), value: Some("apppw".into()) },
            RawEnv { key: "DB_ADMIN_PASSWORD".into(), source: EnvSource::Secret, from: Some("secret/app-secrets:db-admin-password".into()), value: Some("adminpw".into()) },
            RawEnv { key: "OAUTH_CLIENT_ID".into(), source: EnvSource::Secret, from: None, value: Some("id".into()) },
        ];
        let eps = sql_endpoints(&rows);
        assert_eq!(eps.len(), 1, "{eps:?}");
        let ep = &eps[0];
        assert_eq!(ep.host, "orders.cluster-c9akciq32.eu-north-1.rds.amazonaws.com");
        assert_eq!(ep.provider, Provider::AwsAurora { region: region("eu-north-1") });
        assert_eq!((ep.engine, ep.engine_guessed, ep.port), (DbEngine::Postgres, true, 5432));
        assert_eq!(ep.user, None);
        assert_eq!(ep.password.as_deref(), Some("apppw"));
        assert_eq!(ep.password_from.as_deref(), Some("env DB_PASSWORD (secret/app-secrets:db-password)"));
        assert_eq!(ep.other_passwords.iter().map(|o| (o.key.as_str(), o.value.as_deref())).collect::<Vec<_>>(), vec![("DB_ADMIN_PASSWORD", Some("adminpw"))]);
        assert_eq!(ep.keys[0], "DB_CLUSTER_ENDPOINT_READ_WRITE");
        // passwords never serialize
        let json = serde_json::to_string(ep).unwrap();
        assert!(!json.contains("apppw") && !json.contains("adminpw"), "{json}");
        // nothing from Kafka
        assert!(!ep.keys.iter().any(|k| k.starts_with("KAFKA")));
    }

    #[test]
    fn role_words_after_host_keys() {
        for k in ["DB_CLUSTER_ENDPOINT_READ_WRITE", "DB_ENDPOINT_RW", "DB_HOST_RO", "DATABASE_ENDPOINT_WRITER", "DB_CLUSTER_ENDPOINT_READ_ONLY", "DB_WRITER_ENDPOINT"] {
            let eps = sql_endpoints(&env(&[(k, "x.cluster-ro-c9.eu-north-1.rds.amazonaws.com")]));
            assert_eq!(eps.len(), 1, "{k}");
        }
        assert_eq!(host_prefix("DB_CLUSTER_ENDPOINT_READ_WRITE"), Some("DB_CLUSTER"));
        assert_eq!(host_prefix("DB_READ_WRITE"), None);
    }

    #[test]
    fn the_engine_from_the_rest_of_the_env() {
        let host = ("DB_CLUSTER_ENDPOINT", "x.cluster-c9.eu-north-1.rds.amazonaws.com");
        for (k, v, want) in [
            ("SPRING_DATASOURCE_DRIVER_CLASS_NAME", "org.postgresql.Driver", DbEngine::Postgres),
            ("spring.datasource.driver-class-name", "com.mysql.cj.jdbc.Driver", DbEngine::Mysql),
            ("SPRING_JPA_DATABASE_PLATFORM", "org.hibernate.dialect.PostgreSQLDialect", DbEngine::Postgres),
            ("HIBERNATE_DIALECT", "org.hibernate.dialect.MariaDBDialect", DbEngine::Mysql),
            ("DB_ENGINE", "aurora-mysql", DbEngine::Mysql),
        ] {
            let eps = sql_endpoints(&env(&[host, (k, v)]));
            assert_eq!(eps.iter().map(|e| (e.engine, e.engine_guessed)).collect::<Vec<_>>(), vec![(want, false)], "{k}={v}");
        }
        // hints that disagree say nothing
        let eps = sql_endpoints(&env(&[host, ("A_DB_DRIVER", "org.postgresql.Driver"), ("B_DB_DRIVER", "org.mariadb.jdbc.Driver")]));
        assert!(eps[0].engine_guessed);
        // a port says it too
        let eps = sql_endpoints(&env(&[host, ("DB_PORT", "3306")]));
        assert_eq!((eps[0].engine, eps[0].engine_guessed), (DbEngine::Mysql, false));
    }

    #[test]
    fn dotted_spring_keys() {
        let eps = sql_endpoints(&env(&[("spring.datasource.url", "jdbc:postgresql://orders.cluster-c9.eu-west-1.rds.amazonaws.com:5432/orders"), ("spring.datasource.username", "app"), ("spring.datasource.password", "pw")]));
        assert_eq!(eps.len(), 1);
        assert_eq!(eps[0].user.as_deref(), Some("app"));
        assert_eq!(eps[0].user_from.as_deref(), Some("env spring.datasource.username"));
        assert_eq!(eps[0].password_from.as_deref(), Some("env spring.datasource.password"));
        assert_eq!(eps[0].keys, vec!["spring.datasource.url", "spring.datasource.username", "spring.datasource.password"]);
    }

    /// Spring-style lowercase dotted keys from a ConfigMap.
    #[test]
    fn opensearch_dotted_keys() {
        let rows = vec![
            RawEnv { key: "opensearch.indexPrefix".into(), source: EnvSource::Literal, from: None, value: Some("shop.".into()) },
            RawEnv {
                key: "opensearch.host".into(),
                source: EnvSource::ConfigMap,
                from: Some("configmap/app-config:search-host".into()),
                value: Some("vpc-logs-abc123.eu-north-1.es.amazonaws.com".into()),
            },
        ];
        let eps = search_endpoints(&rows);
        assert_eq!(eps.len(), 1, "{eps:?}");
        let ep = &eps[0];
        assert_eq!(ep.host, "vpc-logs-abc123.eu-north-1.es.amazonaws.com");
        assert_eq!((ep.scheme.as_str(), ep.port), ("https", 443));
        assert_eq!(ep.provider, Provider::AwsOpenSearch { region: region("eu-north-1") });
        assert_eq!(ep.keys, vec!["opensearch.host"]);
        assert_eq!(ep.sigv4_service(), Some("es"));
        // with a scheme, a port and a user next to it, in any form
        for rows in [
            env(&[("opensearch.host", "https://search.example.com"), ("opensearch.port", "9243"), ("opensearch.username", "u"), ("opensearch.password", "p")]),
            env(&[("OPENSEARCH_HOST", "search.example.com"), ("OPENSEARCH_PORT", "9243"), ("OPENSEARCH_PROTOCOL", "https"), ("OPENSEARCH_USERNAME", "u"), ("OPENSEARCH_PASSWORD", "p")]),
            env(&[("opensearchHost", "search.example.com"), ("opensearchPort", "9243"), ("opensearchScheme", "https"), ("opensearchUsername", "u"), ("opensearchPassword", "p")]),
            env(&[("spring.opensearch.uris", "https://u:p@search.example.com:9243")]),
        ] {
            let eps = search_endpoints(&rows);
            assert_eq!(eps.iter().map(|e| (e.scheme.as_str(), e.host.as_str(), e.port, e.user.as_deref(), e.password.as_deref())).collect::<Vec<_>>(), vec![("https", "search.example.com", 9243, Some("u"), Some("p"))], "{rows:?}");
        }
    }

    #[test]
    fn classifies_hosts() {
        use Provider::*;
        for (h, want) in [
            ("orders.cluster-c9akciq32.eu-west-1.rds.amazonaws.com", AwsAurora { region: region("eu-west-1") }),
            ("orders.cluster-ro-c9akciq32.eu-west-1.rds.amazonaws.com", AwsAuroraReader { region: region("eu-west-1") }),
            ("orders.cluster-custom-c9akciq32.us-east-2.rds.amazonaws.com", AwsAurora { region: region("us-east-2") }),
            ("ORDERS.CLUSTER-RO-C9.EU-NORTH-1.RDS.AMAZONAWS.COM.", AwsAuroraReader { region: region("eu-north-1") }),
            ("app-proxy.proxy-c9akciq32.eu-west-1.rds.amazonaws.com", AwsRdsProxy { region: region("eu-west-1") }),
            ("ro.endpoint.proxy-c9akciq32.eu-west-1.rds.amazonaws.com", AwsRdsProxy { region: region("eu-west-1") }),
            ("mydb.c9akciq32.us-gov-west-1.rds.amazonaws.com", AwsRds { region: region("us-gov-west-1") }),
            ("mydb.c9akciq32.cn-north-1.rds.amazonaws.com.cn", AwsRds { region: region("cn-north-1") }),
            ("vpc-logs-abc123.eu-west-1.es.amazonaws.com", AwsOpenSearch { region: region("eu-west-1") }),
            ("search-logs-abc123.us-east-1.es.amazonaws.com", AwsOpenSearch { region: region("us-east-1") }),
            ("07tjusf2h91cunochc.us-east-1.aoss.amazonaws.com", AwsOpenSearchServerless { region: region("us-east-1") }),
            ("rds.amazonaws.com", External),
            ("x.notaregion.rds.amazonaws.com", External),
            ("evil.rds.amazonaws.com.attacker.io", External),
            ("postgres", InCluster),
            ("postgres.data", InCluster),
            ("postgres.data.svc", InCluster),
            ("pg-0.pg-hl.data.svc.cluster.local", InCluster),
            ("db.example.com", External),
            ("db.corp.internal", External),
            ("localhost", Loopback),
            ("127.0.0.1", Loopback),
            ("::1", Loopback),
            ("10.0.3.4", External),
        ] {
            assert_eq!(classify(h), want, "{h}");
        }
        assert_eq!(classify("vpc-x.eu-west-1.es.amazonaws.com").region(), Some("eu-west-1"));
        assert!(!classify("postgres").is_aws());
        assert_eq!(opensearch_in_vpc("vpc-logs-abc.eu-west-1.es.amazonaws.com"), Some(true));
        assert_eq!(opensearch_in_vpc("search-logs-abc.eu-west-1.es.amazonaws.com"), Some(false));
        assert_eq!(opensearch_in_vpc("example.com"), None);
    }

    #[test]
    fn cluster_names() {
        assert_eq!(cluster_name("pg"), Some(ClusterName { service: "pg".into(), namespace: None, pod: None }));
        assert_eq!(cluster_name("pg.data.svc.cluster.local"), Some(ClusterName { service: "pg".into(), namespace: Some("data".into()), pod: None }));
        assert_eq!(cluster_name("pg-0.pg-hl.data.svc.cluster.local"), Some(ClusterName { service: "pg-hl".into(), namespace: Some("data".into()), pod: Some("pg-0".into()) }));
        assert_eq!(cluster_name("pg.data.svc.k8s.acme"), Some(ClusterName { service: "pg".into(), namespace: Some("data".into()), pod: None }));
        for h in ["db.example.com", "localhost", "10.1.2.3", "a_b", "x.y.z", "-x"] {
            assert_eq!(cluster_name(h), None, "{h}");
        }
    }

    #[test]
    fn hosts_are_validated() {
        for ok in ["db", "db-1.example.com", "10.0.0.1", "2001:db8::1", "my_host.internal", "a.b.c."] {
            assert!(valid_host(ok), "{ok}");
        }
        for bad in ["", "-x", "a b", "a;b", "a..b", "host:5432", "[::1]", "a/b", "$(id)", "x,y", &"a".repeat(64)] {
            assert!(!valid_host(bad), "{bad}");
        }
    }

    #[test]
    fn parses_urls() {
        let u = parse_url("postgres://app:p%40ss%2Fw@db.example.com:5433/shop?sslmode=require&application_name=x").unwrap();
        assert_eq!((u.scheme.as_str(), u.user.as_deref(), u.password.as_deref()), ("postgres", Some("app"), Some("p@ss/w")));
        assert_eq!(u.hosts, vec![("db.example.com".to_string(), Some(5433))]);
        assert_eq!(u.first_segment().as_deref(), Some("shop"));
        assert_eq!(u.param("SSLMODE"), Some("require"));

        let u = parse_url("jdbc:postgresql://h1:5432,h2:5432/app?user=svc&password=s3&targetServerType=primary").unwrap();
        assert!(u.jdbc && !u.aws_wrapper);
        assert_eq!(u.hosts.len(), 2);
        assert_eq!(u.hosts[0].0, "h1");

        let u = parse_url("jdbc:aws-wrapper:postgresql://x.cluster-a.eu-west-1.rds.amazonaws.com:5432/db?wrapperPlugins=iam,failover").unwrap();
        assert!(u.aws_wrapper && iam_param(&u));
        assert_eq!(u.scheme, "postgresql");

        let u = parse_url("jdbc:mysql:aws://x.cluster-a.eu-west-1.rds.amazonaws.com/db").unwrap();
        assert!(u.aws_wrapper);
        assert_eq!(u.scheme, "mysql");
        assert_eq!(parse_url("JDBC:MariaDB://m:3307/x").unwrap().hosts[0], ("m".into(), Some(3307)));
        assert_eq!(parse_url("postgresql+asyncpg://u:p@h/db").unwrap().scheme, "postgresql");
        assert_eq!(parse_url("postgres://u@[2001:db8::5]:6432/db").unwrap().hosts[0], ("2001:db8::5".into(), Some(6432)));
        assert_eq!(parse_url("postgres://[::1]/db").unwrap().hosts[0], ("::1".into(), None));
        // unencoded '@' and '/' in a password
        let u = parse_url("mysql://root:a@b/c@db:3306/app").unwrap();
        assert_eq!((u.password.as_deref(), u.hosts[0].0.as_str(), u.path.as_str()), (Some("a@b/c"), "db", "/app"));
        // libpq: empty host, host in the query
        let u = parse_url("postgresql:///mydb?host=/var/run/postgresql").unwrap();
        assert!(u.hosts.is_empty());
        assert_eq!(u.param("host"), Some("/var/run/postgresql"));
        assert!(parse_url("postgres://h:notaport/db").is_none());
        assert!(parse_url("not a url").is_none());
    }

    #[test]
    fn parses_other_forms() {
        let u = parse_go_dsn("app:se:cret@tcp(db.example.com:3306)/shop?parseTime=true").unwrap();
        assert_eq!((u.user.as_deref(), u.password.as_deref(), u.hosts[0].clone(), u.first_segment()), (Some("app"), Some("se:cret"), ("db.example.com".into(), Some(3306)), Some("shop".into())));
        assert!(parse_go_dsn("tcp(db:3306)/x").is_some());
        assert!(parse_go_dsn("hello world").is_none());
        let kv = parse_conninfo("host = db.example.com port=5433 dbname=shop user=app password='a b\\'c'").unwrap();
        assert_eq!(kv.iter().find(|(k, _)| k == "password").map(|(_, v)| v.as_str()), Some("a b'c"));
        assert!(parse_conninfo("dbname=x").is_none());
        let ado = parse_ado("Host=db;Port=5432;Database=shop;Username=app;Password=x").unwrap();
        assert_eq!(ado[0], ("host".into(), "db".into()));
        assert!(parse_ado("Server=db; User ID=sa").unwrap().iter().any(|(k, _)| k == "userid"));
        assert!(parse_ado("just text").is_none());
    }

    #[test]
    fn database_url_with_aurora() {
        let e = env(&[("DATABASE_URL", "postgres://app:s3cr3t@orders.cluster-c9a.eu-west-1.rds.amazonaws.com:5432/orders?sslmode=require")]);
        let eps = sql_endpoints(&e);
        assert_eq!(eps.len(), 1);
        let ep = &eps[0];
        assert_eq!(ep.engine, DbEngine::Postgres);
        assert_eq!(ep.provider, Provider::AwsAurora { region: "eu-west-1".into() });
        assert_eq!((ep.port, ep.database.as_deref(), ep.user.as_deref()), (5432, Some("orders"), Some("app")));
        assert_eq!(ep.password.as_deref(), Some("s3cr3t"));
        assert_eq!(ep.password_key.as_deref(), Some("DATABASE_URL"));
        assert_eq!(ep.password_from.as_deref(), Some("env DATABASE_URL, in the URL"));
        assert_eq!(ep.ssl_mode.as_deref(), Some("require"));
        // the password is never serialized
        let shown = serde_json::to_string(ep).unwrap();
        assert!(!shown.contains("s3cr3t"), "{shown}");
        assert!(shown.contains("\"kind\":\"awsAurora\""), "{shown}");
    }

    #[test]
    fn spring_datasource() {
        let e = env(&[
            ("SPRING_DATASOURCE_URL", "jdbc:mysql://shop.cluster-ro-x1.eu-north-1.rds.amazonaws.com:3306/shop?useSSL=true"),
            ("SPRING_DATASOURCE_USERNAME", "shop"),
            ("SPRING_DATASOURCE_PASSWORD", "pw"),
        ]);
        let eps = sql_endpoints(&e);
        assert_eq!(eps.len(), 1);
        let ep = &eps[0];
        assert_eq!((ep.engine, ep.port, ep.provider.clone()), (DbEngine::Mysql, 3306, Provider::AwsAuroraReader { region: "eu-north-1".into() }));
        assert_eq!((ep.user.as_deref(), ep.user_from.as_deref(), ep.password.as_deref()), (Some("shop"), Some("env SPRING_DATASOURCE_USERNAME"), Some("pw")));
        assert_eq!(ep.keys, vec!["SPRING_DATASOURCE_URL", "SPRING_DATASOURCE_USERNAME", "SPRING_DATASOURCE_PASSWORD"]);
        assert_eq!(ep.ssl_mode.as_deref(), Some("true"));
        // Quarkus: the prefix loses segments until it finds the user
        let e = env(&[("QUARKUS_DATASOURCE_JDBC_URL", "jdbc:postgresql://pg:5432/q"), ("QUARKUS_DATASOURCE_USERNAME", "q"), ("QUARKUS_DATASOURCE_PASSWORD", "qp")]);
        let ep = &sql_endpoints(&e)[0];
        assert_eq!((ep.user.as_deref(), ep.password_key.as_deref(), ep.provider.clone()), (Some("q"), Some("QUARKUS_DATASOURCE_PASSWORD"), Provider::InCluster));
    }

    #[test]
    fn split_keys() {
        let mut e = env(&[
            ("DB_HOST", "app.c9akciq32.eu-west-1.rds.amazonaws.com"),
            ("DB_PORT", "5432"),
            ("DB_USER", "app"),
            ("DB_NAME", "app"),
            ("REDIS_HOST", "redis"),
            ("REDIS_PORT", "6379"),
            ("MONGO_DB_HOST", "mongo"),
        ]);
        e.push(RawEnv { key: "DB_PASSWORD".into(), source: EnvSource::Secret, from: Some("secret/app-db:password".into()), value: Some("pw".into()) });
        let eps = sql_endpoints(&e);
        assert_eq!(eps.len(), 1, "{eps:?}");
        let ep = &eps[0];
        assert_eq!((ep.engine, ep.host.as_str(), ep.port, ep.database.as_deref()), (DbEngine::Postgres, "app.c9akciq32.eu-west-1.rds.amazonaws.com", 5432, Some("app")));
        assert_eq!(ep.provider, Provider::AwsRds { region: "eu-west-1".into() });
        assert_eq!(ep.password_from.as_deref(), Some("env DB_PASSWORD (secret/app-db:password)"));
        assert_eq!(ep.keys, vec!["DB_HOST", "DB_PORT", "DB_NAME", "DB_USER", "DB_PASSWORD"]);

        // libpq keys
        let ep = &sql_endpoints(&env(&[("PGHOST", "pg.data.svc"), ("PGUSER", "u"), ("PGPASSWORD", "p"), ("PGDATABASE", "d")]))[0];
        assert_eq!((ep.engine, ep.port, ep.user.as_deref(), ep.database.as_deref(), ep.provider.clone()), (DbEngine::Postgres, 5432, Some("u"), Some("d"), Provider::InCluster));
        // MYSQL_ keys, inline port
        let ep = &sql_endpoints(&env(&[("MYSQL_HOST", "db.example.com:3307"), ("MYSQL_USER", "u"), ("MYSQL_PASSWORD", "p"), ("MYSQL_DATABASE", "d")]))[0];
        assert_eq!((ep.engine, ep.port, ep.provider.clone()), (DbEngine::Mysql, 3307, Provider::External));
        // <APP>_DB_<ROLE>_HOST: writer and reader share the user and password
        let eps = sql_endpoints(&env(&[
            ("ORDERS_DB_WRITER_HOST", "o.cluster-a.eu-west-1.rds.amazonaws.com"),
            ("ORDERS_DB_READER_HOST", "o.cluster-ro-a.eu-west-1.rds.amazonaws.com"),
            ("ORDERS_DB_ENGINE", "aurora-mysql"),
            ("ORDERS_DB_USERNAME", "o"),
            ("ORDERS_DB_PASSWORD", "p"),
        ]));
        assert_eq!(eps.len(), 2);
        assert!(eps.iter().all(|e| e.engine == DbEngine::Mysql && e.port == 3306 && e.user.as_deref() == Some("o") && e.password.as_deref() == Some("p")));
        assert_eq!(eps[1].provider, Provider::AwsAuroraReader { region: "eu-west-1".into() });
        // Elastic Beanstalk style RDS_ keys
        let ep = &sql_endpoints(&env(&[("RDS_HOSTNAME", "x.abc.eu-west-1.rds.amazonaws.com"), ("RDS_PORT", "3306"), ("RDS_DB_NAME", "ebdb"), ("RDS_USERNAME", "u"), ("RDS_PASSWORD", "p")]))[0];
        assert_eq!((ep.engine, ep.database.as_deref()), (DbEngine::Mysql, Some("ebdb")));
        // Laravel: DB_CONNECTION names the engine
        let ep = &sql_endpoints(&env(&[("DB_CONNECTION", "pgsql"), ("DB_HOST", "db"), ("DB_DATABASE", "l"), ("DB_USERNAME", "u")]))[0];
        assert_eq!((ep.engine, ep.port, ep.database.as_deref()), (DbEngine::Postgres, 5432, Some("l")));
        // no engine to be found: nothing
        assert!(sql_endpoints(&env(&[("DB_HOST", "db"), ("DB_PORT", "1521")])).is_empty());
        assert!(sql_endpoints(&env(&[("DB_HOST", "db")])).is_empty());
        // an RDS host with a port no engine has: Oracle / SQL Server on RDS, not ours
        assert!(sql_endpoints(&env(&[("DB_HOST", "x.abc.eu-west-1.rds.amazonaws.com"), ("DB_PORT", "1521")])).is_empty());
        // not database keys
        assert!(sql_endpoints(&env(&[("API_HOST", "api.example.com"), ("API_PORT", "5432")])).is_empty());
    }

    #[test]
    fn other_strings() {
        let ep = &sql_endpoints(&env(&[("MYSQL_DSN", "app:pw@tcp(shop.proxy-a.eu-west-1.rds.amazonaws.com:3306)/shop?tls=true")]))[0];
        assert_eq!((ep.engine, ep.provider.clone(), ep.password.as_deref()), (DbEngine::Mysql, Provider::AwsRdsProxy { region: "eu-west-1".into() }, Some("pw")));
        let ep = &sql_endpoints(&env(&[("DATABASE_DSN", "host=pg.db.svc port=5433 dbname=a user=u password='x y'")]))[0];
        assert_eq!((ep.engine, ep.port, ep.database.as_deref(), ep.password.as_deref()), (DbEngine::Postgres, 5433, Some("a"), Some("x y")));
        let ep = &sql_endpoints(&env(&[("ConnectionStrings__Default", "Host=db;Database=shop;Username=app;Password=pw")]));
        assert!(ep.is_empty(), "no port or engine named: {ep:?}");
        let ep = &sql_endpoints(&env(&[("ConnectionStrings__Postgres", "Host=pg;Database=shop;Username=app;Password=pw")]))[0];
        assert_eq!((ep.engine, ep.database.as_deref(), ep.user.as_deref()), (DbEngine::Postgres, Some("shop"), Some("app")));
        // a libpq-looking value under a key that is not a database's is not read
        assert!(sql_endpoints(&env(&[("GREETING", "host=x dbname=y")])).is_empty());
    }

    #[test]
    fn merges_and_iam() {
        let eps = sql_endpoints(&env(&[
            ("DATABASE_URL", "postgresql://db.example.com/shop"),
            ("DB_HOST", "db.example.com"),
            ("DB_PORT", "5432"),
            ("DB_USER", "app"),
            ("DB_PASSWORD", "pw"),
            ("DB_IAM_AUTH", "true"),
        ]));
        assert_eq!(eps.len(), 1, "{eps:?}");
        assert_eq!((eps[0].user.as_deref(), eps[0].password.as_deref(), eps[0].database.as_deref()), (Some("app"), Some("pw"), Some("shop")));
        assert!(eps[0].iam_auth);
        assert_eq!(eps[0].keys[0], "DATABASE_URL");
    }

    #[test]
    fn server_env_is_not_an_endpoint() {
        // the official image: no host key at all
        assert!(sql_endpoints(&env(&[("POSTGRES_USER", "app"), ("POSTGRES_PASSWORD", "x"), ("POSTGRES_DB", "app"), ("PGDATA", "/var/lib/postgresql/data/pgdata")])).is_empty());
        // spilo / CloudNativePG: a socket directory and localhost
        assert!(sql_endpoints(&env(&[("PGHOST", "/var/run/postgresql"), ("PGDATA", "/home/postgres/pgdata"), ("PGUSER", "postgres")])).is_empty());
        assert!(sql_endpoints(&env(&[("PGHOST", "localhost"), ("PGPORT", "5432"), ("PGDATA", "/d")])).is_empty());
        assert!(sql_endpoints(&env(&[("MYSQL_ROOT_PASSWORD", "x"), ("MYSQL_HOST", "127.0.0.1")])).is_empty());
        // an app with a sidecar proxy keeps its loopback endpoint
        let eps = sql_endpoints(&env(&[("DB_HOST", "127.0.0.1"), ("DB_PORT", "5432"), ("DB_USER", "u")]));
        assert_eq!(eps[0].provider, Provider::Loopback);
        // an app that names its database with POSTGRES_* client keys
        let eps = sql_endpoints(&env(&[("POSTGRES_HOST", "localhost"), ("POSTGRES_PASSWORD", "x")]));
        assert_eq!(eps.len(), 1);
    }

    #[test]
    fn search_from_env() {
        let mut e = env(&[("OPENSEARCH_URL", "https://vpc-logs-abc.eu-west-1.es.amazonaws.com"), ("OPENSEARCH_USERNAME", "admin")]);
        e.push(RawEnv { key: "OPENSEARCH_PASSWORD".into(), source: EnvSource::Secret, from: Some("secret/os:pw".into()), value: Some("pw".into()) });
        let eps = search_endpoints(&e);
        assert_eq!(eps.len(), 1);
        let ep = &eps[0];
        assert_eq!((ep.flavor, ep.scheme.as_str(), ep.port, ep.scheme_guessed), (SearchFlavor::OpenSearch, "https", 443, false));
        assert_eq!(ep.provider, Provider::AwsOpenSearch { region: "eu-west-1".into() });
        assert_eq!(ep.sigv4_service(), Some("es"));
        assert_eq!(ep.url(), "https://vpc-logs-abc.eu-west-1.es.amazonaws.com:443");
        assert_eq!((ep.user.as_deref(), ep.password_from.as_deref()), (Some("admin"), Some("env OPENSEARCH_PASSWORD (secret/os:pw)")));
        assert!(!serde_json::to_string(ep).unwrap().contains("\"pw\""));

        // host + port + scheme keys
        let ep = &search_endpoints(&env(&[("OPENSEARCH_HOST", "opensearch-cluster-master.search.svc"), ("OPENSEARCH_PORT", "9200"), ("OPENSEARCH_SCHEME", "https")]))[0];
        assert_eq!((ep.url(), ep.provider.clone()), ("https://opensearch-cluster-master.search.svc:9200".to_string(), Provider::InCluster));
        // Spring: a list, userinfo
        let ep = &search_endpoints(&env(&[("SPRING_ELASTICSEARCH_URIS", "http://elastic:pw@es-0.es:9200,http://es-1.es:9200")]))[0];
        assert_eq!((ep.flavor, ep.host.as_str(), ep.user.as_deref(), ep.password.as_deref()), (SearchFlavor::Elasticsearch, "es-0.es", Some("elastic"), Some("pw")));
        // Kibana style JSON list, path prefix
        let ep = &search_endpoints(&env(&[("ELASTICSEARCH_HOSTS", "[\"https://es.example.com:9243/es/\"]"), ("ELASTICSEARCH_API_KEY", "k")]))[0];
        assert_eq!((ep.url(), ep.api_key.as_deref(), ep.api_key_from.as_deref()), ("https://es.example.com:9243/es".to_string(), Some("k"), Some("env ELASTICSEARCH_API_KEY")));
        // serverless under any key
        let ep = &search_endpoints(&env(&[("VECTOR_STORE_URL", "https://abc123.us-east-1.aoss.amazonaws.com")]))[0];
        assert_eq!((ep.sigv4_service(), ep.provider.region()), (Some("aoss"), Some("us-east-1")));
        // ES_HOST bare, guessed http
        let ep = &search_endpoints(&env(&[("ES_HOST", "elasticsearch")]))[0];
        assert_eq!((ep.url(), ep.scheme_guessed), ("http://elasticsearch:9200".to_string(), true));
        // not search
        assert!(search_endpoints(&env(&[("ELASTIC_APM_SERVER_URL", "http://apm:8200"), ("KIBANA_URL", "http://kibana:5601"), ("API_URL", "https://api.example.com"), ("ES_JAVA_OPTS", "-Xmx1g")])).is_empty());
        assert!(search_endpoints(&env(&[("SPRING_DATA_ELASTICSEARCH_CLUSTER_NODES", "es:9300")])).is_empty());
        // a search server's own env
        assert!(search_endpoints(&env(&[("discovery.type", "single-node"), ("OPENSEARCH_HOST", "localhost")])).is_empty());
    }

    #[test]
    fn search_images_and_containers() {
        for (img, want) in [
            ("opensearchproject/opensearch:2.17.0", Some(SearchFlavor::OpenSearch)),
            ("docker.elastic.co/elasticsearch/elasticsearch:8.15.0", Some(SearchFlavor::Elasticsearch)),
            ("bitnami/elasticsearch:8", Some(SearchFlavor::Elasticsearch)),
            ("opensearchproject/opensearch-dashboards:2", None),
            ("quay.io/prometheuscommunity/elasticsearch-exporter:v1.7.0", None),
            ("docker.elastic.co/kibana/kibana:8", None),
            ("nginx", None),
        ] {
            assert_eq!(search_flavor_of_image(img), want, "{img}");
        }
        let spec = json!({ "containers": [{ "name": "os", "image": "opensearchproject/opensearch:2", "ports": [{ "name": "http", "containerPort": 9200 }, { "containerPort": 9300 }] }] });
        assert_eq!(detect_search_container(&spec), Some(("os".into(), "opensearchproject/opensearch:2".into(), SearchFlavor::OpenSearch, 9200)));
        let spec = json!({ "containers": [{ "name": "x", "image": "acme/search:1", "ports": [{ "containerPort": 9200 }] }] });
        assert_eq!(detect_search_container(&spec).map(|d| d.3), Some(9200));
        assert_eq!(detect_search_container(&json!({ "containers": [{ "name": "web", "image": "nginx" }] })), None);
    }
}
