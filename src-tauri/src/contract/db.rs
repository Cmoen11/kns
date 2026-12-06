//! Database view: mirror of `src/ipc/contract/db.ts`. A Postgres or MySQL/MariaDB server in a pod,
//! found from the pod spec (image, ports, env), or a database an app's env points at (Aurora, RDS,
//! RDS Proxy, another host, a Service), opened over a private tunnel with credentials read from the
//! pod's env and Secrets. Passwords stay in Rust: the UI sees where one comes from, never the
//! value. Produced by `crate::database`.
use serde::{Deserialize, Serialize};

use crate::ipc::ObjRef;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DbEngine {
    Postgres,
    /// MySQL and MariaDB
    Mysql,
}

/// A user kns can log in as, and where its password comes from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbCredential {
    pub user: String,
    /// the database to open first, when the env names one
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
    /// where the password comes from: `env POSTGRES_PASSWORD (secret/pg:password)`; none = no password
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbDetectRequest {
    /// a pod, workload or Service; a workload's or Service's running pod is picked (the primary when labelled)
    #[serde(rename = "ref")]
    pub obj_ref: ObjRef,
}

/// Where a database outside the pod runs, from its host name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DbProvider {
    /// Aurora cluster (writer) or custom endpoint
    Aurora,
    /// Aurora `cluster-ro-` (reader) endpoint
    AuroraReader,
    RdsProxy,
    /// an RDS (or Aurora) instance endpoint
    Rds,
    /// a Service name the cluster's DNS resolves
    Cluster,
    /// localhost: a sidecar in the app's pod
    Sidecar,
    /// any other host
    External,
}

/// How kns reaches a database outside the pod.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DbVia {
    /// a short-lived relay pod in the app's namespace forwards to the host (a cluster write)
    Relay,
    /// straight from this machine (VPN, public endpoint)
    Direct,
    /// a port-forward to a pod behind the in-cluster Service the host names
    Service,
    /// a port-forward to the app's own pod (a sidecar on localhost)
    Pod,
}

/// A database the app's env points at, outside the database server's pod.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbExternal {
    /// lowercase, no brackets; an ExternalName Service's target when the env names such a Service
    pub host: String,
    pub provider: DbProvider,
    /// `Amazon Aurora PostgreSQL (writer)`, `PostgreSQL in the cluster`
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    /// the env keys it was read from, the host's first
    pub keys: Vec<String>,
    /// the ways to reach it, best first
    pub via: Vec<DbVia>,
    /// the in-cluster Service the env names (`orders-db.payments`), when the host came from it
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service: Option<String>,
    /// `sslmode` and the like, as written
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssl_mode: Option<String>,
    /// the app signs in with an AWS IAM token; kns does not mint those
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub iam_auth: bool,
    /// nothing in the env says Postgres or MySQL: `engine` is a guess and the server's greeting
    /// decides when kns connects (the session's `engine` is the real one)
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub engine_guessed: bool,
}

/// A password in the env with no user next to it (`DB_PASSWORD`, `DB_ADMIN_PASSWORD`): the human
/// types the user and picks it. The value stays in Rust.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbEnvPassword {
    /// the env key, as the env writes it
    pub key: String,
    /// `env DB_PASSWORD (secret/app-secrets:db-password)`
    pub from: String,
}

/// The database server kns found behind an object.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbTarget {
    pub engine: DbEngine,
    /// the pod (a database server's, or the app's whose env names the database); an ExternalName
    /// Service's namespace when there is no pod
    pub namespace: String,
    /// empty for an ExternalName Service
    pub pod: String,
    /// the server's container, or the app container whose env was read
    pub container: String,
    pub image: String,
    pub port: u16,
    /// best first
    pub credentials: Vec<DbCredential>,
    /// why something was guessed or could not be read
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<String>,
    /// set when the database runs outside the pod: Aurora, RDS, another host, a Service
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external: Option<DbExternal>,
    /// other databases behind the object, to choose from (each with `external`)
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub others: Vec<DbTarget>,
    /// passwords in the env with no user named: log in as a typed user with one of them
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub env_passwords: Vec<DbEnvPassword>,
}

/// The way to a database outside the pod a connection takes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbRoute {
    /// from DbExternal
    pub host: String,
    pub via: DbVia,
    /// from DbExternal: the server's greeting says Postgres or MySQL
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub engine_guessed: bool,
}

