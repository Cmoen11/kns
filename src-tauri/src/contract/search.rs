//! Search view: mirror of `src/ipc/contract/search.ts`. An OpenSearch or Elasticsearch cluster: a
//! server in a pod, or the one an app's env points at (Amazon OpenSearch Service, OpenSearch
//! Serverless, a Service in the cluster, another host), found by `crate::endpoints` and opened by
//! `crate::search` over a port-forward, a relay pod or straight from this machine. Passwords, API
//! keys and AWS credentials stay in Rust: the UI sees where they come from.
use serde::{Deserialize, Serialize};

pub use crate::endpoints::SearchFlavor;
use crate::ipc::ObjRef;

/// Where an endpoint runs (`crate::endpoints::Provider`; `kind` + `region` for AWS).
pub type SearchProvider = crate::endpoints::Provider;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchDetectRequest {
    /// a pod, workload or Service: a search server, or an app whose env names one
    #[serde(rename = "ref")]
    pub obj_ref: ObjRef,
}

/// What kns found behind the object.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchFound {
    /// the pod runs OpenSearch / Elasticsearch
    Server,
    /// the pod's env points at a cluster elsewhere
    App,
}

/// How kns reaches an endpoint.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchRoute {
    /// a port-forward to a pod: the server's, or the app's own (a sidecar on localhost)
    Pod,
    /// a Service in the cluster: a port-forward to a running pod behind it
    Cluster,
    /// a host outside the cluster: a relay pod, or straight from this machine
    Remote,
}

/// For a remote endpoint: a relay pod in the app's namespace, or straight from this machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchMode {
    /// what the route needs: a port-forward for pod and cluster routes, else direct
    Auto,
    Relay,
    Direct,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SearchAuthKind {
    None,
    Basic,
    ApiKey,
    /// AWS Signature V4 with the credentials of the context's AWS profile
    Sigv4,
}

/// How kns signs in, as shown (never the secret).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchAuth {
    pub kind: SearchAuthKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    /// where the password or API key comes from: `env OPENSEARCH_PASSWORD (secret/os:password)`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    /// SigV4: the AWS profile (none = the AWS CLI's default chain)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    /// SigV4: `es` or `aoss`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
}

/// One cluster kns can open.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchCandidate {
    /// pass back in SearchConnectRequest
    pub id: String,
    pub flavor: SearchFlavor,
    /// `https://vpc-logs-x.eu-west-1.es.amazonaws.com:443`
    pub url: String,
    pub host: String,
    pub port: u16,
    pub scheme: String,
    /// the env did not say http or https: kns tries the other one too (pod and cluster routes)
    pub scheme_guessed: bool,
    pub provider: SearchProvider,
    pub route: SearchRoute,
    /// an OpenSearch Service domain inside a VPC (`vpc-`) or public (`search-`)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_vpc: Option<bool>,
    /// the container that runs the server or whose env names it
    pub container: String,
    pub auth: SearchAuth,
    /// the env keys it was read from
    pub keys: Vec<String>,
    /// a remote route's default: relay for a VPC endpoint, direct for a public one or in a read-only context
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggested_mode: Option<SearchMode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchTarget {
    pub found: SearchFound,
    pub namespace: String,
    /// the pod whose spec and env were read
    pub pod: String,
    /// best first
    pub candidates: Vec<SearchCandidate>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchConnectRequest {
    /// the object that was detected (Rust reads it again for the secrets)
    #[serde(rename = "ref")]
    pub obj_ref: ObjRef,
    pub candidate: String,
    pub mode: SearchMode,
    /// typed by the human: basic auth instead of what the env says
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
}

/// What `GET /` and `_cluster/health` say (fields the server does not answer are absent: Serverless).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchCluster {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// opensearch, elasticsearch, serverless
    pub distribution: String,
    /// green, yellow, red
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nodes: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_shards: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unassigned_shards: Option<u32>,
}

