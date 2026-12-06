//! Data stores: mirror of `src/ipc/contract/datastores.ts`. Every SQL database and OpenSearch /
//! Elasticsearch cluster the apps of a namespace (or of the context) use, read from their
//! containers' env, and the database and search servers that run in the cluster, one entry per
//! endpoint with the workloads that use it. Passwords never leave Rust: only where they come from.
//! Produced by `crate::datastores`.
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataStoresRequest {
    pub context: String,
    /// one namespace; none: every namespace
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
    /// where to look when listing across namespaces is forbidden (a team's namespaces)
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub namespaces: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DataStoreKind {
    /// Postgres, MySQL / MariaDB
    Sql,
    /// OpenSearch, Elasticsearch
    Search,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DataStoreEngine {
    Postgres,
    /// MySQL and MariaDB
    Mysql,
    Opensearch,
    Elasticsearch,
}

/// Where an endpoint runs, from its host name (or a server's pod).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DataStoreProvider {
    /// Aurora cluster (writer) or custom endpoint
    Aurora,
    /// Aurora `cluster-ro-` (reader) endpoint
    AuroraReader,
    RdsProxy,
    /// an RDS (or Aurora) instance endpoint
    Rds,
    /// Amazon OpenSearch Service domain
    OpenSearchService,
    /// OpenSearch Serverless collection
    OpenSearchServerless,
    /// any other host
    External,
    /// a Service or a server pod in the cluster
    Cluster,
    /// localhost: a sidecar in the app's pod
    Sidecar,
}

/// A workload (or a pod without an owner).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataStoreWorkload {
    /// `Deployment`, `StatefulSet`, `DaemonSet`, `CronJob`, `Pod`
    pub kind: String,
    pub namespace: String,
    pub name: String,
}

/// One container whose env names the endpoint. Never a password: where it comes from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataStoreUser {
    pub workload: DataStoreWorkload,
    pub container: String,
    /// the host as the env writes it (`orders-db`, `orders-db.payments.svc.cluster.local`)
    pub host: String,
    pub port: u16,
    /// the env keys the endpoint was read from, the host's first
    pub keys: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    /// where the user comes from: `env DB_USER (secret/orders-db:username)`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_from: Option<String>,
    /// where the password comes from: `env DB_PASSWORD (secret/orders-db:password)`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password_from: Option<String>,
    /// search: where an Elasticsearch API key comes from
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_from: Option<String>,
    /// the app signs in with an AWS IAM token (no password)
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub iam_auth: bool,
}

/// The workload that runs an in-cluster server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataStoreServer {
    pub workload: DataStoreWorkload,
    pub container: String,
    pub image: String,
    /// the server's own port in its container
    pub port: u16,
    /// the Services that select its pods (`orders-db.payments`)
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub services: Vec<String>,
}

