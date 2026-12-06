//! Database view (`:db`, docs/tools.md#database): browse a Postgres or MySQL/MariaDB server that
//! runs in a pod, from inside kns.
//!
//! - **Detect.** The pod spec says what runs: a container whose image is a database server
//!   (`postgres`, `bitnami/postgresql`, `cloudnative-pg/postgresql`, `mysql`, `mariadb`, ...; not
//!   exporters, poolers or operators), else one with the engine's env keys, else one listening on
//!   5432 / 3306. A workload or Service is opened through its running pod, the primary when the
//!   pod is labelled as one (CloudNativePG, Zalando, Crunchy, Bitnami).
//! - **Credentials.** From the container's env as Kubernetes resolves it (`env`, `envFrom`,
//!   Secret and ConfigMap refs, `*_FILE` pointing into a mounted Secret) and from the Secrets
//!   that Postgres operators write (CloudNativePG `<cluster>-app` / `-superuser`, Zalando and
//!   Crunchy user secrets). Passwords never leave Rust: the UI is told where one comes from.
//! - **Tunnel.** A port-forward stream to the pod, private to the connection: Postgres runs its
//!   protocol straight over the stream; MySQL gets a loopback listener that takes exactly one
//!   connection. Postgres TLS is used when the server offers it, without certificate checks: the
//!   stream already runs inside the API server's authenticated tunnel, and the certificate cannot
//!   name 127.0.0.1 (libpq's `sslmode=require`).
//! - **Outside the pod.** When the object has no database server, or next to one, the env of the
//!   app's containers is read for databases it uses ([`endpoints::sql_endpoints`]: `DATABASE_URL`,
//!   JDBC URLs, `SPRING_DATASOURCE_*`, `DB_HOST` / `PGHOST` / `MYSQL_HOST` and friends): Aurora,
//!   RDS, RDS Proxy, another host, a Service in the cluster (an ExternalName Service is followed to
//!   its host), a sidecar. Each is reached a way the UI picks ([`DbVia`]): a relay pod in the app's
//!   namespace ([`relay::Tunnel`], a cluster write: refused in a read-only context, asked for by the
//!   UI), straight from this machine, a port-forward to a pod behind the Service, or to the app's
//!   own pod. One relay serves every connection to its target and goes when the last one closes
//!   (a failed login keeps it a minute for the next try). TLS names the real host (SNI); the
//!   certificate is not checked (the RDS CA is not in the web roots): libpq's `sslmode=require`,
//!   and to an AWS host TLS is a must ([`Route::tls_required`]).
//!   The env's password is only used for the host the env names it for. IAM database
//!   authentication tokens are not minted. MySQL runs without TLS.
//! - **Read-only by default.** A query must be one statement (the server prepares it first) of a
//!   reading kind (SELECT, WITH, VALUES, TABLE, SHOW, EXPLAIN, DESCRIBE) and runs in a read-only
//!   transaction that is rolled back. `write: true` runs it read-write and commits; refused in a
//!   read-only context, and a protected context needs the database name typed (checked here).
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};

use k8s_openapi::api::core::v1::Pod;
use kube::api::Api;
use tokio::{io::copy_bidirectional, net::TcpListener, time::timeout};
use tokio_postgres::config::SslMode;
use tokio_util::sync::CancellationToken;

use crate::{
    contract::{
        DbColumn, DbColumnName, DbConnectRequest, DbCredential, DbEngine, DbEnvPassword, DbExternal, DbIndex, DbProvider, DbQueryRequest, DbRelay, DbResult, DbResultColumn, DbRowsRequest, DbSchema, DbSchemaEntry,
        DbSession, DbTableEntry, DbTableInfo, DbTableRequest, DbTarget, DbVia,
    },
    endpoints,
    env::{self, RawEnv},
    forward::pod_spec,
    ipc::{BackendError, Gvr, Json, ObjRef, Result},
    objects, redact,
    relay::{self, BoxIo, Tunnel},
    session::{Session, api_path, with_query},
    state::{AppState, lock},
};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// How long a server whose engine the env does not name gets to greet (MySQL does, Postgres waits).
const GREETING_WAIT: Duration = Duration::from_millis(2500);
/// Sessions nobody used for this long are closed when another one opens.
const IDLE_CLOSE: Duration = Duration::from_secs(30 * 60);
/// A cell longer than this is cut (characters).
const MAX_CELL: usize = 16 * 1024;
const DEFAULT_LIMIT: u32 = 500;
const MAX_LIMIT: u32 = 5000;
const STATEMENT_TIMEOUT_MS: u32 = 60_000;
/// A relay whose connection failed stays this long for the next try (another user or password).
const RELAY_LINGER: Duration = Duration::from_secs(60);
/// App containers whose env is read for databases outside the pod.
const MAX_APP_CONTAINERS: usize = 4;

// ───────────────────────── detection (pure) ─────────────────────────

fn arr(v: Option<&Json>) -> &[Json] {
    v.and_then(Json::as_array).map(Vec::as_slice).unwrap_or_default()
}

fn s<'a>(v: &'a Json, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Json::as_str)
}

/// The engine a container image runs, or `None` (also for a database's side tools: exporters,
/// poolers, operators, admin UIs, backup jobs).
pub fn engine_of_image(image: &str) -> Option<DbEngine> {
    let image = image.to_ascii_lowercase();
    // registry/path/name:tag@digest -> path/name
    let no_digest = image.split('@').next().unwrap_or_default();
    let path = match no_digest.rsplit_once(':') {
        Some((p, tag)) if !tag.contains('/') => p,
        _ => no_digest,
    };
    let name = path.rsplit('/').next().unwrap_or_default();
    const TOOLS: [&str; 14] = ["exporter", "operator", "bouncer", "pgadmin", "backup", "backrest", "pooler", "proxy", "router", "orchestrator", "phpmyadmin", "adminer", "metrics", "agent"];
    if TOOLS.iter().any(|t| name.contains(t)) {
        return None;
    }
    const PG: [&str; 7] = ["postgres", "postgis", "timescale", "pgvector", "spilo", "paradedb", "pgvecto"];
    const MY: [&str; 4] = ["mysql", "mariadb", "percona-server", "percona-xtradb"];
    if PG.iter().any(|w| name.contains(w)) || name == "pg" {
        return Some(DbEngine::Postgres);
    }
    if MY.iter().any(|w| name.contains(w)) {
        return Some(DbEngine::Mysql);
    }
    None
}

fn default_port(engine: DbEngine) -> u16 {
    match engine {
        DbEngine::Postgres => 5432,
        DbEngine::Mysql => 3306,
    }
}

/// The engine the env of a container is written for (the official and Bitnami images' keys).
fn engine_of_env(c: &Json) -> Option<DbEngine> {
    let keys: Vec<&str> = arr(c.get("env")).iter().filter_map(|e| s(e, "name")).collect();
    if keys.iter().any(|k| k.starts_with("POSTGRES_") || k.starts_with("POSTGRESQL_") || k.starts_with("PGDATA")) {
        return Some(DbEngine::Postgres);
    }
    if keys.iter().any(|k| k.starts_with("MYSQL_") || k.starts_with("MARIADB_")) {
        return Some(DbEngine::Mysql);
    }
    None
}

/// The port of the server in a container: a declared port with the engine's number or name, else
/// the engine's default port.
fn server_port(c: &Json, engine: DbEngine) -> u16 {
    let ports = arr(c.get("ports"));
    let want = default_port(engine);
    let names: &[&str] = match engine {
        DbEngine::Postgres => &["postgres", "postgresql", "tcp-postgresql", "pg", "tcp-postgres"],
        DbEngine::Mysql => &["mysql", "tcp-mysql", "mariadb", "tcp-mariadb"],
    };
    let number = |p: &Json| p.get("containerPort").and_then(Json::as_u64).and_then(|n| u16::try_from(n).ok());
    if ports.iter().any(|p| number(p) == Some(want)) {
        return want;
    }
    ports.iter().find(|p| s(p, "name").is_some_and(|n| names.contains(&n))).and_then(number).unwrap_or(want)
}

/// The container that runs a database server: (container name, image, engine, port).
pub fn detect_container(spec: &Json) -> Option<(String, String, DbEngine, u16)> {
    let cs = arr(spec.get("containers"));
    let found = |c: &Json, e: DbEngine| Some((s(c, "name")?.to_string(), s(c, "image").unwrap_or_default().to_string(), e, server_port(c, e)));
    // by image, then by env, then by a well-known port
    for c in cs {
        if let Some(e) = s(c, "image").and_then(engine_of_image) {
            return found(c, e);
        }
    }
    for c in cs {
        if let Some(e) = engine_of_env(c) {
            return found(c, e);
        }
    }
    for c in cs {
        for p in arr(c.get("ports")) {
            match p.get("containerPort").and_then(Json::as_u64) {
                Some(5432) => return found(c, DbEngine::Postgres),
                Some(3306) => return found(c, DbEngine::Mysql),
                _ => {}
            }
        }
    }
    None
}

/// A credential with its password (Rust only).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cred {
    pub shown: DbCredential,
    pub password: Option<String>,
}

fn first<'a>(env: &'a [RawEnv], keys: &[&str]) -> Option<&'a RawEnv> {
    keys.iter().find_map(|k| env.iter().find(|e| e.key == *k && e.value.as_deref().is_some_and(|v| !v.is_empty())))
}

fn origin(e: &RawEnv) -> String {
    match &e.from {
        Some(f) => format!("env {} ({f})", e.key),
        None => format!("env {}", e.key),
    }
}

fn push(out: &mut Vec<Cred>, c: Cred) {
    if !out.iter().any(|x| x.shown.user == c.shown.user && x.password == c.password) {
        out.push(c);
    }
}

/// The users the env of the server's container configures, best first.
pub fn env_credentials(engine: DbEngine, env: &[RawEnv]) -> Vec<Cred> {
    let val = |e: Option<&RawEnv>| e.and_then(|e| e.value.clone());
    let mut out = Vec::new();
    match engine {
        DbEngine::Postgres => {
            let user_env = first(env, &["POSTGRES_USER", "POSTGRESQL_USERNAME", "POSTGRESQL_USER", "PGUSER"]);
            let user = val(user_env).unwrap_or_else(|| "postgres".into());
            let pass = first(env, &["POSTGRES_PASSWORD", "POSTGRESQL_PASSWORD", "PGPASSWORD"]);
            let db = val(first(env, &["POSTGRES_DB", "POSTGRESQL_DATABASE", "PGDATABASE"]));
            // the official image creates POSTGRES_DB, else a database named like the user
            let database = db.or_else(|| user_env.is_some().then(|| user.clone()));
            if let Some(p) = pass {
                push(&mut out, Cred { shown: DbCredential { user: user.clone(), database: database.clone(), from: Some(origin(p)) }, password: p.value.clone() });
            }
            // Bitnami: the postgres superuser's own password next to a custom user
            if let Some(p) = first(env, &["POSTGRESQL_POSTGRES_PASSWORD"]) {
                push(&mut out, Cred { shown: DbCredential { user: "postgres".into(), database: None, from: Some(origin(p)) }, password: p.value.clone() });
            }
            if out.is_empty() {
                // trust / peer authentication, or a password the human types
                push(&mut out, Cred { shown: DbCredential { user, database, from: None }, password: None });
            }
        }
        DbEngine::Mysql => {
            let db = val(first(env, &["MYSQL_DATABASE", "MARIADB_DATABASE"]));
            if let (Some(u), Some(p)) = (first(env, &["MYSQL_USER", "MARIADB_USER"]), first(env, &["MYSQL_PASSWORD", "MARIADB_PASSWORD"])) {
                push(&mut out, Cred { shown: DbCredential { user: u.value.clone().unwrap_or_default(), database: db.clone(), from: Some(origin(p)) }, password: p.value.clone() });
            }
            if let Some(p) = first(env, &["MYSQL_ROOT_PASSWORD", "MARIADB_ROOT_PASSWORD"]) {
                push(&mut out, Cred { shown: DbCredential { user: "root".into(), database: db.clone(), from: Some(origin(p)) }, password: p.value.clone() });
            } else if first(env, &["MYSQL_ALLOW_EMPTY_PASSWORD", "MARIADB_ALLOW_EMPTY_ROOT_PASSWORD", "ALLOW_EMPTY_PASSWORD"]).is_some() || out.is_empty() {
                push(&mut out, Cred { shown: DbCredential { user: "root".into(), database: db, from: None }, password: None });
            }
        }
    }
    out
}

/// `KEY_FILE=/path` entries whose file is a key of a mounted Secret: (KEY, secret, key in it).
pub fn file_refs(spec: &Json, container: &Json, env: &[RawEnv]) -> Vec<(String, String, String)> {
    let vols = env::volume_specs(spec, container);
    let mut out = Vec::new();
    for e in env {
        let (Some(key), Some(path)) = (e.key.strip_suffix("_FILE"), e.value.as_deref()) else { continue };
        for v in vols.iter().filter(|v| v.source == crate::ipc::VolumeSource::Secret) {
            let Some(mount) = v.mount_path.as_deref() else { continue };
            let Some(rel) = path.strip_prefix(mount.trim_end_matches('/')).and_then(|r| r.strip_prefix('/')) else { continue };
            let secret_key = match &v.items {
                Some(items) => items.iter().find(|(_, p)| p == rel).map(|(k, _)| k.clone()),
                None => (!rel.contains('/')).then(|| rel.to_string()),
            };
            if let Some(k) = secret_key {
                out.push((key.to_string(), v.object.clone(), k));
                break;
            }
        }
    }
    out
}

/// The primary of a database's pods, from the labels operators and charts put on it.
pub fn is_primary(labels: &Json) -> bool {
    let l = |k: &str| labels.get(k).and_then(Json::as_str);
    l("cnpg.io/instanceRole") == Some("primary")
        || l("role") == Some("primary")
        || l("spilo-role") == Some("master")
        || l("postgres-operator.crunchydata.com/role") == Some("master")
        || l("app.kubernetes.io/component") == Some("primary")
}