/// An open connection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchSession {
    pub id: String,
    pub url: String,
    /// how the bytes travel: `port-forward to pod logs/opensearch-0`, `relay pod kns-relay-x7k2p in shop`, `direct`
    pub via: String,
    pub auth: SearchAuth,
    pub cluster: SearchCluster,
    /// a write in a protected context: type this (the cluster name, else the host)
    pub confirm_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchIndex {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health: Option<String>,
    /// open, close
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docs: Option<u64>,
    /// store size in bytes (primaries and replicas)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primaries: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replicas: Option<u32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub aliases: Vec<String>,
    /// the data stream it backs
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_stream: Option<String>,
    /// a system or hidden index (`.kibana`, `.opendistro-...`)
    pub system: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchIndices {
    pub indices: Vec<SearchIndex>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub data_streams: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchIndexRequest {
    pub session: String,
    /// an index, alias, data stream or pattern
    pub index: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchField {
    /// dotted path (`customer.name`, `title.keyword`)
    pub name: String,
    #[serde(rename = "type")]
    pub type_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchIndexInfo {
    pub fields: Vec<SearchField>,
    /// the mapping, pretty JSON
    pub mapping: String,
    /// the index settings, pretty JSON
    pub settings: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shards: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replicas: Option<u32>,
    /// RFC 3339
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchDocsRequest {
    pub session: String,
    pub index: String,
    /// query_string syntax (`status:paid AND total:>100`); empty = everything
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    /// a full search body (JSON) instead of `query`; from/size/sort below win
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dsl: Option<String>,
    pub from: u32,
    /// at most 500
    pub size: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sort: Option<String>,
    #[serde(default)]
    pub desc: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub id: String,
    pub index: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub score: Option<f64>,
    /// one per column of SearchHits (`null` = no such field); long values are cut
    pub values: Vec<Option<String>>,
    /// `_source`, pretty JSON
    pub source: String,
}

/// A page of documents, `_source` flattened into columns (dotted paths, arrays as JSON).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHits {
    pub columns: Vec<String>,
    pub hits: Vec<SearchHit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    /// false: `total` is a lower bound (`gte`)
    pub total_exact: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub took_ms: Option<u64>,
    /// the body kns sent (for the console)
    pub request: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchRawRequest {
    pub session: String,
    /// GET, POST, PUT, DELETE, HEAD
    pub method: String,
    /// `/orders/_search?size=5`
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    /// allow a request that is not a read; refused in a read-only context
    #[serde(default)]
    pub write: bool,
    /// a write in a protected context: SearchSession.confirmName, typed by the human
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirm_text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchRawResponse {
    pub status: u16,
    /// pretty JSON when it is JSON; cut when long
    pub body: String,
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_type: Option<String>,
    pub elapsed_ms: u64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::drift::Fixtures;
    use crate::ipc::Gvr;

    #[test]
    fn drift() {
        let mut f = Fixtures::new("search");
        let app = ObjRef { context: "prod".into(), gvr: Gvr::new("apps", "v1", "deployments"), namespace: Some("shop".into()), name: "orders-api".into() };
        f.add("detect", "SearchDetectRequest", &SearchDetectRequest { obj_ref: app.clone() });
        let aws = SearchCandidate {
            id: "0".into(),
            flavor: SearchFlavor::OpenSearch,
            url: "https://vpc-shop-logs-abc123.eu-west-1.es.amazonaws.com:443".into(),
            host: "vpc-shop-logs-abc123.eu-west-1.es.amazonaws.com".into(),
            port: 443,
            scheme: "https".into(),
            scheme_guessed: false,
            provider: SearchProvider::AwsOpenSearch { region: "eu-west-1".into() },
            route: SearchRoute::Remote,
            in_vpc: Some(true),
            container: "api".into(),
            auth: SearchAuth { kind: SearchAuthKind::Sigv4, user: None, from: None, profile: Some("shop-prod".into()), service: Some("es".into()), region: Some("eu-west-1".into()) },
            keys: vec!["OPENSEARCH_URL".into()],
            suggested_mode: Some(SearchMode::Relay),
        };
        let pod = SearchCandidate {
            id: "1".into(),
            flavor: SearchFlavor::Elasticsearch,
            url: "http://localhost:9200".into(),
            host: "localhost".into(),
            port: 9200,
            scheme: "http".into(),
            scheme_guessed: true,
            provider: SearchProvider::Loopback,
            route: SearchRoute::Pod,
            in_vpc: None,
            container: "api".into(),
            auth: SearchAuth { kind: SearchAuthKind::Basic, user: Some("elastic".into()), from: Some("env ES_PASSWORD (secret/es:password)".into()), profile: None, service: None, region: None },
            keys: vec!["ES_HOST".into(), "ES_PASSWORD".into()],
            suggested_mode: None,
        };
        let cluster = SearchCandidate {
            id: "2".into(),
            provider: SearchProvider::InCluster,
            route: SearchRoute::Cluster,
            url: "http://opensearch.search:9200".into(),
            host: "opensearch.search".into(),
            auth: SearchAuth { kind: SearchAuthKind::None, user: None, from: None, profile: None, service: None, region: None },
            ..pod.clone()
        };
        let serverless = SearchCandidate {
            id: "3".into(),
            provider: SearchProvider::AwsOpenSearchServerless { region: "us-east-1".into() },
            auth: SearchAuth { kind: SearchAuthKind::ApiKey, user: None, from: Some("env ELASTIC_API_KEY".into()), profile: None, service: None, region: None },
            suggested_mode: Some(SearchMode::Direct),
            ..aws.clone()
        };
        f.add("candidates", "SearchCandidate[]", &vec![aws.clone(), pod, cluster, serverless]);
        f.add(
            "targets",
            "SearchTarget[]",
            &vec![
                SearchTarget { found: SearchFound::App, namespace: "shop".into(), pod: "orders-api-7d9f-x2".into(), candidates: vec![aws], notes: vec!["secret search-creds is not readable (Forbidden)".into()] },
                SearchTarget { found: SearchFound::Server, namespace: "logs".into(), pod: "opensearch-0".into(), candidates: vec![], notes: vec![] },
            ],
        );
        f.add(
            "connects",
            "SearchConnectRequest[]",
            &vec![
                SearchConnectRequest { obj_ref: app.clone(), candidate: "0".into(), mode: SearchMode::Relay, user: None, password: None },
                SearchConnectRequest { obj_ref: app, candidate: "1".into(), mode: SearchMode::Auto, user: Some("admin".into()), password: Some("typed".into()) },
            ],
        );
        f.add(
            "session",
            "SearchSession",
            &SearchSession {
                id: "os-1".into(),
                url: "https://vpc-shop-logs-abc123.eu-west-1.es.amazonaws.com:443".into(),
                via: "relay pod kns-relay-x7k2p in shop".into(),
                auth: SearchAuth { kind: SearchAuthKind::Sigv4, user: None, from: None, profile: Some("shop-prod".into()), service: Some("es".into()), region: Some("eu-west-1".into()) },
                cluster: SearchCluster {
                    name: Some("123456789012:shop-logs".into()),
                    version: Some("2.17.0".into()),
                    distribution: "opensearch".into(),
                    health: Some("green".into()),
                    nodes: Some(3),
                    active_shards: Some(42),
                    unassigned_shards: Some(0),
                },
                confirm_name: "shop-logs".into(),
            },
        );
        f.add(
            "indices",
            "SearchIndices",
            &SearchIndices {
                indices: vec![
                    SearchIndex {
                        name: "orders-2026.12".into(),
                        health: Some("green".into()),
                        status: Some("open".into()),
                        docs: Some(1234),
                        bytes: Some(5_242_880),
                        primaries: Some(1),
                        replicas: Some(1),
                        aliases: vec!["orders".into()],
                        data_stream: None,
                        system: false,
                    },
                    SearchIndex { name: ".kibana_1".into(), health: None, status: None, docs: None, bytes: None, primaries: None, replicas: None, aliases: vec![], data_stream: None, system: true },
                ],
                data_streams: vec!["logs-app".into()],
            },
        );
        f.add("indexReq", "SearchIndexRequest", &SearchIndexRequest { session: "os-1".into(), index: "orders".into() });
        f.add(
            "indexInfo",
            "SearchIndexInfo",
            &SearchIndexInfo {
                fields: vec![SearchField { name: "status".into(), type_name: "keyword".into() }, SearchField { name: "customer.name".into(), type_name: "text".into() }],
                mapping: "{\n  \"properties\": {}\n}".into(),
                settings: "{}".into(),
                shards: Some(1),
                replicas: Some(1),
                created: Some("2026-12-01T00:00:00Z".into()),
            },
        );
        f.add(
            "docsReqs",
            "SearchDocsRequest[]",
            &vec![
                SearchDocsRequest { session: "os-1".into(), index: "orders".into(), query: Some("status:paid".into()), dsl: None, from: 0, size: 50, sort: None, desc: false },
                SearchDocsRequest { session: "os-1".into(), index: "orders".into(), query: None, dsl: Some("{\"query\":{\"match_all\":{}}}".into()), from: 50, size: 50, sort: Some("created_at".into()), desc: true },
            ],
        );
        f.add(
            "hits",
            "SearchHits",
            &SearchHits {
                columns: vec!["status".into(), "customer.name".into()],
                hits: vec![SearchHit {
                    id: "o-1".into(),
                    index: "orders-2026.12".into(),
                    score: Some(1.5),
                    values: vec![Some("paid".into()), None],
                    source: "{\n  \"status\": \"paid\"\n}".into(),
                }],
                total: Some(1234),
                total_exact: true,
                took_ms: Some(3),
                request: "{\"from\":0,\"size\":50}".into(),
            },
        );
        f.add(
            "raws",
            "SearchRawRequest[]",
            &vec![
                SearchRawRequest { session: "os-1".into(), method: "GET".into(), path: "/_cat/indices?v".into(), body: None, write: false, confirm_text: None },
                SearchRawRequest { session: "os-1".into(), method: "PUT".into(), path: "/orders/_settings".into(), body: Some("{}".into()), write: true, confirm_text: Some("shop-logs".into()) },
            ],
        );
        f.add(
            "rawResponse",
            "SearchRawResponse",
            &SearchRawResponse { status: 200, body: "{}".into(), truncated: false, content_type: Some("application/json".into()), elapsed_ms: 12 },
        );
        f.check();
    }
}