/// The relay pod a connection runs through.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbRelay {
    pub namespace: String,
    pub pod: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbConnectRequest {
    /// the pod (from DbTarget); the opened object when the target has no pod
    #[serde(rename = "ref")]
    pub obj_ref: ObjRef,
    pub engine: DbEngine,
    pub container: String,
    pub port: u16,
    pub user: String,
    /// typed by the human; when absent the password is read again from the source of the user's credential
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    /// with no typed password: the env key (DbTarget.envPasswords) to read it from, for a typed user
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
    /// a database outside the pod (DbTarget.external): `port` is its port. Relay is refused in a
    /// read-only context; the env's password is only sent to a host the env names
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external: Option<DbRoute>,
}

/// An open connection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbSession {
    pub id: String,
    pub engine: DbEngine,
    pub user: String,
    /// the database the connection is in (Postgres); MySQL: the default schema, if any
    pub database: String,
    pub server_version: String,
    /// Postgres: the databases to switch to; MySQL: the schemas
    pub databases: Vec<String>,
    /// how a database outside the pod is reached
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via: Option<DbVia>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay: Option<DbRelay>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbTableEntry {
    pub name: String,
    /// table, view, matview, partitioned, foreign
    pub kind: String,
    /// the server's estimate
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows: Option<i64>,
    /// its columns in order, for the SQL editor's completion (none past the cap)
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub columns: Vec<DbColumnName>,
}

/// A column's name and type, for completion.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbColumnName {
    pub name: String,
    #[serde(rename = "type")]
    pub type_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbSchemaEntry {
    pub name: String,
    pub tables: Vec<DbTableEntry>,
}