// ───────────────────────── databases outside the pod (pure) ─────────────────────────

fn engine_name(engine: DbEngine) -> &'static str {
    match engine {
        DbEngine::Postgres => "PostgreSQL",
        DbEngine::Mysql => "MySQL",
    }
}

/// What the UI is told about where an endpoint runs: (provider, label, ways to reach it, best first).
pub fn provider_of(p: &endpoints::Provider, engine: DbEngine) -> (DbProvider, String, Vec<DbVia>) {
    use endpoints::Provider as P;
    let e = engine_name(engine);
    let away = vec![DbVia::Relay, DbVia::Direct];
    match p {
        P::AwsAurora { .. } => (DbProvider::Aurora, format!("Amazon Aurora {e} (writer)"), away),
        P::AwsAuroraReader { .. } => (DbProvider::AuroraReader, format!("Amazon Aurora {e} (reader)"), away),
        P::AwsRdsProxy { .. } => (DbProvider::RdsProxy, format!("Amazon RDS Proxy ({e})"), away),
        P::AwsRds { .. } => (DbProvider::Rds, format!("Amazon RDS for {e}"), away),
        // a Service is looked up later (resolve_service): a selector adds `service`
        P::InCluster => (DbProvider::Cluster, format!("{e} in the cluster"), vec![DbVia::Relay]),
        P::Loopback => (DbProvider::Sidecar, format!("{e} sidecar (localhost)"), vec![DbVia::Pod]),
        _ => (DbProvider::External, format!("{e} at another host"), away),
    }
}

fn external_of(host: &str, keys: Vec<String>, ssl_mode: Option<String>, iam_auth: bool, engine: DbEngine) -> DbExternal {
    let p = endpoints::classify(host);
    let (provider, label, via) = provider_of(&p, engine);
    DbExternal { host: host.to_string(), provider, label, region: p.region().map(str::to_string), keys, via, service: None, ssl_mode, iam_auth, engine_guessed: false }
}

/// The label of an RDS / Aurora endpoint whose engine the env does not name.
pub fn label_without_engine(p: DbProvider, label: String) -> String {
    match p {
        DbProvider::Aurora => "Amazon Aurora (writer)".into(),
        DbProvider::AuroraReader => "Amazon Aurora (reader)".into(),
        DbProvider::RdsProxy => "Amazon RDS Proxy".into(),
        DbProvider::Rds => "Amazon RDS".into(),
        _ => label,
    }
}

/// A target with its credentials (passwords included).
type Found = (DbTarget, Vec<Cred>);

/// The databases an app container's env names, as targets with their credentials; an Aurora
/// reader after the rest.
pub fn external_targets(ns: &str, pod: &str, container: &str, image: &str, env: &[RawEnv]) -> Vec<(DbTarget, Vec<Cred>)> {
    let mut out: Vec<Found> = Vec::new();
    for ep in endpoints::sql_endpoints(env) {
        let mut notes = Vec::new();
        let mut creds = Vec::new();
        let mut env_passwords = Vec::new();
        match &ep.user {
            Some(user) => {
                if let (Some(key), None) = (&ep.password_key, &ep.password) {
                    notes.push(format!("the password in {key} could not be read: type it"));
                }
                creds.push(Cred { shown: DbCredential { user: user.clone(), database: ep.database.clone(), from: ep.password_from.clone() }, password: ep.password.clone() });
            }
            None => {
                // passwords with no user: the human types the user and picks one. Kept as creds
                // with no user whose `from` is the env key (never in `credentials`).
                let first = ep.password_key.as_ref().zip(ep.password_from.as_ref()).filter(|_| ep.password.is_some()).map(|(k, f)| (k.clone(), f.clone(), ep.password.clone()));
                for (key, from, password) in first.into_iter().chain(ep.other_passwords.iter().filter(|o| o.value.is_some()).map(|o| (o.key.clone(), o.from.clone(), o.value.clone()))) {
                    creds.push(Cred { shown: DbCredential { user: String::new(), database: ep.database.clone(), from: Some(key.clone()) }, password });
                    env_passwords.push(DbEnvPassword { key, from });
                }
                notes.push(match env_passwords.iter().map(|p| p.key.as_str()).collect::<Vec<_>>().as_slice() {
                    [] => "the env names no user for this database: type one".to_string(),
                    keys => format!("the env names no user for this database: type one (the password can come from {})", keys.join(" or ")),
                });
            }
        }
        if ep.engine_guessed {
            notes.push("the env does not say PostgreSQL or MySQL: the server tells when kns connects".into());
        }
        if ep.iam_auth {
            notes.push("the app signs in with an AWS IAM token (IAM database authentication): kns does not create those; log in as a user with a password".into());
        }
        let mut external = external_of(&ep.host, ep.keys.clone(), ep.ssl_mode.clone(), ep.iam_auth, ep.engine);
        if ep.engine_guessed {
            external.engine_guessed = true;
            external.label = label_without_engine(external.provider, external.label);
        }
        let t = DbTarget {
            engine: ep.engine,
            namespace: ns.to_string(),
            pod: pod.to_string(),
            container: container.to_string(),
            image: image.to_string(),
            port: ep.port,
            credentials: creds.iter().filter(|c: &&Cred| !c.shown.user.is_empty()).map(|c| c.shown.clone()).collect(),
            notes,
            external: Some(external),
            others: vec![],
            env_passwords,
        };
        out.push((t, creds));
    }
    out.sort_by_key(|(t, _)| t.external.as_ref().is_some_and(|e| e.provider == DbProvider::AuroraReader));
    out
}

/// The engine behind a Service, from its ports (number, name) and its name.
pub fn engine_of_service(name: &str, ports: &[Json]) -> Option<DbEngine> {
    let number = |p: &Json| p.get("port").and_then(Json::as_u64);
    for p in ports {
        match number(p) {
            Some(5432) => return Some(DbEngine::Postgres),
            Some(3306) => return Some(DbEngine::Mysql),
            _ => {}
        }
        if let Some(e) = s(p, "name").and_then(engine_of_image) {
            return Some(e);
        }
    }
    engine_of_image(name)
}

/// An ExternalName Service whose target is a database (Aurora, RDS, ...): a target without a pod
/// (no env, so no credentials).
pub fn external_name_target(svc: &Json) -> Option<DbTarget> {
    let host = s(svc.get("spec")?, "externalName")?.trim_end_matches('.').to_ascii_lowercase();
    if !endpoints::valid_host(&host) {
        return None;
    }
    let name = svc.pointer("/metadata/name").and_then(Json::as_str).unwrap_or_default();
    let ns = svc.pointer("/metadata/namespace").and_then(Json::as_str).unwrap_or_default();
    let ports = arr(svc.pointer("/spec/ports"));
    let engine = engine_of_service(name, ports)?;
    let port = ports.first().and_then(|p| p.get("port")).and_then(Json::as_u64).and_then(|n| u16::try_from(n).ok()).unwrap_or(default_port(engine));
    let mut external = external_of(&host, vec![], None, false, engine);
    external.service = Some(format!("{name}.{ns}"));
    Some(DbTarget {
        engine,
        namespace: ns.to_string(),
        pod: String::new(),
        container: String::new(),
        image: String::new(),
        port,
        credentials: vec![],
        notes: vec!["an ExternalName Service has no env to read credentials from: open the app that uses it (its pod or Deployment) to log in as the app, or type a user and password".into()],
        external: Some(external),
        others: vec![],
        env_passwords: vec![],
    })
}

/// The port a Service's `port` reaches in a pod: its `targetPort` (a number, or a name the pod's
/// containers declare), else the same number.
pub fn service_target_port(svc: &Json, port: u16, pod_spec: &Json) -> Option<u16> {
    let ports = arr(svc.pointer("/spec/ports"));
    let entry = ports.iter().find(|p| p.get("port").and_then(Json::as_u64) == Some(u64::from(port))).or_else(|| (ports.len() == 1).then(|| &ports[0]))?;
    match entry.get("targetPort") {
        Some(Json::Number(n)) => n.as_u64().and_then(|n| u16::try_from(n).ok()),
        Some(Json::String(name)) => arr(pod_spec.get("containers"))
            .iter()
            .flat_map(|c| arr(c.get("ports")))
            .find(|p| s(p, "name") == Some(name.as_str()))
            .and_then(|p| p.get("containerPort").and_then(Json::as_u64))
            .and_then(|n| u16::try_from(n).ok()),
        _ => entry.get("port").and_then(Json::as_u64).and_then(|n| u16::try_from(n).ok()),
    }
}

// ───────────────────────── SQL helpers (pure) ─────────────────────────

/// The first keyword of a statement, lowercase, after whitespace, comments and opening parentheses.
pub fn first_keyword(sql: &str) -> String {
    let mut rest = sql;
    loop {
        let t = rest.trim_start_matches(|c: char| c.is_whitespace() || c == '(');
        if let Some(r) = t.strip_prefix("--") {
            rest = r.split_once('\n').map_or("", |(_, r)| r);
        } else if t.starts_with('#') {
            rest = t.split_once('\n').map_or("", |(_, r)| r);
        } else if let Some(r) = t.strip_prefix("/*") {
            rest = r.split_once("*/").map_or("", |(_, r)| r);
        } else {
            return t.chars().take_while(|c| c.is_ascii_alphabetic()).collect::<String>().to_ascii_lowercase();
        }
    }
}

/// Statements that only read; the rest needs writes turned on.
pub fn is_read_statement(engine: DbEngine, sql: &str) -> bool {
    let kw = first_keyword(sql);
    let ok = match engine {
        DbEngine::Postgres => matches!(kw.as_str(), "select" | "with" | "values" | "table" | "show" | "explain"),
        DbEngine::Mysql => matches!(kw.as_str(), "select" | "with" | "values" | "table" | "show" | "explain" | "describe" | "desc"),
    };
    let lower = sql.to_ascii_lowercase();
    ok && !(engine == DbEngine::Mysql && (lower.contains("into outfile") || lower.contains("into dumpfile")))
}

pub fn quote_ident(engine: DbEngine, name: &str) -> String {
    match engine {
        DbEngine::Postgres => format!("\"{}\"", name.replace('"', "\"\"")),
        DbEngine::Mysql => format!("`{}`", name.replace('`', "``")),
    }
}

/// The page of a table the data tab shows (one row more than asked, to know there are more).
pub fn rows_sql(engine: DbEngine, req: &DbRowsRequest) -> String {
    let limit = req.limit.clamp(1, 1000);
    let order = match &req.order_by {
        Some(c) => {
            let dir = if req.desc { "DESC" } else { "ASC" };
            let nulls = if engine == DbEngine::Postgres { " NULLS LAST" } else { "" };
            format!(" ORDER BY {} {dir}{nulls}", quote_ident(engine, c))
        }
        None => String::new(),
    };
    format!("SELECT * FROM {}.{}{order} LIMIT {} OFFSET {}", quote_ident(engine, &req.schema), quote_ident(engine, &req.table), limit + 1, req.offset)
}

fn cut(v: &str) -> String {
    match v.char_indices().nth(MAX_CELL) {
        Some((i, _)) => format!("{}…", &v[..i]),
        None => v.to_string(),
    }
}

fn result_limit(req: Option<u32>) -> usize {
    req.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT) as usize
}

// ───────────────────────── sessions ─────────────────────────

enum Conn {
    Pg(tokio_postgres::Client),
    My(mysql_async::Conn),
    Closed,
}

/// The way to the server a connection takes.
#[derive(Clone)]
enum Route {
    /// a port-forward to a pod
    Pod { sess: Arc<Session>, ns: String, pod: String, port: u16 },
    /// a relay pod or a direct connection (shared by the connections to one target)
    Tunnel(Arc<Tunnel>),
}

impl Route {
    /// A new stream to the server; a port-forward lives until `cancel`, a tunnel's stream until it is dropped.
    async fn stream(&self, cancel: CancellationToken) -> Result<BoxIo> {
        match self {
            Route::Pod { sess, ns, pod, port } => {
                let stream = pod_stream(sess, ns, pod, *port, cancel).await?;
                let boxed: BoxIo = Box::new(stream);
                Ok(boxed)
            }
            Route::Tunnel(tunnel) => tunnel.stream().await,
        }
    }
    /// The name TLS asks for: the real host through a tunnel (SNI); a port-forward's certificate cannot name 127.0.0.1.
    fn tls_name(&self) -> String {
        match self {
            Route::Pod { .. } => "localhost".into(),
            Route::Tunnel(tunnel) => tunnel.target().0.to_string(),
        }
    }
    /// TLS is a must to AWS (RDS always offers it): a password does not go out in clear text
    /// because something on the way said the server has no TLS.
    fn tls_required(&self) -> bool {
        matches!(self, Route::Tunnel(tunnel) if endpoints::classify(tunnel.target().0).is_aws())
    }
    fn relay(&self) -> Option<DbRelay> {
        match self {
            Route::Tunnel(tunnel) => tunnel.relay().map(|(ns, pod)| DbRelay { namespace: ns.into(), pod: pod.into() }),
            Route::Pod { .. } => None,
        }
    }
    /// A failed connection's error, with what the relay logged (socat says when the host refused or does not resolve).
    async fn explain(&self, mut e: BackendError) -> BackendError {
        let Route::Tunnel(tunnel) = self else { return e };
        if e.reason == "DbConnect"
            && let Some(log) = tunnel.relay_log().await
        {
            e.message.push_str(&format!(". The relay pod logged: {log}"));
        }
        e
    }
}