/// One endpoint and who uses it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataStore {
    /// stable within one map
    pub id: String,
    pub kind: DataStoreKind,
    pub engine: DataStoreEngine,
    pub provider: DataStoreProvider,
    /// `Amazon Aurora PostgreSQL (writer)`, `Amazon OpenSearch Service`, `PostgreSQL in the cluster`
    pub label: String,
    /// lowercase; an in-cluster Service as `name.namespace`
    pub host: String,
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    /// the databases the users name
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub databases: Vec<String>,
    /// some user signs in with an AWS IAM token
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub iam_auth: bool,
    /// SQL: no user's env says PostgreSQL or MySQL (`engine` is a guess; the server tells when
    /// the database view connects)
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub engine_guessed: bool,
    /// OpenSearch Service: inside a VPC (`vpc-`, reached from the cluster) or public (`search-`)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_vpc: Option<bool>,
    /// search: `http` or `https` as the first user writes it (or guesses)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheme: Option<String>,
    /// an ExternalName Service the env names, followed to `host`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via_service: Option<String>,
    /// set for a server that runs in the cluster
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server: Option<DataStoreServer>,
    /// by namespace and name
    pub used_by: Vec<DataStoreUser>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataStoreMap {
    pub stores: Vec<DataStore>,
    /// how many workloads (and pods without an owner) were read
    pub workloads: u32,
    /// what could not be read (forbidden lists, Secrets, a cap)
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<String>,
    /// RFC 3339
    pub at: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::drift::Fixtures;

    fn wl(kind: &str, namespace: &str, name: &str) -> DataStoreWorkload {
        DataStoreWorkload { kind: kind.into(), namespace: namespace.into(), name: name.into() }
    }

    #[test]
    fn drift() {
        let mut f = Fixtures::new("datastores");
        f.add(
            "requests",
            "DataStoresRequest[]",
            &vec![
                DataStoresRequest { context: "default".into(), namespace: None, namespaces: vec![] },
                DataStoresRequest { context: "team-test".into(), namespace: Some("shop".into()), namespaces: vec!["shop".into(), "payments".into()] },
            ],
        );
        let aurora = DataStore {
            id: "sql/orders.cluster-c4r9xk2m1abc.eu-north-1.rds.amazonaws.com:5432".into(),
            kind: DataStoreKind::Sql,
            engine: DataStoreEngine::Postgres,
            provider: DataStoreProvider::Aurora,
            label: "Amazon Aurora PostgreSQL (writer)".into(),
            host: "orders.cluster-c4r9xk2m1abc.eu-north-1.rds.amazonaws.com".into(),
            port: 5432,
            region: Some("eu-north-1".into()),
            databases: vec!["orders".into()],
            iam_auth: true,
            engine_guessed: false,
            in_vpc: None,
            scheme: None,
            via_service: None,
            server: None,
            used_by: vec![
                DataStoreUser {
                    workload: wl("Deployment", "shop", "orders"),
                    container: "orders".into(),
                    host: "orders.cluster-c4r9xk2m1abc.eu-north-1.rds.amazonaws.com".into(),
                    port: 5432,
                    keys: vec!["DB_HOST".into(), "DB_USER".into(), "DB_PASSWORD".into()],
                    database: Some("orders".into()),
                    user: Some("app".into()),
                    user_from: Some("env DB_USER".into()),
                    password_from: Some("env DB_PASSWORD (secret/orders-db:password)".into()),
                    api_key_from: None,
                    iam_auth: false,
                },
                DataStoreUser {
                    workload: wl("CronJob", "shop", "orders-report"),
                    container: "report".into(),
                    host: "orders.cluster-c4r9xk2m1abc.eu-north-1.rds.amazonaws.com".into(),
                    port: 5432,
                    keys: vec!["DATABASE_URL".into()],
                    database: Some("orders".into()),
                    user: Some("report".into()),
                    user_from: Some("env DATABASE_URL (secret/report:url)".into()),
                    password_from: None,
                    api_key_from: None,
                    iam_auth: true,
                },
            ],
        };
        let search = DataStore {
            id: "search/vpc-shop-logs-abc123xyz.eu-west-1.es.amazonaws.com:443".into(),
            kind: DataStoreKind::Search,
            engine: DataStoreEngine::Opensearch,
            provider: DataStoreProvider::OpenSearchService,
            label: "Amazon OpenSearch Service".into(),
            host: "vpc-shop-logs-abc123xyz.eu-west-1.es.amazonaws.com".into(),
            port: 443,
            region: Some("eu-west-1".into()),
            databases: vec![],
            iam_auth: false,
            engine_guessed: false,
            in_vpc: Some(true),
            scheme: Some("https".into()),
            via_service: Some("logs.shop".into()),
            server: None,
            used_by: vec![DataStoreUser {
                workload: wl("Deployment", "shop", "api"),
                container: "api".into(),
                host: "logs".into(),
                port: 443,
                keys: vec!["OPENSEARCH_URL".into(), "ELASTIC_API_KEY".into()],
                database: None,
                user: None,
                user_from: None,
                password_from: None,
                api_key_from: Some("env ELASTIC_API_KEY (secret/search:key)".into()),
                iam_auth: false,
            }],
        };
        let server = DataStore {
            id: "server/payments/StatefulSet/payments-db/postgres".into(),
            kind: DataStoreKind::Sql,
            engine: DataStoreEngine::Mysql,
            provider: DataStoreProvider::Cluster,
            label: "MySQL in the cluster".into(),
            host: "payments-db.payments".into(),
            port: 3306,
            region: None,
            databases: vec![],
            iam_auth: false,
            engine_guessed: false,
            in_vpc: None,
            scheme: None,
            via_service: None,
            server: Some(DataStoreServer { workload: wl("StatefulSet", "payments", "payments-db"), container: "mariadb".into(), image: "mariadb:11.4".into(), port: 3306, services: vec!["payments-db.payments".into()] }),
            used_by: vec![],
        };
        let sidecar = DataStore {
            id: "sql/localhost:5432@shop/Pod/debug".into(),
            kind: DataStoreKind::Sql,
            engine: DataStoreEngine::Postgres,
            provider: DataStoreProvider::Sidecar,
            label: "PostgreSQL sidecar (localhost)".into(),
            host: "localhost".into(),
            port: 5432,
            region: None,
            databases: vec![],
            iam_auth: false,
            engine_guessed: false,
            in_vpc: None,
            scheme: None,
            via_service: None,
            server: None,
            used_by: vec![],
        };
        let mut external = sidecar.clone();
        (external.id, external.engine, external.provider, external.label, external.host, external.kind) = (
            "search/es.example.net:9200".into(),
            DataStoreEngine::Elasticsearch,
            DataStoreProvider::External,
            "Elasticsearch at another host".into(),
            "es.example.net".into(),
            DataStoreKind::Search,
        );
        let mut serverless = external.clone();
        (serverless.id, serverless.engine, serverless.provider, serverless.label) = ("search/x".into(), DataStoreEngine::Opensearch, DataStoreProvider::OpenSearchServerless, "Amazon OpenSearch Serverless".into());
        let mut reader = aurora.clone();
        (reader.id, reader.provider, reader.used_by) = ("sql/r".into(), DataStoreProvider::AuroraReader, vec![]);
        let mut proxy = reader.clone();
        (proxy.id, proxy.provider) = ("sql/p".into(), DataStoreProvider::RdsProxy);
        let mut rds = reader.clone();
        (rds.id, rds.provider) = ("sql/i".into(), DataStoreProvider::Rds);
        f.add(
            "map",
            "DataStoreMap",
            &DataStoreMap {
                stores: vec![aurora, reader, proxy, rds, search, serverless, external, server, sidecar],
                workloads: 42,
                notes: vec!["2 Secrets could not be read (Forbidden): endpoints and users in them are not shown: shop/orders-db, shop/search".into()],
                at: "2026-12-05T10:00:00Z".into(),
            },
        );
        f.check();
    }
}