/// The tables of the open database (Postgres: by schema; MySQL: by database).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbSchema {
    pub schemas: Vec<DbSchemaEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbColumn {
    pub name: String,
    #[serde(rename = "type")]
    pub type_name: String,
    pub nullable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<String>,
    pub primary_key: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbIndex {
    pub name: String,
    pub definition: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbTableInfo {
    pub columns: Vec<DbColumn>,
    pub indexes: Vec<DbIndex>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbTableRequest {
    pub session: String,
    pub schema: String,
    pub table: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbRowsRequest {
    pub session: String,
    pub schema: String,
    pub table: String,
    pub offset: u32,
    /// at most 1000
    pub limit: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order_by: Option<String>,
    #[serde(default)]
    pub desc: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbQueryRequest {
    pub session: String,
    /// one statement
    pub sql: String,
    /// run it read-write and commit; refused in a read-only context
    #[serde(default)]
    pub write: bool,
    /// a write in a protected context: the database name, typed by the human
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirm_text: Option<String>,
    /// rows to return, at most 5000 (default 500)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbResultColumn {
    pub name: String,
    #[serde(default, rename = "type", skip_serializing_if = "Option::is_none")]
    pub type_name: Option<String>,
}

/// Rows as text (`null` = SQL NULL); long values are cut.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbResult {
    pub columns: Vec<DbResultColumn>,
    pub rows: Vec<Vec<Option<String>>>,
    /// more rows than were returned
    pub truncated: bool,
    /// rows a write changed
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub affected: Option<u64>,
    /// the server's command tag (SELECT 3, UPDATE 1)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    pub elapsed_ms: u64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::drift::Fixtures;
    use crate::ipc::Gvr;

    #[test]
    fn drift() {
        let mut f = Fixtures::new("db");
        let pod = ObjRef { context: "default".into(), gvr: Gvr::new("", "v1", "pods"), namespace: Some("payments".into()), name: "postgres-0".into() };
        f.add("detect", "DbDetectRequest", &DbDetectRequest { obj_ref: pod.clone() });
        f.add(
            "target",
            "DbTarget",
            &DbTarget {
                engine: DbEngine::Postgres,
                namespace: "payments".into(),
                pod: "postgres-0".into(),
                container: "postgres".into(),
                image: "postgres:17".into(),
                port: 5432,
                credentials: vec![
                    DbCredential { user: "app".into(), database: Some("payments".into()), from: Some("env POSTGRES_PASSWORD (secret/pg:password)".into()) },
                    DbCredential { user: "postgres".into(), database: None, from: None },
                ],
                notes: vec!["secret pg-admin is not readable (Forbidden)".into()],
                external: None,
                others: vec![],
                env_passwords: vec![],
            },
        );
        let aurora = DbTarget {
            engine: DbEngine::Postgres,
            namespace: "payments".into(),
            pod: "api-7f9c-abcde".into(),
            container: "api".into(),
            image: "acme/api:1.4".into(),
            port: 5432,
            credentials: vec![DbCredential { user: "app".into(), database: Some("payments".into()), from: Some("env DB_PASSWORD (secret/api-db:password)".into()) }],
            notes: vec![],
            external: Some(DbExternal {
                host: "payments.cluster-c9xyz.eu-west-1.rds.amazonaws.com".into(),
                provider: DbProvider::Aurora,
                label: "Amazon Aurora PostgreSQL (writer)".into(),
                region: Some("eu-west-1".into()),
                keys: vec!["DB_HOST".into(), "DB_PORT".into(), "DB_USER".into(), "DB_PASSWORD".into(), "DB_NAME".into()],
                via: vec![DbVia::Relay, DbVia::Direct],
                service: None,
                ssl_mode: Some("require".into()),
                iam_auth: false,
                engine_guessed: false,
            }),
            others: vec![DbTarget {
                engine: DbEngine::Postgres,
                namespace: "payments".into(),
                pod: "api-7f9c-abcde".into(),
                container: "api".into(),
                image: "acme/api:1.4".into(),
                port: 5432,
                credentials: vec![],
                notes: vec!["the app signs in with an AWS IAM token: kns does not create those; type a password".into()],
                external: Some(DbExternal {
                    host: "reports-db".into(),
                    provider: DbProvider::Cluster,
                    label: "PostgreSQL in the cluster".into(),
                    region: None,
                    keys: vec!["REPORTS_DATABASE_URL".into()],
                    via: vec![DbVia::Service, DbVia::Relay],
                    service: Some("reports-db.payments".into()),
                    ssl_mode: None,
                    iam_auth: true,
                    engine_guessed: false,
                }),
                others: vec![],
                env_passwords: vec![],
            }, DbTarget {
                engine: DbEngine::Postgres,
                namespace: "payments".into(),
                pod: "api-7f9c-abcde".into(),
                container: "api".into(),
                image: "acme/api:1.4".into(),
                port: 5432,
                credentials: vec![],
                notes: vec!["the env names no user for this database: type one (the password can come from DB_PASSWORD)".into()],
                external: Some(DbExternal {
                    host: "shared.cluster-c9xyz.eu-west-1.rds.amazonaws.com".into(),
                    provider: DbProvider::Aurora,
                    label: "Amazon Aurora (writer)".into(),
                    region: Some("eu-west-1".into()),
                    keys: vec!["DB_CLUSTER_ENDPOINT_READ_WRITE".into(), "DB_PASSWORD".into(), "DB_ADMIN_PASSWORD".into()],
                    via: vec![DbVia::Relay, DbVia::Direct],
                    service: None,
                    ssl_mode: None,
                    iam_auth: false,
                    engine_guessed: true,
                }),
                others: vec![],
                env_passwords: vec![
                    DbEnvPassword { key: "DB_PASSWORD".into(), from: "env DB_PASSWORD (secret/app-secrets:db-password)".into() },
                    DbEnvPassword { key: "DB_ADMIN_PASSWORD".into(), from: "env DB_ADMIN_PASSWORD (secret/app-secrets:db-admin-password)".into() },
                ],
            }],
            env_passwords: vec![],
        };
        f.add("aurora", "DbTarget", &aurora);
        f.add(
            "connects",
            "DbConnectRequest[]",
            &vec![
                DbConnectRequest { obj_ref: pod.clone(), engine: DbEngine::Postgres, container: "postgres".into(), port: 5432, user: "app".into(), password: None, password_key: None, database: Some("payments".into()), external: None },
                DbConnectRequest { obj_ref: pod.clone(), engine: DbEngine::Mysql, container: "mysql".into(), port: 3306, user: "root".into(), password: Some("typed".into()), password_key: None, database: None, external: None },
                DbConnectRequest {
                    obj_ref: ObjRef { name: "api-7f9c-abcde".into(), ..pod.clone() },
                    engine: DbEngine::Postgres,
                    container: "api".into(),
                    port: 5432,
                    user: "app".into(),
                    password: None,
                    password_key: None,
                    database: Some("payments".into()),
                    external: Some(DbRoute { host: "payments.cluster-c9xyz.eu-west-1.rds.amazonaws.com".into(), via: DbVia::Relay, engine_guessed: false }),
                },
                DbConnectRequest {
                    obj_ref: ObjRef { name: "api-7f9c-abcde".into(), ..pod },
                    engine: DbEngine::Postgres,
                    container: "api".into(),
                    port: 5432,
                    user: "orders_app".into(),
                    password: None,
                    password_key: Some("DB_PASSWORD".into()),
                    database: None,
                    external: Some(DbRoute { host: "shared.cluster-c9xyz.eu-west-1.rds.amazonaws.com".into(), via: DbVia::Relay, engine_guessed: true }),
                },
            ],
        );
        f.add(
            "session",
            "DbSession",
            &DbSession { id: "db-1".into(), engine: DbEngine::Postgres, user: "app".into(), database: "payments".into(), server_version: "17.2".into(), databases: vec!["payments".into(), "postgres".into()], via: None, relay: None },
        );
        f.add(
            "relayed",
            "DbSession",
            &DbSession {
                id: "db-2".into(),
                engine: DbEngine::Postgres,
                user: "app".into(),
                database: "payments".into(),
                server_version: "16.6".into(),
                databases: vec!["payments".into()],
                via: Some(DbVia::Relay),
                relay: Some(DbRelay { namespace: "payments".into(), pod: "kns-relay-x7k2p".into() }),
            },
        );
        f.add(
            "schema",
            "DbSchema",
            &DbSchema {
                schemas: vec![DbSchemaEntry {
                    name: "public".into(),
                    tables: vec![DbTableEntry { name: "orders".into(), kind: "table".into(), rows: Some(1200), columns: vec![DbColumnName { name: "id".into(), type_name: "bigint".into() }, DbColumnName { name: "total".into(), type_name: "numeric(10,2)".into() }] }, DbTableEntry { name: "open_orders".into(), kind: "view".into(), rows: None, columns: vec![] }],
                }],
            },
        );
        f.add("tableReq", "DbTableRequest", &DbTableRequest { session: "db-1".into(), schema: "public".into(), table: "orders".into() });
        f.add(
            "tableInfo",
            "DbTableInfo",
            &DbTableInfo {
                columns: vec![
                    DbColumn { name: "id".into(), type_name: "bigint".into(), nullable: false, default: Some("nextval('orders_id_seq'::regclass)".into()), primary_key: true },
                    DbColumn { name: "note".into(), type_name: "text".into(), nullable: true, default: None, primary_key: false },
                ],
                indexes: vec![DbIndex { name: "orders_pkey".into(), definition: "CREATE UNIQUE INDEX orders_pkey ON public.orders USING btree (id)".into() }],
            },
        );
        f.add(
            "rowsReqs",
            "DbRowsRequest[]",
            &vec![
                DbRowsRequest { session: "db-1".into(), schema: "public".into(), table: "orders".into(), offset: 0, limit: 100, order_by: None, desc: false },
                DbRowsRequest { session: "db-1".into(), schema: "public".into(), table: "orders".into(), offset: 100, limit: 100, order_by: Some("id".into()), desc: true },
            ],
        );
        f.add(
            "queries",
            "DbQueryRequest[]",
            &vec![
                DbQueryRequest { session: "db-1".into(), sql: "select 1".into(), write: false, confirm_text: None, limit: None },
                DbQueryRequest { session: "db-1".into(), sql: "update orders set note = 'x' where id = 1".into(), write: true, confirm_text: Some("payments".into()), limit: Some(100) },
            ],
        );
        f.add(
            "result",
            "DbResult",
            &DbResult {
                columns: vec![DbResultColumn { name: "id".into(), type_name: Some("int8".into()) }, DbResultColumn { name: "note".into(), type_name: None }],
                rows: vec![vec![Some("1".into()), None], vec![Some("2".into()), Some("gift".into())]],
                truncated: false,
                affected: None,
                command: Some("SELECT 2".into()),
                elapsed_ms: 4,
            },
        );
        f.check();
    }
}