/// Keeps a route (its relay) a while after a failed connection, for the next try.
fn linger(route: Route) {
    if matches!(route, Route::Tunnel(_)) {
        tokio::spawn(async move {
            tokio::time::sleep(RELAY_LINGER).await;
            drop(route);
        });
    }
}

/// (context, namespace, host, port)
type TunnelKey = (String, String, String, u16);

/// The relays in use: connections to one target share one. the second field serializes starting one, so
/// two first connects to a target do not start two relay pods.
#[derive(Default)]
struct DbTunnels(Mutex<HashMap<TunnelKey, Weak<Tunnel>>>, tokio::sync::Mutex<()>);

struct DbConn {
    engine: DbEngine,
    context: String,
    /// taken when the session closes (the last connection's relay goes with it)
    route: Mutex<Option<Route>>,
    via: Option<DbVia>,
    relay: Option<DbRelay>,
    user: String,
    password: Option<String>,
    database: Mutex<String>,
    conn: tokio::sync::Mutex<Conn>,
    tunnel: Mutex<CancellationToken>,
    used: Mutex<Instant>,
}

impl DbConn {
    fn database(&self) -> String {
        lock(&self.database).clone()
    }
    fn touch(&self) {
        *lock(&self.used) = Instant::now();
    }
    fn close_tunnel(&self) {
        lock(&self.tunnel).cancel();
    }
    fn session(&self, id: &str, database: String, server_version: String, databases: Vec<String>) -> DbSession {
        DbSession { id: id.to_string(), engine: self.engine, user: self.user.clone(), database, server_version, databases, via: self.via, relay: self.relay.clone() }
    }
}

#[derive(Default)]
struct DbSessions(Mutex<HashMap<String, Arc<DbConn>>>);

fn session_of(state: &AppState, id: &str) -> Result<Arc<DbConn>> {
    let s = state.ext::<DbSessions>();
    let c = lock(&s.0).get(id).cloned().ok_or_else(|| BackendError::new(404, "DbClosed", "the database connection is closed; open it again"))?;
    c.touch();
    Ok(c)
}

// ───────────────────────── errors ─────────────────────────

fn pg_err(e: tokio_postgres::Error) -> BackendError {
    if let Some(db) = e.as_db_error() {
        let code = db.code().code();
        let reason = if code.starts_with("28") { "DbAuth" } else if code == "3D000" { "DbNoDatabase" } else { "Database" };
        let mut msg = db.message().to_string();
        if let Some(d) = db.detail() {
            msg.push_str(&format!(" ({d})"));
        }
        if let Some(h) = db.hint() {
            msg.push_str(&format!(". Hint: {h}"));
        }
        if let Some(tokio_postgres::error::ErrorPosition::Original(n)) = db.position() {
            msg.push_str(&format!(" at character {n}"));
        }
        return BackendError::new(0, reason, redact::clean_untrusted(&msg, 2000));
    }
    BackendError::new(0, "DbConnect", redact::clean_untrusted(&e.to_string(), 2000))
}

fn my_err(e: mysql_async::Error) -> BackendError {
    match &e {
        mysql_async::Error::Server(se) => {
            let reason = match se.code {
                1045 | 1698 => "DbAuth",
                1049 => "DbNoDatabase",
                _ => "Database",
            };
            BackendError::new(0, reason, redact::clean_untrusted(&format!("{} ({})", se.message, se.code), 2000))
        }
        _ => BackendError::new(0, "DbConnect", redact::clean_untrusted(&e.to_string(), 2000)),
    }
}

fn timed_out(what: &str) -> BackendError {
    BackendError::new(0, "DbConnect", format!("{what} timed out"))
}

// ───────────────────────── detect ─────────────────────────

/// The pod to open: the object itself, else a running pod behind it (the primary first).
async fn pick_pod(state: &AppState, obj: &ObjRef) -> Result<(Arc<Session>, Json)> {
    let sess = state.session(&obj.context).await?;
    let pods_gvr = Gvr::new("", "v1", "pods");
    if obj.gvr.group.is_empty() && obj.gvr.resource == "pods" {
        let pod = sess.get(&api_path(&pods_gvr, obj.ns(), Some(&obj.name))).await?;
        return Ok((sess, pod));
    }
    // a CloudNativePG / other operator's cluster object: its pods by label
    let refs = if obj.gvr.group == "postgresql.cnpg.io" {
        let uri = with_query(&api_path(&pods_gvr, obj.ns(), None), &[("labelSelector", &format!("cnpg.io/cluster={}", obj.name))]);
        let list = sess.get(&uri).await?;
        arr(list.get("items")).iter().filter_map(|p| p.pointer("/metadata/name").and_then(Json::as_str).map(str::to_string)).collect::<Vec<_>>()
    } else {
        objects::pods_for(state, obj).await?.into_iter().filter(|p| p.phase == "Running").map(|p| p.name).collect()
    };
    let mut first: Option<Json> = None;
    for name in refs.iter().take(12) {
        let Ok(pod) = sess.get(&api_path(&pods_gvr, obj.ns(), Some(name))).await else { continue };
        if pod.pointer("/status/phase").and_then(Json::as_str) != Some("Running") {
            continue;
        }
        if pod.pointer("/metadata/labels").is_some_and(is_primary) {
            return Ok((sess, pod));
        }
        first.get_or_insert(pod);
    }
    first.map(|p| (sess.clone(), p)).ok_or_else(|| BackendError::new(404, "NotFound", format!("no running pod behind {} {}", obj.gvr.resource, obj.name)))
}

async fn read_secret(sess: &Session, ns: &str, name: &str) -> std::result::Result<std::collections::BTreeMap<String, String>, String> {
    sess.get(&api_path(&Gvr::new("", "v1", "secrets"), Some(ns), Some(name))).await.map(|o| env::object_data(&o, true)).map_err(|e| e.reason)
}

/// Credentials from the Secrets of Postgres operators, found from the pod's labels.
async fn operator_credentials(sess: &Session, ns: &str, labels: &Json, notes: &mut Vec<String>) -> Vec<Cred> {
    let l = |k: &str| labels.get(k).and_then(Json::as_str).map(str::to_string);
    let mut out = Vec::new();
    let from_secret = |name: &str, data: &std::collections::BTreeMap<String, String>, user_keys: &[&str]| -> Option<Cred> {
        let user = user_keys.iter().find_map(|k| data.get(*k))?.clone();
        let password = data.get("password").cloned();
        let database = data.get("dbname").cloned();
        Some(Cred { shown: DbCredential { user, database, from: Some(format!("secret/{name}")) }, password })
    };
    if let Some(cluster) = l("cnpg.io/cluster") {
        for suffix in ["app", "superuser"] {
            let name = format!("{cluster}-{suffix}");
            match read_secret(sess, ns, &name).await {
                Ok(d) => out.extend(from_secret(&name, &d, &["username", "user"])),
                Err(r) if r == "NotFound" => {}
                Err(r) => notes.push(format!("secret {name} is not readable ({r})")),
            }
        }
    }
    let selectors: Vec<String> = [
        l("cluster-name").filter(|_| l("application").as_deref() == Some("spilo")).map(|c| format!("application=spilo,cluster-name={c}")),
        l("postgres-operator.crunchydata.com/cluster").map(|c| format!("postgres-operator.crunchydata.com/cluster={c},postgres-operator.crunchydata.com/role=pguser")),
    ]
    .into_iter()
    .flatten()
    .collect();
    for sel in selectors {
        let uri = with_query(&api_path(&Gvr::new("", "v1", "secrets"), Some(ns), None), &[("labelSelector", &sel)]);
        match sess.get(&uri).await {
            Ok(list) => {
                for o in arr(list.get("items")) {
                    let name = o.pointer("/metadata/name").and_then(Json::as_str).unwrap_or_default();
                    out.extend(from_secret(name, &env::object_data(o, true), &["username", "user"]));
                }
            }
            Err(e) => notes.push(format!("the operator's user secrets are not readable ({})", e.reason)),
        }
    }
    out
}

/// The database server in a pod's container, with every credential kns can find (passwords included).
async fn server_target(state: &AppState, sess: &Session, context: &str, pod_ref: &ObjRef, spec: &Json, labels: &Json, found: (String, String, DbEngine, u16)) -> Result<Found> {
    let (container, image, engine, port) = found;
    let ns = pod_ref.ns().unwrap_or_default().to_string();
    let mut notes = Vec::new();
    let loaded = env::load(state, context, pod_ref, Some(&container)).await?;
    notes.extend(loaded.warnings.iter().map(|w| redact::clean_untrusted(w, 300)));
    let mut raw = loaded.rows;
    // KEY_FILE pointing into a mounted Secret: read the key as KEY
    if let Some(c) = arr(spec.get("containers")).iter().find(|c| s(c, "name") == Some(container.as_str())) {
        for (key, secret, skey) in file_refs(spec, c, &raw) {
            if raw.iter().any(|e| e.key == key) {
                continue;
            }
            match read_secret(sess, &ns, &secret).await {
                Ok(d) => {
                    if let Some(v) = d.get(&skey) {
                        raw.push(RawEnv { key: key.clone(), source: crate::ipc::EnvSource::Secret, from: Some(format!("file from secret/{secret}:{skey}")), value: Some(v.trim_end_matches(['\n', '\r']).to_string()) });
                    }
                }
                Err(r) => notes.push(format!("secret {secret} (for {key}_FILE) is not readable ({r})")),
            }
        }
    }
    let mut creds = Vec::new();
    if engine == DbEngine::Postgres {
        for c in operator_credentials(sess, &ns, labels, &mut notes).await {
            push(&mut creds, c);
        }
    }
    for c in env_credentials(engine, &raw) {
        // the env's passwordless fallback only when nothing better was found
        if c.shown.from.is_none() && !creds.is_empty() {
            continue;
        }
        push(&mut creds, c);
    }
    let shown = creds.iter().map(|c| c.shown.clone()).collect();
    let t = DbTarget { engine, namespace: ns, pod: pod_ref.name.clone(), container, image, port, credentials: shown, notes, external: None, others: vec![], env_passwords: vec![] };
    Ok((t, creds))
}

/// A Service the env names, looked up: an ExternalName Service is followed to its host; one with
/// a selector can be reached by a port-forward to its pod.
async fn resolve_service(sess: &Session, home_ns: &str, (t, _): &mut Found) {
    let Some(ext) = t.external.as_mut() else { return };
    if ext.provider != DbProvider::Cluster {
        return;
    }
    let Some(cn) = endpoints::cluster_name(&ext.host) else { return };
    let ns = cn.namespace.clone().unwrap_or_else(|| home_ns.to_string());
    ext.service = Some(format!("{}.{ns}", cn.service));
    match sess.get(&api_path(&Gvr::new("", "v1", "services"), Some(&ns), Some(&cn.service))).await {
        Ok(svc) => {
            let target = svc.pointer("/spec/externalName").and_then(Json::as_str).map(|h| h.trim_end_matches('.').to_ascii_lowercase());
            if svc.pointer("/spec/type").and_then(Json::as_str) == Some("ExternalName") {
                if let Some(host) = target.filter(|h| endpoints::valid_host(h) && cn.pod.is_none()) {
                    let p = endpoints::classify(&host);
                    let (provider, label, via) = provider_of(&p, t.engine);
                    ext.region = p.region().map(str::to_string);
                    (ext.host, ext.provider, ext.label, ext.via) = (host, provider, label, via);
                }
            } else if cn.pod.is_some() || svc.pointer("/spec/selector").and_then(Json::as_object).is_some_and(|m| !m.is_empty()) {
                ext.via = vec![DbVia::Service, DbVia::Relay];
            }
        }
        Err(e) => t.notes.push(format!("Service {}.{ns} is not readable ({}): only a relay pod can reach it", cn.service, e.reason)),
    }
}

/// Everything behind an object, the one to open first first: a database server in its pod, the
/// databases its app containers' env names, or an ExternalName Service's host.
async fn detect_all(state: &AppState, obj: &ObjRef) -> Result<Vec<Found>> {
    if obj.gvr.group.is_empty() && obj.gvr.resource == "services" {
        let sess = state.session(&obj.context).await?;
        let svc = sess.get(&api_path(&obj.gvr, obj.ns(), Some(&obj.name))).await?;
        if svc.pointer("/spec/type").and_then(Json::as_str) == Some("ExternalName") {
            let host = svc.pointer("/spec/externalName").and_then(Json::as_str).unwrap_or_default();
            return match external_name_target(&svc) {
                Some(t) => Ok(vec![(t, vec![])]),
                None => Err(BackendError::new(404, "NoDatabase", format!("Service {} points at {host} (ExternalName), and nothing says it is Postgres or MySQL: no port 5432 / 3306 and no such name", obj.name))),
            };
        }
    }
    let (sess, pod) = pick_pod(state, obj).await?;
    let ns = pod.pointer("/metadata/namespace").and_then(Json::as_str).unwrap_or_default().to_string();
    let name = pod.pointer("/metadata/name").and_then(Json::as_str).unwrap_or_default().to_string();
    let spec = pod_spec(&pod).ok_or_else(|| BackendError::invalid("the pod has no spec"))?;
    let labels = pod.pointer("/metadata/labels").cloned().unwrap_or(Json::Null);
    let pod_ref = ObjRef { context: obj.context.clone(), gvr: Gvr::new("", "v1", "pods"), namespace: Some(ns.clone()), name: name.clone() };
    let cs = arr(spec.get("containers"));
    let server = match detect_container(spec) {
        Some(d) => Some(d),
        // CloudNativePG names its image freely
        None if labels.get("cnpg.io/cluster").is_some() => cs.first().map(|c| (s(c, "name").unwrap_or_default().to_string(), s(c, "image").unwrap_or_default().to_string(), DbEngine::Postgres, 5432)),
        None => None,
    };
    let mut found: Vec<Found> = Vec::new();
    if let Some(d) = server.clone() {
        found.push(server_target(state, &sess, &obj.context, &pod_ref, spec, &labels, d).await?);
    }
    // the app containers' env
    let server_container = server.as_ref().map(|d| d.0.clone());
    let mut externals: Vec<Found> = Vec::new();
    let apps: Vec<(String, String)> = cs
        .iter()
        .filter_map(|c| Some((s(c, "name")?.to_string(), s(c, "image").unwrap_or_default().to_string())))
        .filter(|(n, _)| Some(n) != server_container.as_ref())
        .take(MAX_APP_CONTAINERS)
        .collect();
    for (cname, image) in &apps {
        let Ok(loaded) = env::load(state, &obj.context, &pod_ref, Some(cname.as_str())).await else { continue };
        let warnings: Vec<String> = loaded.warnings.iter().map(|w| redact::clean_untrusted(w, 300)).collect();
        for (mut t, creds) in external_targets(&ns, &name, cname, image, &loaded.rows) {
            let ext = t.external.as_ref().map(|e| (e.host.clone(), e.provider));
            let same = |x: &Found| x.0.engine == t.engine && x.0.port == t.port && x.0.external.as_ref().map(|e| &e.host) == ext.as_ref().map(|e| &e.0);
            if externals.iter().any(same) {
                continue;
            }
            // localhost:5432 next to the server found above is that server
            if server.as_ref().is_some_and(|d| d.3 == t.port) && ext.as_ref().is_some_and(|e| e.1 == DbProvider::Sidecar) {
                continue;
            }
            t.notes.extend(warnings.iter().cloned());
            externals.push((t, creds));
        }
    }
    for e in &mut externals {
        resolve_service(&sess, &ns, e).await;
    }
    found.extend(externals);
    if found.is_empty() {
        return Err(BackendError::new(
            404,
            "NoDatabase",
            format!(
                "no Postgres or MySQL/MariaDB server found in pod {name}: no container has a database image, the engine's env or port 5432 / 3306, and no env names a database (DATABASE_URL, a JDBC URL, SPRING_DATASOURCE_URL, DB_HOST, PGHOST, MYSQL_HOST, ...)"
            ),
        ));
    }
    Ok(found)
}

/// What the human picks from: the first target, the rest in `others`.
fn shown(found: Vec<Found>) -> DbTarget {
    let mut it = found.into_iter().map(|(t, _)| t);
    let mut first = it.next().expect("detect_all returns at least one target");
    first.others = it.collect();
    first
}

pub async fn detect(state: &AppState, obj: &ObjRef) -> Result<DbTarget> {
    Ok(shown(detect_all(state, obj).await?))
}

/// The detected target a connect request names: the same server, or the same host and port.
fn is_requested(t: &DbTarget, req: &DbConnectRequest) -> bool {
    if t.engine != req.engine || t.port != req.port {
        return false;
    }
    match (&t.external, &req.external) {
        (None, None) => t.container == req.container || req.container.is_empty(),
        (Some(e), Some(r)) => e.host == r.host.trim().to_ascii_lowercase(),
        _ => false,
    }
}

// ───────────────────────── connect ─────────────────────────

/// As whom to log in.
struct Login<'a> {
    user: &'a str,
    password: Option<&'a str>,
}

/// A port-forward to the pod that lives until `cancel`; returns its data stream.
async fn pod_stream(sess: &Session, ns: &str, pod: &str, port: u16, cancel: CancellationToken) -> Result<impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static + use<>> {
    let pods: Api<Pod> = Api::namespaced(sess.client.clone(), ns);
    let mut fwd = timeout(CONNECT_TIMEOUT, pods.portforward(pod, &[port])).await.map_err(|_| timed_out("the port-forward"))??;
    let stream = fwd.take_stream(port).ok_or_else(|| BackendError::internal("port-forward stream missing"))?;
    tokio::spawn(async move {
        cancel.cancelled().await;
        fwd.abort();
    });
    Ok(stream)
}

/// Accepts any certificate: see the module docs (the stream is already inside the API server's tunnel).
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

fn pg_tls() -> Result<tokio_postgres_rustls::MakeRustlsConnect> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .map_err(|e| BackendError::internal(e.to_string()))?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(AnyCert(provider)))
        .with_no_client_auth();
    Ok(tokio_postgres_rustls::MakeRustlsConnect::new(config))
}

/// A route's stream as a named type: the TLS connector's future is not `Send` over `Box<dyn Io>`.
struct PgStream(BoxIo);

impl tokio::io::AsyncRead for PgStream {
    fn poll_read(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>, buf: &mut tokio::io::ReadBuf<'_>) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.0).poll_read(cx, buf)
    }
}

impl tokio::io::AsyncWrite for PgStream {
    fn poll_write(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>, buf: &[u8]) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.0).poll_write(cx, buf)
    }
    fn poll_flush(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.0).poll_flush(cx)
    }
    fn poll_shutdown(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.0).poll_shutdown(cx)
    }
}

async fn pg_connect(route: &Route, login: &Login<'_>, database: &str, cancel: CancellationToken) -> Result<tokio_postgres::Client> {
    let stream = PgStream(route.stream(cancel.clone()).await?);
    let mode = if route.tls_required() { SslMode::Require } else { SslMode::Prefer };
    pg_handshake(stream, login, database, cancel, &route.tls_name(), mode).await
}

/// The Postgres startup over any stream: TLS when the server offers it (asking for `tls_name`;
/// a must with `Require`), then authentication.
async fn pg_handshake<S>(stream: S, login: &Login<'_>, database: &str, cancel: CancellationToken, tls_name: &str, mode: SslMode) -> Result<tokio_postgres::Client>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    use tokio_postgres::tls::MakeTlsConnect;
    let mut cfg = tokio_postgres::Config::new();
    cfg.user(login.user).dbname(database).application_name("kns").ssl_mode(mode);
    if let Some(p) = login.password {
        cfg.password(p);
    }
    let mut make = pg_tls()?;
    // the error type is Infallible
    let Ok(tls) = <tokio_postgres_rustls::MakeRustlsConnect as MakeTlsConnect<S>>::make_tls_connect(&mut make, tls_name);
    let connected = timeout(CONNECT_TIMEOUT, cfg.connect_raw(stream, tls)).await;
    let (client, connection) = match connected {
        Ok(r) => r.map_err(pg_err)?,
        Err(_) => {
            cancel.cancel();
            return Err(timed_out("connecting to Postgres"));
        }
    };
    tokio::spawn(async move {
        tokio::select! {
            _ = connection => {}
            _ = cancel.cancelled() => {}
        }
    });
    Ok(client)
}

async fn my_connect(route: &Route, login: &Login<'_>, database: Option<&str>, cancel: CancellationToken) -> Result<mysql_async::Conn> {
    // a loopback listener for exactly one connection, piped to a stream of the route
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(|e| BackendError::internal(e.to_string()))?;
    let local = listener.local_addr().map_err(|e| BackendError::internal(e.to_string()))?.port();
    let (route2, cancel2) = (route.clone(), cancel.clone());
    tokio::spawn(async move {
        let accepted = tokio::select! {
            r = listener.accept() => r,
            _ = cancel2.cancelled() => return,
            _ = tokio::time::sleep(CONNECT_TIMEOUT) => return,
        };
        drop(listener);
        let Ok((mut tcp, _)) = accepted else { return };
        let Ok(mut stream) = route2.stream(cancel2.clone()).await else { return };
        tokio::select! {
            _ = copy_bidirectional(&mut tcp, &mut stream) => {}
            _ = cancel2.cancelled() => {}
        }
        cancel2.cancel();
    });
    let opts = mysql_async::OptsBuilder::default()
        .ip_or_hostname("127.0.0.1")
        .tcp_port(local)
        .prefer_socket(false)
        .user(Some(login.user))
        .pass(login.password)
        .db_name(database);
    match timeout(CONNECT_TIMEOUT, mysql_async::Conn::new(opts)).await {
        Ok(Ok(c)) => Ok(c),
        Ok(Err(e)) => {
            cancel.cancel();
            Err(my_err(e))
        }
        Err(_) => {
            cancel.cancel();
            Err(timed_out("connecting to MySQL"))
        }
    }
}

fn my_text(v: &mysql_async::Value) -> Option<String> {
    use mysql_async::Value;
    match v {
        Value::NULL => None,
        Value::Bytes(b) => Some(cut(&String::from_utf8_lossy(b))),
        other => Some(cut(other.as_sql(true).trim_matches('\''))),
    }
}

async fn my_strings(conn: &mut mysql_async::Conn, sql: &str, params: Vec<mysql_async::Value>) -> Result<Vec<Vec<Option<String>>>> {
    use mysql_async::prelude::Queryable;
    let rows: Vec<mysql_async::Row> = if params.is_empty() { conn.query(sql).await.map_err(my_err)? } else { conn.exec(sql, params).await.map_err(my_err)? };
    Ok(rows.iter().map(|r| (0..r.len()).map(|i| r.as_ref(i).and_then(my_text)).collect()).collect())
}

async fn databases(conn: &mut Conn) -> Result<Vec<String>> {
    match conn {
        Conn::Pg(c) => {
            let rows = c.query("SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY datname", &[]).await.map_err(pg_err)?;
            Ok(rows.iter().map(|r| r.get::<_, String>(0)).collect())
        }
        Conn::My(c) => Ok(my_strings(c, "SHOW DATABASES", vec![]).await?.into_iter().filter_map(|r| r.into_iter().next().flatten()).collect()),
        Conn::Closed => Err(BackendError::new(404, "DbClosed", "the connection is closed")),
    }
}

async fn server_version(conn: &mut Conn) -> String {
    match conn {
        Conn::Pg(c) => c.query_one("SHOW server_version", &[]).await.ok().and_then(|r| r.try_get::<_, String>(0).ok()).unwrap_or_default(),
        Conn::My(c) => my_strings(c, "SELECT VERSION()", vec![]).await.ok().and_then(|r| r.into_iter().next()).and_then(|r| r.into_iter().next().flatten()).unwrap_or_default(),
        Conn::Closed => String::new(),
    }
}

/// Opens a connection (a new stream) to `database`; a Postgres database that does not exist falls back to `postgres`.
async fn open(route: &Route, engine: DbEngine, login: &Login<'_>, database: Option<&str>) -> Result<(Conn, String, CancellationToken)> {
    match engine {
        DbEngine::Postgres => {
            let db = database.filter(|d| !d.is_empty()).unwrap_or(login.user).to_string();
            let cancel = CancellationToken::new();
            match pg_connect(route, login, &db, cancel.clone()).await {
                Ok(client) => Ok((Conn::Pg(client), db, cancel)),
                Err(e) if e.reason == "DbNoDatabase" && db != "postgres" => {
                    cancel.cancel();
                    let cancel = CancellationToken::new();
                    let client = pg_connect(route, login, "postgres", cancel.clone()).await?;
                    Ok((Conn::Pg(client), "postgres".into(), cancel))
                }
                Err(e) => {
                    cancel.cancel();
                    Err(e)
                }
            }
        }
        DbEngine::Mysql => {
            let cancel = CancellationToken::new();
            let db = database.filter(|d| !d.is_empty());
            let conn = my_connect(route, login, db, cancel.clone()).await?;
            Ok((Conn::My(conn), db.unwrap_or_default().to_string(), cancel))
        }
    }
}

/// Postgres or MySQL, from what the server does when a client connects: MySQL and MariaDB send
/// their handshake (or an error packet) first, Postgres waits for the client to speak.
async fn sniff_engine(route: &Route) -> Result<DbEngine> {
    use tokio::io::AsyncReadExt;
    let cancel = CancellationToken::new();
    let mut stream = route.stream(cancel.clone()).await?;
    let mut buf = [0u8; 5];
    let read = timeout(GREETING_WAIT, stream.read_exact(&mut buf)).await;
    drop(stream);
    cancel.cancel();
    Ok(engine_of_greeting(matches!(read, Ok(Ok(_))).then_some(&buf[..])))
}

/// What the first bytes a server sent (none in the wait: `None`) say it is. A MySQL packet is a
/// 3-byte length, a sequence number 0, then protocol 10 (or 9) or 0xff for an error (too many
/// connections, host blocked). Anything else, or nothing, is left to Postgres to accept or refuse.
fn engine_of_greeting(bytes: Option<&[u8]>) -> DbEngine {
    match bytes {
        Some([_, _, _, 0, 10 | 9 | 0xff, ..]) => DbEngine::Mysql,
        _ => DbEngine::Postgres,
    }
}

/// A tunnel to `host:port`: a relay shared with the other connections to it, or a direct one.
async fn tunnel_route(state: &AppState, context: &str, ns: &str, host: &str, port: u16, via: DbVia) -> Result<Route> {
    let host = relay::check_target(host, port)?;
    if via == DbVia::Direct {
        let tunnel = Tunnel::open(state, context, relay::Mode::Direct, &host, port, &CancellationToken::new()).await?;
        return Ok(Route::Tunnel(Arc::new(tunnel)));
    }
    let key = (context.to_string(), ns.to_string(), host.clone(), port);
    let pool = state.ext::<DbTunnels>();
    let _opening = pool.1.lock().await;
    let alive = lock(&pool.0).get(&key).and_then(Weak::upgrade).filter(|t| !t.is_closed());
    if let Some(tunnel) = alive {
        return Ok(Route::Tunnel(tunnel));
    }
    let tunnel = Arc::new(Tunnel::open(state, context, relay::Mode::Relay { namespace: ns.to_string() }, &host, port, &CancellationToken::new()).await?);
    let mut map = lock(&pool.0);
    map.retain(|_, w| w.strong_count() > 0);
    map.insert(key, Arc::downgrade(&tunnel));
    Ok(Route::Tunnel(tunnel))
}

/// A port-forward to a pod behind the in-cluster Service `host` names (or to the StatefulSet pod it names).
async fn service_route(state: &AppState, context: &str, home_ns: &str, host: &str, port: u16) -> Result<Route> {
    let cn = endpoints::cluster_name(host).ok_or_else(|| BackendError::invalid(format!("{host} is not a Service name of the cluster")))?;
    let ns = cn.namespace.clone().unwrap_or_else(|| home_ns.to_string());
    let sess = state.session(context).await?;
    let pods_gvr = Gvr::new("", "v1", "pods");
    if let Some(pod) = cn.pod {
        return Ok(Route::Pod { sess, ns, pod, port });
    }
    let svc_ref = ObjRef { context: context.to_string(), gvr: Gvr::new("", "v1", "services"), namespace: Some(ns.clone()), name: cn.service.clone() };
    let svc = sess.get(&api_path(&svc_ref.gvr, Some(&ns), Some(&cn.service))).await?;
    let mut first = None;
    let running: Vec<String> = objects::pods_for(state, &svc_ref).await?.into_iter().filter(|p| p.phase == "Running").take(12).map(|p| p.name).collect();
    for name in running {
        let Ok(pod) = sess.get(&api_path(&pods_gvr, Some(&ns), Some(&name))).await else { continue };
        let primary = pod.pointer("/metadata/labels").is_some_and(is_primary);
        let target = pod_spec(&pod).and_then(|spec| service_target_port(&svc, port, spec)).unwrap_or(port);
        if primary {
            first = Some((name, target));
            break;
        }
        first.get_or_insert((name, target));
    }
    let (pod, port) = first.ok_or_else(|| BackendError::new(404, "NotFound", format!("no running pod behind Service {}.{ns}", cn.service)))?;
    Ok(Route::Pod { sess, ns, pod, port })
}

/// The way to the server a connect request asks for.
async fn route_for(state: &AppState, req: &DbConnectRequest) -> Result<Route> {
    let ctx = &req.obj_ref.context;
    let ns = req.obj_ref.ns().ok_or_else(|| BackendError::invalid("the object has no namespace"))?;
    match &req.external {
        Some(r) if r.via == DbVia::Service => service_route(state, ctx, ns, &r.host, req.port).await,
        Some(r) if matches!(r.via, DbVia::Relay | DbVia::Direct) => tunnel_route(state, ctx, ns, &r.host, req.port, r.via).await,
        // the server's pod, or a sidecar of the app's
        _ => Ok(Route::Pod { sess: state.session(ctx).await?, ns: ns.to_string(), pod: req.obj_ref.name.clone(), port: req.port }),
    }
}

pub async fn connect(state: &AppState, req: DbConnectRequest) -> Result<DbSession> {
    sweep(state).await;
    // a password the human did not type is read again from the credential's source, for the
    // server or host it was found for only
    let password = match &req.password {
        Some(p) => Some(p.clone()),
        None => {
            let found = detect_all(state, &req.obj_ref).await?;
            let creds = found.into_iter().find(|(t, _)| is_requested(t, &req)).map(|(_, creds)| creds).unwrap_or_default();
            match &req.password_key {
                // a typed user with a password the env holds without one (DB_PASSWORD): kept as a
                // cred with no user whose `from` is the key (external_targets)
                Some(key) => {
                    let c = creds.into_iter().find(|c| c.shown.user.is_empty() && c.shown.from.as_deref() == Some(key.as_str()));
                    Some(c.and_then(|c| c.password).ok_or_else(|| BackendError::invalid(format!("no password in {key} for this database")))?)
                }
                None => creds.into_iter().find(|c| !c.shown.user.is_empty() && c.shown.user == req.user).and_then(|c| c.password),
            }
        }
    };
    let route = route_for(state, &req).await?;
    // the env does not say Postgres or MySQL: the server does
    let engine = match &req.external {
        Some(r) if r.engine_guessed => match sniff_engine(&route).await {
            Ok(e) => e,
            Err(e) => {
                let e = route.explain(e).await;
                linger(route);
                return Err(e);
            }
        },
        _ => req.engine,
    };
    let login = Login { user: &req.user, password: password.as_deref() };
    let (mut conn, database, cancel) = match open(&route, engine, &login, req.database.as_deref()).await {
        Ok(x) => x,
        Err(e) => {
            let e = route.explain(e).await;
            linger(route);
            return Err(e);
        }
    };
    let version = server_version(&mut conn).await;
    let dbs = databases(&mut conn).await.unwrap_or_default();
    let id = state.next_id("db-");
    let dc = Arc::new(DbConn {
        engine,
        context: req.obj_ref.context.clone(),
        via: req.external.as_ref().map(|r| r.via),
        relay: route.relay(),
        route: Mutex::new(Some(route)),
        user: req.user.clone(),
        password,
        database: Mutex::new(database.clone()),
        conn: tokio::sync::Mutex::new(conn),
        tunnel: Mutex::new(cancel),
        used: Mutex::new(Instant::now()),
    });
    let session = dc.session(&id, database, redact::clean_untrusted(&version, 200), dbs);
    lock(&state.ext::<DbSessions>().0).insert(id, dc);
    Ok(session)
}

/// Switches the database: Postgres reconnects (the same way), MySQL changes the default schema.
pub async fn use_database(state: &AppState, id: &str, database: &str) -> Result<DbSession> {
    let dc = session_of(state, id)?;
    let mut guard = dc.conn.lock().await;
    match dc.engine {
        DbEngine::Postgres => {
            let route = lock(&dc.route).clone().ok_or_else(|| BackendError::new(404, "DbClosed", "the connection is closed"))?;
            let login = Login { user: &dc.user, password: dc.password.as_deref() };
            let (conn, db, cancel) = open(&route, dc.engine, &login, Some(database)).await?;
            if db != database {
                cancel.cancel();
                return Err(BackendError::new(404, "DbNoDatabase", format!("database {database} does not exist")));
            }
            dc.close_tunnel();
            *guard = conn;
            *lock(&dc.tunnel) = cancel;
        }
        DbEngine::Mysql => {
            use mysql_async::prelude::Queryable;
            let Conn::My(c) = &mut *guard else { return Err(BackendError::new(404, "DbClosed", "the connection is closed")) };
            c.query_drop(format!("USE {}", quote_ident(DbEngine::Mysql, database))).await.map_err(my_err)?;
        }
    }
    *lock(&dc.database) = database.to_string();
    let version = server_version(&mut guard).await;
    let dbs = databases(&mut guard).await.unwrap_or_default();
    Ok(dc.session(id, database.to_string(), version, dbs))
}

async fn shut(dc: &DbConn) {
    let mut g = dc.conn.lock().await;
    if let Conn::My(c) = std::mem::replace(&mut *g, Conn::Closed) {
        let _ = timeout(Duration::from_secs(2), c.disconnect()).await;
    }
    dc.close_tunnel();
    // the last connection through a relay deletes it
    let route = lock(&dc.route).take();
    drop(route);
}

pub async fn close(state: &AppState, id: &str) -> Result<()> {
    let dc = lock(&state.ext::<DbSessions>().0).remove(id);
    if let Some(dc) = dc {
        shut(&dc).await;
    }
    Ok(())
}

/// Closes sessions that were left open (a reloaded window).
async fn sweep(state: &AppState) {
    let stale: Vec<Arc<DbConn>> = {
        let s = state.ext::<DbSessions>();
        let mut map = lock(&s.0);
        let ids: Vec<String> = map.iter().filter(|(_, c)| lock(&c.used).elapsed() > IDLE_CLOSE).map(|(k, _)| k.clone()).collect();
        ids.iter().filter_map(|k| map.remove(k)).collect()
    };
    for dc in stale {
        shut(&dc).await;
    }
}

// ───────────────────────── browse ─────────────────────────

/// Columns sent for completion at most: a schema with more gets completion of the first ones.
const MAX_COMPLETION_COLUMNS: usize = 20_000;

/// (schema, table, column, type) rows, in table order, onto the tables they belong to.
fn add_columns(by: &mut [DbSchemaEntry], rows: Vec<[String; 4]>) {
    for [schema, table, name, type_name] in rows {
        if let Some(t) = by.iter_mut().find(|e| e.name == schema).and_then(|e| e.tables.iter_mut().find(|t| t.name == table)) {
            t.columns.push(DbColumnName { name, type_name });
        }
    }
}

pub async fn schema(state: &AppState, id: &str) -> Result<DbSchema> {
    let dc = session_of(state, id)?;
    let mut guard = dc.conn.lock().await;
    let mut by: Vec<DbSchemaEntry> = Vec::new();
    let mut add = |schema: String, t: DbTableEntry| match by.iter_mut().find(|e| e.name == schema) {
        Some(e) => e.tables.push(t),
        None => by.push(DbSchemaEntry { name: schema, tables: vec![t] }),
    };
    match &mut *guard {
        Conn::Pg(c) => {
            // schemas without tables are listed too (the app's schema may still be empty)
            let schemas = c
                .query("SELECT nspname FROM pg_namespace WHERE nspname NOT IN ('pg_catalog','information_schema') AND nspname NOT LIKE 'pg\\_toast%' AND nspname NOT LIKE 'pg\\_temp%' ORDER BY nspname", &[])
                .await
                .map_err(pg_err)?;
            let rows = c
                .query(
                    "SELECT n.nspname, c.relname, c.relkind::text, CASE WHEN c.relkind IN ('r','m','p') THEN c.reltuples::bigint END \
                     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
                     WHERE c.relkind IN ('r','v','m','p','f') AND NOT c.relispartition AND n.nspname NOT IN ('pg_catalog','information_schema') \
                     AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%' ORDER BY 1, 2",
                    &[],
                )
                .await
                .map_err(pg_err)?;
            for r in &schemas {
                let name: String = r.get(0);
                add(name.clone(), DbTableEntry { name: String::new(), kind: String::new(), rows: None, columns: vec![] });
            }
            for r in &rows {
                let kind = match r.get::<_, String>(2).as_str() {
                    "r" => "table",
                    "v" => "view",
                    "m" => "matview",
                    "p" => "partitioned",
                    "f" => "foreign",
                    _ => "table",
                };
                // -1: never analyzed
                let rows: Option<i64> = r.get::<_, Option<i64>>(3).filter(|n| *n >= 0);
                add(r.get(0), DbTableEntry { name: r.get(1), kind: kind.into(), rows, columns: vec![] });
            }
        }
        Conn::My(c) => {
            let rows = my_strings(
                c,
                "SELECT table_schema, table_name, table_type, table_rows FROM information_schema.tables \
                 WHERE table_schema NOT IN ('information_schema','performance_schema','mysql','sys') ORDER BY table_schema, table_name",
                vec![],
            )
            .await?;
            for d in databases(&mut guard).await.unwrap_or_default() {
                if !["information_schema", "performance_schema", "mysql", "sys"].contains(&d.as_str()) {
                    add(d, DbTableEntry { name: String::new(), kind: String::new(), rows: None, columns: vec![] });
                }
            }
            for r in rows {
                let get = |i: usize| r.get(i).cloned().flatten().unwrap_or_default();
                let kind = if get(2).contains("VIEW") { "view" } else { "table" };
                add(get(0), DbTableEntry { name: get(1), kind: kind.into(), rows: r.get(3).cloned().flatten().and_then(|n| n.parse().ok()), columns: vec![] });
            }
        }
        Conn::Closed => return Err(BackendError::new(404, "DbClosed", "the connection is closed")),
    }
    // the placeholders that kept empty schemas
    for e in &mut by {
        e.tables.retain(|t| !t.name.is_empty());
    }
    // every column, for completion; a database the user cannot read the catalog of has none
    let columns = match &mut *guard {
        Conn::Pg(c) => c
            .query(
                &format!(
                    "SELECT n.nspname, c.relname, a.attname, format_type(a.atttypid, a.atttypmod) \
                     FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace \
                     WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r','v','m','p','f') AND NOT c.relispartition \
                     AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%' \
                     ORDER BY n.nspname, c.relname, a.attnum LIMIT {MAX_COMPLETION_COLUMNS}"
                ),
                &[],
            )
            .await
            .map(|rows| rows.iter().map(|r| [r.get::<_, String>(0), r.get(1), r.get(2), r.get(3)]).collect::<Vec<_>>())
            .unwrap_or_default(),
        Conn::My(c) => my_strings(
            c,
            &format!(
                "SELECT table_schema, table_name, column_name, column_type FROM information_schema.columns \
                 WHERE table_schema NOT IN ('information_schema','performance_schema','mysql','sys') \
                 ORDER BY table_schema, table_name, ordinal_position LIMIT {MAX_COMPLETION_COLUMNS}"
            ),
            vec![],
        )
        .await
        .map(|rows| rows.into_iter().map(|r| std::array::from_fn(|i| r.get(i).cloned().flatten().unwrap_or_default())).collect::<Vec<[String; 4]>>())
        .unwrap_or_default(),
        Conn::Closed => vec![],
    };
    add_columns(&mut by, columns);
    Ok(DbSchema { schemas: by })
}

pub async fn table_info(state: &AppState, req: &DbTableRequest) -> Result<DbTableInfo> {
    let dc = session_of(state, &req.session)?;
    let mut guard = dc.conn.lock().await;
    match &mut *guard {
        Conn::Pg(c) => {
            let rel = format!("{}.{}", quote_ident(DbEngine::Postgres, &req.schema), quote_ident(DbEngine::Postgres, &req.table));
            let cols = c
                .query(
                    "SELECT a.attname::text, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull, pg_get_expr(d.adbin, d.adrelid), \
                     COALESCE((SELECT true FROM pg_index i WHERE i.indrelid = a.attrelid AND i.indisprimary AND a.attnum = ANY(i.indkey)), false) \
                     FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum \
                     WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum",
                    &[&rel],
                )
                .await
                .map_err(pg_err)?;
            let idx = c.query("SELECT indexname::text, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname", &[&req.schema, &req.table]).await.map_err(pg_err)?;
            Ok(DbTableInfo {
                columns: cols.iter().map(|r| DbColumn { name: r.get(0), type_name: r.get(1), nullable: r.get(2), default: r.get(3), primary_key: r.get(4) }).collect(),
                indexes: idx.iter().map(|r| DbIndex { name: r.get(0), definition: r.get(1) }).collect(),
            })
        }
        Conn::My(c) => {
            let p = || vec![mysql_async::Value::from(req.schema.clone()), mysql_async::Value::from(req.table.clone())];
            let cols = my_strings(
                c,
                "SELECT column_name, column_type, is_nullable, column_default, column_key, extra FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position",
                p(),
            )
            .await?;
            let idx = my_strings(
                c,
                "SELECT index_name, MIN(non_unique), GROUP_CONCAT(column_name ORDER BY seq_in_index SEPARATOR ', ') FROM information_schema.statistics \
                 WHERE table_schema = ? AND table_name = ? GROUP BY index_name ORDER BY index_name",
                p(),
            )
            .await?;
            let g = |r: &Vec<Option<String>>, i: usize| r.get(i).cloned().flatten();
            Ok(DbTableInfo {
                columns: cols
                    .iter()
                    .map(|r| {
                        let extra = g(r, 5).filter(|e| !e.is_empty());
                        DbColumn {
                            name: g(r, 0).unwrap_or_default(),
                            type_name: g(r, 1).unwrap_or_default(),
                            nullable: g(r, 2).as_deref() == Some("YES"),
                            default: g(r, 3).or(extra),
                            primary_key: g(r, 4).as_deref() == Some("PRI"),
                        }
                    })
                    .collect(),
                indexes: idx
                    .iter()
                    .map(|r| {
                        let name = g(r, 0).unwrap_or_default();
                        let unique = g(r, 1).as_deref() == Some("0");
                        DbIndex { definition: format!("{}INDEX {} ({})", if unique { "UNIQUE " } else { "" }, quote_ident(DbEngine::Mysql, &name), g(r, 2).unwrap_or_default()), name }
                    })
                    .collect(),
            })
        }
        Conn::Closed => Err(BackendError::new(404, "DbClosed", "the connection is closed")),
    }
}

// ───────────────────────── queries ─────────────────────────

/// Runs one statement inside a transaction (read-only and rolled back unless `write`).
async fn pg_run(c: &tokio_postgres::Client, sql: &str, write: bool, limit: usize) -> Result<DbResult> {
    use tokio_postgres::SimpleQueryMessage as M;
    let started = Instant::now();
    // the server parses it first: exactly one statement, and its column types
    let stmt = c.prepare(sql).await.map_err(pg_err)?;
    let types: Vec<(String, String)> = stmt.columns().iter().map(|col| (col.name().to_string(), col.type_().name().to_string())).collect();
    let begin = format!("BEGIN {}; SET LOCAL statement_timeout = {STATEMENT_TIMEOUT_MS}", if write { "READ WRITE" } else { "READ ONLY" });
    c.batch_execute(&begin).await.map_err(pg_err)?;
    let kw = first_keyword(sql);
    // a cursor fetches only what is shown, for statements that can have one
    let cursor = matches!(kw.as_str(), "select" | "values" | "table") || (kw == "with" && !write);
    let run = async {
        if cursor {
            c.batch_execute(&format!("DECLARE kns_cursor NO SCROLL CURSOR FOR {sql}")).await?;
            c.simple_query(&format!("FETCH {} FROM kns_cursor", limit + 1)).await
        } else {
            c.simple_query(sql).await
        }
    }
    .await;
    let msgs = match run {
        Ok(m) => m,
        Err(e) => {
            let _ = c.batch_execute("ROLLBACK").await;
            return Err(pg_err(e));
        }
    };
    let end = if write { "COMMIT" } else { "ROLLBACK" };
    c.batch_execute(end).await.map_err(pg_err)?;
    let mut columns: Vec<DbResultColumn> = types.iter().map(|(n, t)| DbResultColumn { name: n.clone(), type_name: Some(t.clone()) }).collect();
    let mut rows = Vec::new();
    let mut truncated = false;
    let mut count = None;
    for m in msgs {
        match m {
            M::RowDescription(desc) if columns.is_empty() => {
                columns = desc.iter().map(|d| DbResultColumn { name: d.name().to_string(), type_name: None }).collect();
            }
            M::Row(r) => {
                if rows.len() >= limit {
                    truncated = true;
                    continue;
                }
                rows.push((0..r.len()).map(|i| r.get(i).map(cut)).collect());
            }
            M::CommandComplete(n) => count = Some(n),
            _ => {}
        }
    }
    let n = if cursor { rows.len() as u64 } else { count.unwrap_or(rows.len() as u64) };
    let affected = if columns.is_empty() { count } else { None };
    Ok(DbResult {
        columns,
        rows,
        truncated,
        affected,
        command: (!kw.is_empty()).then(|| format!("{} {n}{}", kw.to_ascii_uppercase(), if truncated { "+" } else { "" })),
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

async fn my_run(c: &mut mysql_async::Conn, sql: &str, write: bool, limit: usize) -> Result<DbResult> {
    use mysql_async::prelude::Queryable;
    let started = Instant::now();
    // one statement: the server prepares it (some statements cannot be prepared, and are one statement)
    match c.prep(sql).await {
        Ok(stmt) => {
            let _ = c.close(stmt).await;
        }
        Err(mysql_async::Error::Server(e)) if e.code == 1295 => {}
        Err(e) => return Err(my_err(e)),
    }
    c.query_drop(format!("SET SESSION sql_select_limit = {}", limit + 1)).await.map_err(my_err)?;
    c.query_drop(if write { "START TRANSACTION READ WRITE" } else { "START TRANSACTION READ ONLY" }).await.map_err(my_err)?;
    type Rows = (Vec<DbResultColumn>, Vec<Vec<Option<String>>>, u64);
    let outcome: std::result::Result<Rows, mysql_async::Error> = async {
        let mut result = c.query_iter(sql).await?;
        let columns: Vec<DbResultColumn> = result
            .columns_ref()
            .iter()
            .map(|col| DbResultColumn { name: col.name_str().to_string(), type_name: Some(format!("{:?}", col.column_type()).trim_start_matches("MYSQL_TYPE_").to_ascii_lowercase()) })
            .collect();
        let rows: Vec<mysql_async::Row> = result.collect().await?;
        let affected = result.affected_rows();
        drop(result);
        Ok((columns, rows.iter().map(|r| (0..r.len()).map(|i| r.as_ref(i).and_then(my_text)).collect()).collect(), affected))
    }
    .await;
    let end = match (&outcome, write) {
        (Ok(_), true) => "COMMIT",
        _ => "ROLLBACK",
    };
    let finish = c.query_drop(end).await;
    let _ = c.query_drop("SET SESSION sql_select_limit = DEFAULT").await;
    let (columns, mut rows, affected) = outcome.map_err(my_err)?;
    finish.map_err(my_err)?;
    let truncated = rows.len() > limit;
    rows.truncate(limit);
    let kw = first_keyword(sql);
    let has_rows = !columns.is_empty();
    let n = if has_rows { rows.len() as u64 } else { affected };
    Ok(DbResult {
        columns,
        rows,
        truncated,
        affected: (!has_rows).then_some(affected),
        command: (!kw.is_empty()).then(|| format!("{} {n}{}", kw.to_ascii_uppercase(), if truncated { "+" } else { "" })),
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

async fn run(dc: &DbConn, sql: &str, write: bool, limit: usize) -> Result<DbResult> {
    let mut guard = dc.conn.lock().await;
    match &mut *guard {
        Conn::Pg(c) => pg_run(c, sql, write, limit).await,
        Conn::My(c) => my_run(c, sql, write, limit).await,
        Conn::Closed => Err(BackendError::new(404, "DbClosed", "the connection is closed")),
    }
}

pub async fn rows(state: &AppState, req: &DbRowsRequest) -> Result<DbResult> {
    let dc = session_of(state, &req.session)?;
    let limit = req.limit.clamp(1, 1000) as usize;
    let mut r = run(&dc, &rows_sql(dc.engine, req), false, limit).await?;
    r.command = None;
    Ok(r)
}

pub async fn query(state: &AppState, req: &DbQueryRequest) -> Result<DbResult> {
    let dc = session_of(state, &req.session)?;
    let sql = req.sql.trim().trim_end_matches(';').trim();
    if sql.is_empty() {
        return Err(BackendError::invalid("no statement"));
    }
    if req.write {
        let flags = crate::ctxflags::effective(state, &dc.context)?;
        if flags.read_only {
            return Err(BackendError::new(403, "ReadOnly", format!("{} is read-only: writes to the database are off", dc.context)));
        }
        let expected = dc.database();
        if flags.protected && !env::confirm_text_ok(&expected, req.confirm_text.as_deref()) {
            return Err(BackendError::new(409, "ConfirmText", format!("{} is a protected context: type {expected} to write", dc.context)));
        }
    } else if !is_read_statement(dc.engine, sql) {
        let kw = first_keyword(sql).to_ascii_uppercase();
        return Err(BackendError::new(403, "DbReadOnly", format!("{kw} can change data: turn writes on to run it (the view is read-only)")));
    }
    run(&dc, sql, req.write, result_limit(req.limit)).await
}

pub mod cmd {
    use crate::{
        contract::{DbConnectRequest, DbDetectRequest, DbQueryRequest, DbResult, DbRowsRequest, DbSchema, DbSession, DbTableInfo, DbTableRequest, DbTarget},
        ipc::Result,
        state::AppState,
    };

    #[tauri::command]
    pub async fn db_detect(state: tauri::State<'_, AppState>, req: DbDetectRequest) -> Result<DbTarget> {
        super::detect(&state, &req.obj_ref).await
    }
    #[tauri::command]
    pub async fn db_connect(state: tauri::State<'_, AppState>, req: DbConnectRequest) -> Result<DbSession> {
        super::connect(&state, req).await
    }
    #[tauri::command]
    pub async fn db_use(state: tauri::State<'_, AppState>, session: String, database: String) -> Result<DbSession> {
        super::use_database(&state, &session, &database).await
    }
    #[tauri::command]
    pub async fn db_close(state: tauri::State<'_, AppState>, session: String) -> Result<()> {
        super::close(&state, &session).await
    }
    #[tauri::command]
    pub async fn db_schema(state: tauri::State<'_, AppState>, session: String) -> Result<DbSchema> {
        super::schema(&state, &session).await
    }
    #[tauri::command]
    pub async fn db_table(state: tauri::State<'_, AppState>, req: DbTableRequest) -> Result<DbTableInfo> {
        super::table_info(&state, &req).await
    }
    #[tauri::command]
    pub async fn db_rows(state: tauri::State<'_, AppState>, req: DbRowsRequest) -> Result<DbResult> {
        super::rows(&state, &req).await
    }
    #[tauri::command]
    pub async fn db_query(state: tauri::State<'_, AppState>, req: DbQueryRequest) -> Result<DbResult> {
        super::query(&state, &req).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::EnvSource;
    use serde_json::json;

    fn env(pairs: &[(&str, &str, Option<&str>)]) -> Vec<RawEnv> {
        pairs
            .iter()
            .map(|(k, v, from)| RawEnv { key: k.to_string(), source: if from.is_some() { EnvSource::Secret } else { EnvSource::Literal }, from: from.map(str::to_string), value: Some(v.to_string()) })
            .collect()
    }

    #[test]
    fn images() {
        for (img, want) in [
            ("postgres:17", Some(DbEngine::Postgres)),
            ("docker.io/bitnami/postgresql:16.4.0-debian-12-r0", Some(DbEngine::Postgres)),
            ("ghcr.io/cloudnative-pg/postgresql:16.3", Some(DbEngine::Postgres)),
            ("timescale/timescaledb-ha:pg16", Some(DbEngine::Postgres)),
            ("registry.opensource.zalan.do/acid/spilo-16:3.3-p1", Some(DbEngine::Postgres)),
            ("pgvector/pgvector:pg17", Some(DbEngine::Postgres)),
            ("localhost:5000/postgres", Some(DbEngine::Postgres)),
            ("mysql:8.4", Some(DbEngine::Mysql)),
            ("mariadb@sha256:abc", Some(DbEngine::Mysql)),
            ("percona/percona-server:8.0", Some(DbEngine::Mysql)),
            ("quay.io/prometheuscommunity/postgres-exporter:v0.15.0", None),
            ("bitnami/pgbouncer:1", None),
            ("dpage/pgadmin4", None),
            ("ghcr.io/cloudnative-pg/cloudnative-pg:1.24", None),
            ("prom/mysqld-exporter", None),
            ("mysql/mysql-router:8", None),
            ("nginx:1.27", None),
        ] {
            assert_eq!(engine_of_image(img), want, "{img}");
        }
    }

    #[test]
    fn container_by_image_then_env_then_port() {
        let spec = json!({ "containers": [
            { "name": "exporter", "image": "postgres-exporter", "ports": [{ "containerPort": 9187 }] },
            { "name": "db", "image": "bitnami/postgresql:16", "ports": [{ "name": "tcp-postgresql", "containerPort": 5433 }] },
        ]});
        assert_eq!(detect_container(&spec), Some(("db".into(), "bitnami/postgresql:16".into(), DbEngine::Postgres, 5433)));
        let spec = json!({ "containers": [{ "name": "app", "image": "registry/acme/db:1", "env": [{ "name": "MARIADB_ROOT_PASSWORD", "value": "x" }] }]});
        assert_eq!(detect_container(&spec).map(|d| (d.2, d.3)), Some((DbEngine::Mysql, 3306)));
        let spec = json!({ "containers": [{ "name": "app", "image": "acme/db:1", "ports": [{ "containerPort": 5432 }] }]});
        assert_eq!(detect_container(&spec).map(|d| d.2), Some(DbEngine::Postgres));
        assert_eq!(detect_container(&json!({ "containers": [{ "name": "web", "image": "nginx" }] })), None);
    }

    #[test]
    fn postgres_credentials() {
        let c = env_credentials(DbEngine::Postgres, &env(&[("POSTGRES_USER", "app", None), ("POSTGRES_PASSWORD", "s3", Some("secret/pg:password")), ("POSTGRES_DB", "shop", None)]));
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].shown, DbCredential { user: "app".into(), database: Some("shop".into()), from: Some("env POSTGRES_PASSWORD (secret/pg:password)".into()) });
        assert_eq!(c[0].password.as_deref(), Some("s3"));
        // no POSTGRES_DB: the database is named like the user
        let c = env_credentials(DbEngine::Postgres, &env(&[("POSTGRES_USER", "app", None), ("POSTGRES_PASSWORD", "s3", None)]));
        assert_eq!(c[0].shown.database.as_deref(), Some("app"));
        // Bitnami: custom user and the superuser's own password
        let c = env_credentials(DbEngine::Postgres, &env(&[("POSTGRESQL_USERNAME", "app", None), ("POSTGRESQL_PASSWORD", "a", None), ("POSTGRESQL_POSTGRES_PASSWORD", "root", None)]));
        assert_eq!(c.iter().map(|c| (c.shown.user.as_str(), c.password.as_deref())).collect::<Vec<_>>(), vec![("app", Some("a")), ("postgres", Some("root"))]);
        // nothing: postgres without a password
        let c = env_credentials(DbEngine::Postgres, &[]);
        assert_eq!(c, vec![Cred { shown: DbCredential { user: "postgres".into(), database: None, from: None }, password: None }]);
        // an empty value does not count
        let c = env_credentials(DbEngine::Postgres, &env(&[("POSTGRES_PASSWORD", "", None)]));
        assert_eq!(c[0].password, None);
    }

    #[test]
    fn mysql_credentials() {
        let c = env_credentials(DbEngine::Mysql, &env(&[("MYSQL_USER", "app", None), ("MYSQL_PASSWORD", "a", Some("secret/db:pw")), ("MYSQL_ROOT_PASSWORD", "r", Some("secret/db:root")), ("MYSQL_DATABASE", "shop", None)]));
        assert_eq!(c.iter().map(|c| (c.shown.user.as_str(), c.password.as_deref(), c.shown.database.as_deref())).collect::<Vec<_>>(), vec![("app", Some("a"), Some("shop")), ("root", Some("r"), Some("shop"))]);
        let c = env_credentials(DbEngine::Mysql, &env(&[("MARIADB_ALLOW_EMPTY_ROOT_PASSWORD", "yes", None)]));
        assert_eq!(c[0].shown.user, "root");
        assert_eq!(c[0].password, None);
        assert_eq!(env_credentials(DbEngine::Mysql, &[]).len(), 1);
    }

    #[test]
    fn password_files_from_mounted_secrets() {
        let spec = json!({ "volumes": [
            { "name": "creds", "secret": { "secretName": "pg-creds" } },
            { "name": "picked", "secret": { "secretName": "other", "items": [{ "key": "root-pw", "path": "root" }] } },
        ]});
        let c = json!({ "name": "db", "volumeMounts": [{ "name": "creds", "mountPath": "/run/secrets/pg" }, { "name": "picked", "mountPath": "/etc/x/" }] });
        let e = env(&[("POSTGRES_PASSWORD_FILE", "/run/secrets/pg/password", None), ("MYSQL_ROOT_PASSWORD_FILE", "/etc/x/root", None), ("OTHER_FILE", "/nowhere/x", None)]);
        assert_eq!(
            file_refs(&spec, &c, &e),
            vec![("POSTGRES_PASSWORD".into(), "pg-creds".into(), "password".into()), ("MYSQL_ROOT_PASSWORD".into(), "other".into(), "root-pw".into())]
        );
    }

    #[test]
    fn databases_an_app_env_names() {
        let aurora = "payments.cluster-c9xyz.eu-west-1.rds.amazonaws.com";
        let e = env(&[
            ("DB_HOST", aurora, Some("configmap/api")),
            ("DB_PORT", "5432", None),
            ("DB_USER", "app", None),
            ("DB_PASSWORD", "s3", Some("secret/api-db:password")),
            ("DB_NAME", "payments", None),
            ("READER_DATABASE_URL", "postgres://ro:pw2@payments.cluster-ro-c9xyz.eu-west-1.rds.amazonaws.com/payments", None),
            ("LOG_LEVEL", "info", None),
        ]);
        let found = external_targets("payments", "api-0", "api", "acme/api:1", &e);
        assert_eq!(found.len(), 2, "{found:?}");
        let (t, creds) = &found[0];
        let x = t.external.as_ref().unwrap();
        assert_eq!((x.host.as_str(), x.provider, x.label.as_str(), x.region.as_deref()), (aurora, DbProvider::Aurora, "Amazon Aurora PostgreSQL (writer)", Some("eu-west-1")));
        assert_eq!(x.via, vec![DbVia::Relay, DbVia::Direct]);
        assert_eq!(x.keys.first().map(String::as_str), Some("DB_HOST"));
        assert_eq!((t.engine, t.port, t.pod.as_str(), t.container.as_str()), (DbEngine::Postgres, 5432, "api-0", "api"));
        assert_eq!(t.credentials, vec![DbCredential { user: "app".into(), database: Some("payments".into()), from: Some("env DB_PASSWORD (secret/api-db:password)".into()) }]);
        assert_eq!(creds[0].password.as_deref(), Some("s3"));
        // the reader endpoint comes after the writer
        let (r, rc) = &found[1];
        assert_eq!(r.external.as_ref().unwrap().provider, DbProvider::AuroraReader);
        assert_eq!((rc[0].shown.user.as_str(), rc[0].password.as_deref()), ("ro", Some("pw2")));
        // the serialized target carries no password
        let json = serde_json::to_string(&found.iter().map(|f| f.0.clone()).collect::<Vec<_>>()).unwrap();
        assert!(!json.contains("s3") && !json.contains("pw2"), "{json}");
    }

    #[test]
    fn app_env_variants() {
        // JDBC to RDS MySQL with Spring's user and password keys
        let e = env(&[
            ("SPRING_DATASOURCE_URL", "jdbc:mysql://orders.abcdefgh.us-east-1.rds.amazonaws.com:3306/orders?useSSL=true", None),
            ("SPRING_DATASOURCE_USERNAME", "orders", None),
            ("SPRING_DATASOURCE_PASSWORD", "pw", Some("secret/orders:pw")),
        ]);
        let f = external_targets("ns", "p", "c", "i", &e);
        assert_eq!(f.len(), 1);
        let x = f[0].0.external.as_ref().unwrap();
        assert_eq!((f[0].0.engine, x.provider, x.label.as_str()), (DbEngine::Mysql, DbProvider::Rds, "Amazon RDS for MySQL"));
        assert_eq!(f[0].1[0].password.as_deref(), Some("pw"));
        // a Service in the cluster, a sidecar, an RDS Proxy with IAM auth and no user
        let e = env(&[("DATABASE_URL", "postgres://u:p@orders-db.shop.svc.cluster.local:5432/orders", None)]);
        let x = external_targets("ns", "p", "c", "i", &e).remove(0).0.external.unwrap();
        assert_eq!((x.provider, x.via.clone()), (DbProvider::Cluster, vec![DbVia::Relay]));
        let e = env(&[("PGHOST", "127.0.0.1"), ("PGUSER", "app")].map(|(k, v)| (k, v, None)));
        let x = external_targets("ns", "p", "c", "i", &e).remove(0).0.external.unwrap();
        assert_eq!((x.provider, x.via), (DbProvider::Sidecar, vec![DbVia::Pod]));
        let e = env(&[("DB_HOST", "api.proxy-c9xyz.eu-west-1.rds.amazonaws.com", None), ("DB_PORT", "5432", None), ("DB_IAM_AUTH", "true", None)]);
        let (t, creds) = external_targets("ns", "p", "c", "i", &e).remove(0);
        assert_eq!(t.external.as_ref().map(|x| (x.provider, x.iam_auth)), Some((DbProvider::RdsProxy, true)));
        assert!(creds.is_empty());
        assert!(t.notes.iter().any(|n| n.contains("IAM")) && t.notes.iter().any(|n| n.contains("no user")), "{:?}", t.notes);
        // nothing that names a database
        assert!(external_targets("ns", "p", "c", "i", &env(&[("REDIS_URL", "redis://cache:6379", None), ("PORT", "8080", None)])).is_empty());
    }

    #[test]
    fn external_name_services() {
        let svc = json!({ "metadata": { "name": "orders-db", "namespace": "shop" }, "spec": { "type": "ExternalName", "externalName": "Orders.Cluster-Abc.eu-north-1.rds.amazonaws.com.", "ports": [{ "port": 5432 }] } });
        let t = external_name_target(&svc).unwrap();
        let x = t.external.as_ref().unwrap();
        assert_eq!((t.engine, t.port, t.pod.as_str(), t.namespace.as_str()), (DbEngine::Postgres, 5432, "", "shop"));
        assert_eq!((x.host.as_str(), x.provider, x.service.as_deref()), ("orders.cluster-abc.eu-north-1.rds.amazonaws.com", DbProvider::Aurora, Some("orders-db.shop")));
        assert!(t.credentials.is_empty());
        // no port: the engine from the name
        let svc = json!({ "metadata": { "name": "legacy-mysql", "namespace": "x" }, "spec": { "type": "ExternalName", "externalName": "db.example.com" } });
        assert_eq!(external_name_target(&svc).map(|t| (t.engine, t.port)), Some((DbEngine::Mysql, 3306)));
        let svc = json!({ "metadata": { "name": "api", "namespace": "x" }, "spec": { "type": "ExternalName", "externalName": "api.example.com", "ports": [{ "port": 443 }] } });
        assert_eq!(external_name_target(&svc), None);
        let svc = json!({ "metadata": { "name": "pg", "namespace": "x" }, "spec": { "type": "ExternalName", "externalName": "bad host;x" } });
        assert_eq!(external_name_target(&svc), None);
    }

    #[test]
    fn service_ports() {
        let svc = json!({ "spec": { "ports": [{ "name": "pg", "port": 5432, "targetPort": "postgresql" }, { "port": 9187, "targetPort": 9187 }] } });
        let spec = json!({ "containers": [{ "name": "db", "ports": [{ "name": "postgresql", "containerPort": 5433 }] }] });
        assert_eq!(service_target_port(&svc, 5432, &spec), Some(5433));
        assert_eq!(service_target_port(&svc, 9187, &spec), Some(9187));
        assert_eq!(service_target_port(&svc, 1, &spec), None);
        let one = json!({ "spec": { "ports": [{ "port": 3306 }] } });
        assert_eq!(service_target_port(&one, 3306, &spec), Some(3306));
    }

    #[test]
    fn columns_go_to_their_tables() {
        let t = |n: &str| DbTableEntry { name: n.into(), kind: "table".into(), rows: None, columns: vec![] };
        let mut by = vec![DbSchemaEntry { name: "public".into(), tables: vec![t("orders"), t("customers")] }, DbSchemaEntry { name: "audit".into(), tables: vec![t("orders")] }];
        let row = |s: &str, t: &str, c: &str, ty: &str| [s.to_string(), t.to_string(), c.to_string(), ty.to_string()];
        add_columns(&mut by, vec![row("audit", "orders", "at", "timestamptz"), row("public", "orders", "id", "bigint"), row("public", "orders", "total", "numeric"), row("public", "gone", "x", "int")]);
        let names = |s: usize, t: usize| by[s].tables[t].columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>();
        assert_eq!(names(0, 0), vec!["id", "total"]);
        assert!(names(0, 1).is_empty());
        assert_eq!(names(1, 0), vec!["at"]);
        assert_eq!(by[1].tables[0].columns[0].type_name, "timestamptz");
    }

    #[test]
    fn greetings_say_the_engine() {
        // MySQL 8 handshake v10, MariaDB the same, an error packet (host blocked), protocol 9
        assert_eq!(engine_of_greeting(Some(&[0x4a, 0, 0, 0, 10])), DbEngine::Mysql);
        assert_eq!(engine_of_greeting(Some(&[0x17, 0, 0, 0, 0xff])), DbEngine::Mysql);
        assert_eq!(engine_of_greeting(Some(&[0x20, 0, 0, 0, 9])), DbEngine::Mysql);
        // Postgres says nothing first; anything else is for Postgres to refuse
        assert_eq!(engine_of_greeting(None), DbEngine::Postgres);
        assert_eq!(engine_of_greeting(Some(b"HTTP/")), DbEngine::Postgres);
    }

    #[test]
    fn passwords_without_a_user() {
        let e = env(&[
            ("DB_CLUSTER_ENDPOINT_READ_WRITE", "orders.cluster-c9.eu-north-1.rds.amazonaws.com", Some("configmap/app-config:db-endpoint")),
            ("DB_PASSWORD", "apppw", Some("secret/app-secrets:db-password")),
            ("DB_ADMIN_PASSWORD", "adminpw", Some("secret/app-secrets:db-admin-password")),
        ]);
        let (t, creds) = external_targets("ns", "api-0", "api", "i", &e).remove(0);
        let ext = t.external.as_ref().unwrap();
        assert!(ext.engine_guessed);
        assert_eq!(ext.label, "Amazon Aurora (writer)");
        assert!(t.credentials.is_empty(), "{:?}", t.credentials);
        assert_eq!(t.env_passwords.iter().map(|p| p.key.as_str()).collect::<Vec<_>>(), vec!["DB_PASSWORD", "DB_ADMIN_PASSWORD"]);
        assert_eq!(t.env_passwords[0].from, "env DB_PASSWORD (secret/app-secrets:db-password)");
        assert!(t.notes.iter().any(|n| n.contains("DB_PASSWORD or DB_ADMIN_PASSWORD")), "{:?}", t.notes);
        // the values are kept for connect, by key, and never in what the window gets
        assert_eq!(creds.iter().map(|c| (c.shown.from.as_deref(), c.password.as_deref())).collect::<Vec<_>>(), vec![(Some("DB_PASSWORD"), Some("apppw")), (Some("DB_ADMIN_PASSWORD"), Some("adminpw"))]);
        let json = serde_json::to_string(&t).unwrap();
        assert!(!json.contains("apppw") && !json.contains("adminpw"));
    }

    #[test]
    fn connect_requests_match_what_was_found() {
        let e = env(&[("DATABASE_URL", "postgres://app:pw@db.example.com:5432/shop", None)]);
        let (t, _) = external_targets("ns", "api-0", "api", "i", &e).remove(0);
        let pod = ObjRef { context: "c".into(), gvr: Gvr::new("", "v1", "pods"), namespace: Some("ns".into()), name: "api-0".into() };
        let req = |host: Option<&str>, port: u16| DbConnectRequest {
            obj_ref: pod.clone(),
            engine: DbEngine::Postgres,
            container: "api".into(),
            port,
            user: "app".into(),
            password: None,
            password_key: None,
            database: None,
            external: host.map(|h| crate::contract::DbRoute { host: h.into(), via: DbVia::Direct, engine_guessed: false }),
        };
        assert!(is_requested(&t, &req(Some("DB.example.com"), 5432)));
        // the env's password goes to no other host or port, and not to the pod
        assert!(!is_requested(&t, &req(Some("evil.example.com"), 5432)));
        assert!(!is_requested(&t, &req(Some("db.example.com"), 5433)));
        assert!(!is_requested(&t, &req(None, 5432)));
    }

    #[test]
    fn primaries() {
        assert!(is_primary(&json!({ "cnpg.io/instanceRole": "primary" })));
        assert!(is_primary(&json!({ "spilo-role": "master" })));
        assert!(!is_primary(&json!({ "cnpg.io/instanceRole": "replica" })));
        assert!(!is_primary(&Json::Null));
    }

    #[test]
    fn keywords_and_reading() {
        assert_eq!(first_keyword("  -- note\n/* x */ (SELECT 1)"), "select");
        assert_eq!(first_keyword("# mysql comment\nshow tables"), "show");
        assert_eq!(first_keyword("/* unterminated"), "");
        assert!(is_read_statement(DbEngine::Postgres, "with x as (select 1) select * from x"));
        assert!(is_read_statement(DbEngine::Postgres, "EXPLAIN select 1"));
        assert!(!is_read_statement(DbEngine::Postgres, "update t set a = 1"));
        assert!(!is_read_statement(DbEngine::Postgres, "/* select */ delete from t"));
        assert!(!is_read_statement(DbEngine::Postgres, "describe t"));
        assert!(is_read_statement(DbEngine::Mysql, "describe t"));
        assert!(!is_read_statement(DbEngine::Mysql, "select * from t into outfile '/tmp/x'"));
        assert!(!is_read_statement(DbEngine::Mysql, "drop table t"));
    }

    #[test]
    fn quoting_and_pages() {
        assert_eq!(quote_ident(DbEngine::Postgres, "we\"ird"), "\"we\"\"ird\"");
        assert_eq!(quote_ident(DbEngine::Mysql, "we`ird"), "`we``ird`");
        let req = DbRowsRequest { session: "s".into(), schema: "public".into(), table: "orders".into(), offset: 200, limit: 100, order_by: Some("id".into()), desc: true };
        assert_eq!(rows_sql(DbEngine::Postgres, &req), "SELECT * FROM \"public\".\"orders\" ORDER BY \"id\" DESC NULLS LAST LIMIT 101 OFFSET 200");
        let req = DbRowsRequest { order_by: None, limit: 5000, ..req };
        assert_eq!(rows_sql(DbEngine::Mysql, &req), "SELECT * FROM `public`.`orders` LIMIT 1001 OFFSET 200");
    }

    #[test]
    fn long_cells_are_cut() {
        let long = "é".repeat(MAX_CELL + 10);
        let c = cut(&long);
        assert_eq!(c.chars().count(), MAX_CELL + 1);
        assert!(c.ends_with('…'));
        assert_eq!(cut("short"), "short");
    }

    // ── live servers: `KNS_TEST_PG="host=127.0.0.1 user=postgres password=pw dbname=shop"` and
    // `KNS_TEST_MYSQL="mysql://app:apppw@127.0.0.1:3306/shop"` (a `shop` database with `orders`).
    fn put(state: &AppState, engine: DbEngine, conn: Conn, database: &str) -> String {
        let dc = DbConn {
            engine,
            context: "test".into(),
            route: Mutex::new(None),
            via: None,
            relay: None,
            user: "u".into(),
            password: None,
            database: Mutex::new(database.into()),
            conn: tokio::sync::Mutex::new(conn),
            tunnel: Mutex::new(CancellationToken::new()),
            used: Mutex::new(Instant::now()),
        };
        lock(&state.ext::<DbSessions>().0).insert("s".into(), Arc::new(dc));
        "s".into()
    }

    fn q(sql: &str, write: bool) -> DbQueryRequest {
        DbQueryRequest { session: "s".into(), sql: sql.into(), write, confirm_text: None, limit: Some(10) }
    }

    async fn shared_checks(state: &AppState, engine: DbEngine, schema_name: &str) {
        let sch = schema(state, "s").await.unwrap();
        let s0 = sch.schemas.iter().find(|e| e.name == schema_name).expect("schema listed");
        assert!(s0.tables.iter().any(|t| t.name == "orders" && t.kind == "table"), "{s0:?}");
        let info = table_info(state, &DbTableRequest { session: "s".into(), schema: schema_name.into(), table: "orders".into() }).await.unwrap();
        assert!(info.columns.iter().any(|c| c.name == "id" && c.primary_key && !c.nullable), "{info:?}");
        assert!(!info.indexes.is_empty());
        let page = rows(state, &DbRowsRequest { session: "s".into(), schema: schema_name.into(), table: "orders".into(), offset: 0, limit: 2, order_by: Some("id".into()), desc: true }).await.unwrap();
        assert_eq!(page.rows.len(), 2);
        assert!(page.truncated);
        assert_eq!(page.columns[0].name, "id");
        // reading
        let r = query(state, &q("-- hi\nselect id, note from orders order by id", false)).await.unwrap();
        assert_eq!(r.rows.len(), 10);
        assert!(r.truncated);
        assert_eq!(r.command.as_deref(), Some("SELECT 10+"));
        let r = query(state, &q("select note from orders where note is null", false)).await.unwrap();
        assert_eq!(r.rows, vec![vec![None]]);
        // refused before it reaches the server
        assert_eq!(query(state, &q("delete from orders", false)).await.unwrap_err().reason, "DbReadOnly");
        // two statements: the server refuses to prepare them
        assert!(query(state, &q("select 1; delete from orders", false)).await.is_err());
        // a writing CTE is a read statement by keyword, and is refused by the server (cursor / read-only transaction)
        if engine == DbEngine::Postgres {
            assert!(query(state, &q("with d as (delete from orders where id = 1 returning id) select * from d", false)).await.is_err());
            assert_eq!(query(state, &q("select count(*) from orders where id = 1", false)).await.unwrap().rows[0][0].as_deref(), Some("1"));
        }
        // writes: flags not loaded = refused; read-only refused; protected needs the database name
        assert_eq!(query(state, &q("update orders set note = 'x', total = total + 1 where id = 3", true)).await.unwrap_err().reason, "NotLoaded");
        let set = |p: bool, ro: bool| crate::ctxflags::set(state, Some(HashMap::from([("test".to_string(), crate::ctxflags::CtxFlags { protected: p, read_only: ro })])));
        set(false, true);
        assert_eq!(query(state, &q("update orders set note = 'x', total = total + 1 where id = 3", true)).await.unwrap_err().reason, "ReadOnly");
        set(true, false);
        assert_eq!(query(state, &q("update orders set note = 'x', total = total + 1 where id = 3", true)).await.unwrap_err().reason, "ConfirmText");
        let r = query(state, &DbQueryRequest { confirm_text: Some("shop".into()), ..q("update orders set note = 'x', total = total + 1 where id = 3", true) }).await.unwrap();
        assert_eq!(r.affected, Some(1));
        assert!(r.columns.is_empty());
        let r = query(state, &q("select note from orders where id = 3", false)).await.unwrap();
        assert_eq!(r.rows, vec![vec![Some("x".into())]]);
        // a failed statement leaves the connection usable
        assert!(query(state, &q("select nope from orders", false)).await.is_err());
        assert!(query(state, &q("select 1", false)).await.is_ok());
    }

    #[tokio::test]
    async fn tls_is_a_must_to_aws() {
        let state = AppState::default();
        let route = |host: &'static str| {
            let state = &state;
            async move { Route::Tunnel(Arc::new(Tunnel::open(state, "any", relay::Mode::Direct, host, 5432, &CancellationToken::new()).await.unwrap())) }
        };
        assert!(route("orders.cluster-c9akciq32.eu-west-1.rds.amazonaws.com").await.tls_required());
        assert!(route("app.proxy-c9akciq32.eu-west-1.rds.amazonaws.com").await.tls_required());
        assert!(!route("db.example.com").await.tls_required());
        // a server (or something on the way) that says it has no TLS gets no startup message
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let (mut s, _) = listener.accept().await.unwrap();
            let mut req = [0u8; 8];
            s.read_exact(&mut req).await.unwrap();
            s.write_all(b"N").await.unwrap();
            let mut rest = Vec::new();
            let _ = timeout(Duration::from_secs(2), s.read_to_end(&mut rest)).await;
            (req, rest)
        });
        let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let login = Login { user: "app", password: Some("secret") };
        assert!(pg_handshake(tcp, &login, "shop", CancellationToken::new(), "db.example.com", SslMode::Require).await.is_err());
        let (req, rest) = server.await.unwrap();
        assert_eq!(req, [0, 0, 0, 8, 4, 210, 22, 47], "an SSLRequest first");
        assert!(rest.is_empty(), "{rest:?}");
    }

    #[tokio::test]
    async fn live_postgres() {
        let Ok(cfg) = std::env::var("KNS_TEST_PG") else { return };
        let (client, connection) = tokio_postgres::connect(&cfg, tokio_postgres::NoTls).await.unwrap();
        tokio::spawn(connection);
        let state = AppState::default();
        put(&state, DbEngine::Postgres, Conn::Pg(client), "shop");
        shared_checks(&state, DbEngine::Postgres, "public").await;
        let sch = schema(&state, "s").await.unwrap();
        // an empty schema is listed, a view is a view
        assert!(sch.schemas.iter().any(|e| e.name == "audit" && e.tables.iter().any(|t| t.name == "events")));
        assert!(sch.schemas.iter().any(|e| e.tables.iter().any(|t| t.name == "open_orders" && t.kind == "view")));
        let r = query(&state, &q("show server_version", false)).await.unwrap();
        assert_eq!(r.rows.len(), 1);
        let r = query(&state, &q("explain select * from orders", false)).await.unwrap();
        assert!(!r.rows.is_empty());
        // the handshake kns uses over the tunnel: TLS when offered (Ubuntu's server has a self-signed certificate)
        let tcp = tokio::net::TcpStream::connect(("127.0.0.1", 5432)).await.unwrap();
        let login = Login { user: "postgres", password: Some("pw") };
        let c = pg_handshake(tcp, &login, "shop", CancellationToken::new(), "localhost", SslMode::Prefer).await.unwrap();
        let ssl: bool = c.query_one("SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()", &[]).await.unwrap().get(0);
        assert!(ssl);
        let tcp = tokio::net::TcpStream::connect(("127.0.0.1", 5432)).await.unwrap();
        let e = pg_handshake(tcp, &Login { password: Some("wrong"), ..login }, "shop", CancellationToken::new(), "localhost", SslMode::Prefer).await.unwrap_err();
        assert_eq!(e.reason, "DbAuth");
        let r = query(&state, &q("select id::int8, total from orders order by id limit 1", false)).await.unwrap();
        assert_eq!(r.columns[0].type_name.as_deref(), Some("int8"));
        assert_eq!(r.rows[0], vec![Some("1".into()), Some("1.50".into())]);
    }

    #[tokio::test]
    async fn live_mysql() {
        let Ok(url) = std::env::var("KNS_TEST_MYSQL") else { return };
        let conn = mysql_async::Conn::new(mysql_async::Opts::from_url(&url).unwrap()).await.unwrap();
        let state = AppState::default();
        put(&state, DbEngine::Mysql, Conn::My(conn), "shop");
        shared_checks(&state, DbEngine::Mysql, "shop").await;
        let r = query(&state, &q("show tables", false)).await.unwrap();
        assert!(r.rows.len() >= 2);
        let r = query(&state, &q("describe orders", false)).await.unwrap();
        assert!(r.rows.iter().any(|row| row[0].as_deref() == Some("id")));
        let r = query(&state, &q("select total, created from orders order by id limit 1", false)).await.unwrap();
        assert_eq!(r.rows[0][0].as_deref(), Some("1.50"));
        assert!(r.rows[0][1].is_some());
        // sql_select_limit is reset after each query
        let r = query(&state, &DbQueryRequest { limit: Some(1), ..q("select id from orders", false) }).await.unwrap();
        assert!(r.truncated);
        let r = query(&state, &q("select count(*) from orders", false)).await.unwrap();
        assert_eq!(r.rows[0][0].as_deref(), Some("23"));
    }
}
