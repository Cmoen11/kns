//! The data store builder: workloads' env grouped by endpoint, servers in the cluster, notes.
use base64::Engine;
use serde_json::json;

use super::*;

fn b64(v: &str) -> String {
    base64::engine::general_purpose::STANDARD.encode(v)
}

fn deploy(ns: &str, name: &str, labels: Json, containers: Json) -> Json {
    json!({"metadata": {"namespace": ns, "name": name}, "spec": {"template": {"metadata": {"labels": labels}, "spec": {"containers": containers}}}})
}

fn fixture() -> (Vec<Workload>, EnvData, Vec<Svc>) {
    let deployments = vec![
        // Aurora writer + reader from split keys, password in a Secret
        deploy("shop", "orders", json!({"app": "orders"}), json!([{"name": "orders", "image": "ghcr.io/x/orders:1", "env": [
            {"name": "DB_HOST", "value": "orders.cluster-c4r9xk2m1abc.eu-north-1.rds.amazonaws.com"},
            {"name": "DB_READER_HOST", "value": "orders.cluster-ro-c4r9xk2m1abc.eu-north-1.rds.amazonaws.com"},
            {"name": "DB_PORT", "value": "5432"},
            {"name": "DB_NAME", "value": "orders"},
            {"name": "DB_USER", "value": "app"},
            {"name": "DB_PASSWORD", "valueFrom": {"secretKeyRef": {"name": "orders-db", "key": "password"}}},
            {"name": "OPENSEARCH_URL", "value": "https://vpc-shop-logs-abc123xyz.eu-west-1.es.amazonaws.com"}
        ]}])),
        // the same Aurora writer through a URL in a Secret (envFrom), and the in-cluster postgres by Service name
        deploy("shop", "api", json!({"app": "api"}), json!([{"name": "api", "image": "ghcr.io/x/api:1", "envFrom": [{"secretRef": {"name": "api-env"}}], "env": [
            {"name": "PGHOST", "value": "postgres"},
            {"name": "PGPORT", "value": "5432"},
            {"name": "PGUSER", "value": "reporting"},
            {"name": "PGDATABASE", "value": "reports"},
            {"name": "ELASTICSEARCH_URL", "value": "http://legacy-search:9200"}
        ]}])),
        // a Secret that cannot be read
        deploy("payments", "ledger", json!({"app": "ledger"}), json!([{"name": "ledger", "image": "ledger:2", "envFrom": [{"secretRef": {"name": "ledger-db"}}], "env": [
            {"name": "MYSQL_HOST", "value": "ledger.c4r9xk2m1abc.eu-north-1.rds.amazonaws.com"}
        ]}])),
    ];
    let statefulsets = vec![
        // a postgres server behind a Service and a headless one
        deploy("shop", "postgres", json!({"app": "postgres", "role": "db"}), json!([{"name": "postgres", "image": "postgres:17.2", "ports": [{"name": "pg", "containerPort": 5432}], "env": [
            {"name": "POSTGRES_PASSWORD", "valueFrom": {"secretKeyRef": {"name": "postgres", "key": "password"}}}
        ]}])),
        deploy("search", "opensearch", json!({"app": "opensearch"}), json!([{"name": "opensearch", "image": "opensearchproject/opensearch:2.17.0", "ports": [{"containerPort": 9200}], "env": [
            {"name": "discovery.type", "value": "single-node"}
        ]}])),
    ];
    let cronjobs = vec![json!({"metadata": {"namespace": "shop", "name": "orders-report"}, "spec": {"jobTemplate": {"spec": {"template": {"spec": {"containers": [
        {"name": "report", "image": "report:1", "env": [{"name": "DATABASE_URL", "value": "postgresql://report@orders.cluster-c4r9xk2m1abc.eu-north-1.rds.amazonaws.com:5432/orders?iam=true"},
            {"name": "SPRING_ELASTICSEARCH_URIS", "value": "http://opensearch.search.svc.cluster.local:9200"}]}
    ]}}}}}})];
    let pods = vec![
        // owned by a ReplicaSet: read through its Deployment
        json!({"metadata": {"namespace": "shop", "name": "orders-6d4f9-a", "ownerReferences": [{"kind": "ReplicaSet", "name": "orders-6d4f9", "controller": true}]}, "spec": {"containers": [{"name": "x", "image": "x"}]}}),
        // a bare pod with a postgres sidecar on localhost
        json!({"metadata": {"namespace": "shop", "name": "debug"}, "spec": {"containers": [{"name": "debug", "image": "busybox", "env": [{"name": "DATABASE_URL", "value": "postgres://dev:dev@localhost:5432/dev"}]}]}}),
        // kns's relay pod
        json!({"metadata": {"namespace": "shop", "name": "kns-relay-x", "labels": {"kns.dev/relay": "me"}}, "spec": {"containers": [{"name": "relay", "image": "alpine/socat", "env": [{"name": "DB_HOST", "value": "x.example.com"}]}]}}),
        // two CloudNativePG instances: one entry, the primary
        json!({"metadata": {"namespace": "payments", "name": "pg-1", "labels": {"cnpg.io/cluster": "pg", "cnpg.io/instanceRole": "replica"}, "ownerReferences": [{"kind": "Cluster", "name": "pg", "controller": true}]}, "spec": {"containers": [{"name": "postgres", "image": "ghcr.io/cloudnative-pg/postgresql:17"}]}}),
        json!({"metadata": {"namespace": "payments", "name": "pg-2", "labels": {"cnpg.io/cluster": "pg", "cnpg.io/instanceRole": "primary"}, "ownerReferences": [{"kind": "Cluster", "name": "pg", "controller": true}]}, "spec": {"containers": [{"name": "postgres", "image": "ghcr.io/cloudnative-pg/postgresql:17"}]}}),
    ];
    let workloads = workloads_of(&[("Deployment", deployments), ("StatefulSet", statefulsets), ("CronJob", cronjobs), ("Pod", pods)]);
    let mut data = EnvData::default();
    data.add("shop", "orders-db", true, &json!({"data": {"password": b64("hunter2")}}));
    data.add("shop", "api-env", true, &json!({"data": {"DATABASE_URL": b64("postgres://api:s3cret@orders.cluster-c4r9xk2m1abc.eu-north-1.rds.amazonaws.com:5432/orders")}}));
    let services = services_of(&[
        json!({"metadata": {"namespace": "shop", "name": "postgres"}, "spec": {"selector": {"app": "postgres"}, "ports": [{"port": 5432, "targetPort": "pg"}]}}),
        json!({"metadata": {"namespace": "shop", "name": "postgres-headless"}, "spec": {"clusterIP": "None", "selector": {"app": "postgres"}, "ports": [{"port": 5432}]}}),
        json!({"metadata": {"namespace": "shop", "name": "legacy-search"}, "spec": {"type": "ExternalName", "externalName": "search-legacy-k2j4h1.eu-north-1.es.amazonaws.com"}}),
        json!({"metadata": {"namespace": "search", "name": "opensearch"}, "spec": {"selector": {"app": "opensearch"}, "ports": [{"port": 9200}]}}),
    ]);
    (workloads, data, services)
}

fn find<'a>(stores: &'a [DataStore], host: &str) -> &'a DataStore {
    stores.iter().find(|s| s.host == host).unwrap_or_else(|| panic!("no store {host}: {:?}", stores.iter().map(|s| &s.host).collect::<Vec<_>>()))
}

fn users(st: &DataStore) -> Vec<String> {
    st.used_by.iter().map(|u| format!("{}/{}", u.workload.kind, u.workload.name)).collect()
}

#[test]
fn workloads_skip_owned_pods_and_relays_and_keep_one_operator_pod() {
    let (w, _, _) = fixture();
    let names: Vec<String> = w.iter().map(|w| format!("{} {}/{}", w.kind, w.namespace, w.name)).collect();
    assert_eq!(
        names,
        [
            "Deployment payments/ledger",
            "Pod payments/pg-2",
            "StatefulSet search/opensearch",
            "Deployment shop/api",
            "Pod shop/debug",
            "Deployment shop/orders",
            "CronJob shop/orders-report",
            "StatefulSet shop/postgres",
        ]
    );
}

#[test]
fn groups_by_endpoint_with_every_user() {
    let (w, data, svcs) = fixture();
    let stores = build(&w, &data, &svcs);
    let writer = find(&stores, "orders.cluster-c4r9xk2m1abc.eu-north-1.rds.amazonaws.com");
    assert_eq!((writer.kind, writer.engine, writer.provider, writer.port), (DataStoreKind::Sql, DataStoreEngine::Postgres, DataStoreProvider::Aurora, 5432));
    assert_eq!(writer.label, "Amazon Aurora PostgreSQL (writer)");
    assert_eq!(writer.region.as_deref(), Some("eu-north-1"));
    assert_eq!(users(writer), ["Deployment/api", "Deployment/orders", "CronJob/orders-report"]);
    assert_eq!(writer.databases, ["orders"]);
    assert!(writer.iam_auth, "the report job signs in with IAM");
    let orders = writer.used_by.iter().find(|u| u.workload.name == "orders").unwrap();
    assert_eq!(orders.user.as_deref(), Some("app"));
    assert_eq!(orders.password_from.as_deref(), Some("env DB_PASSWORD (secret/orders-db:password)"));
    let api = writer.used_by.iter().find(|u| u.workload.name == "api").unwrap();
    assert_eq!(api.keys, ["DATABASE_URL"]);
    assert!(api.password_from.as_deref().is_some_and(|f| f.contains("secret/api-env")));

    let reader = find(&stores, "orders.cluster-ro-c4r9xk2m1abc.eu-north-1.rds.amazonaws.com");
    assert_eq!((reader.provider, users(reader)), (DataStoreProvider::AuroraReader, vec!["Deployment/orders".to_string()]));

    let os = find(&stores, "vpc-shop-logs-abc123xyz.eu-west-1.es.amazonaws.com");
    assert_eq!((os.kind, os.provider, os.in_vpc, os.port, os.scheme.as_deref()), (DataStoreKind::Search, DataStoreProvider::OpenSearchService, Some(true), 443, Some("https")));
    assert_eq!(os.label, "Amazon OpenSearch Service");
}

#[test]
fn never_carries_a_password() {
    let (w, data, svcs) = fixture();
    let json = serde_json::to_string(&build(&w, &data, &svcs)).unwrap();
    assert!(!json.contains("hunter2") && !json.contains("s3cret") && !json.contains("dev:dev"), "{json}");
}

#[test]
fn servers_in_the_cluster_take_the_apps_that_name_their_service() {
    let (w, data, svcs) = fixture();
    let stores = build(&w, &data, &svcs);
    let pg = find(&stores, "postgres.shop");
    let server = pg.server.as_ref().expect("server");
    assert_eq!((server.workload.kind.as_str(), server.container.as_str(), server.port), ("StatefulSet", "postgres", 5432));
    assert_eq!(server.services, ["postgres.shop", "postgres-headless.shop"]);
    assert_eq!((pg.provider, pg.label.as_str(), pg.port), (DataStoreProvider::Cluster, "PostgreSQL in the cluster", 5432));
    assert_eq!(users(pg), ["Deployment/api"]);
    assert_eq!(pg.used_by[0].host, "postgres");
    assert_eq!(pg.databases, ["reports"]);
    // the server's own env names no endpoint
    assert_eq!(stores.iter().filter(|s| s.host.starts_with("postgres")).count(), 1);

    let os = find(&stores, "opensearch.search");
    assert_eq!((os.engine, os.server.as_ref().map(|s| s.workload.name.as_str())), (DataStoreEngine::Opensearch, Some("opensearch")));
    assert_eq!(users(os), ["CronJob/orders-report"]);

    // CloudNativePG: the primary pod, no Service
    let cnpg = find(&stores, "pg-2.payments");
    assert_eq!(cnpg.server.as_ref().map(|s| (s.workload.kind.as_str(), s.services.len())), Some(("Pod", 0)));
}

#[test]
fn external_name_services_are_followed_and_sidecars_stay_per_pod() {
    let (w, data, svcs) = fixture();
    let stores = build(&w, &data, &svcs);
    let legacy = find(&stores, "search-legacy-k2j4h1.eu-north-1.es.amazonaws.com");
    assert_eq!((legacy.provider, legacy.in_vpc, legacy.via_service.as_deref()), (DataStoreProvider::OpenSearchService, Some(false), Some("legacy-search.shop")));
    assert_eq!(legacy.used_by[0].host, "legacy-search");
    let side = find(&stores, "localhost");
    assert_eq!((side.provider, side.id.as_str()), (DataStoreProvider::Sidecar, "sql/localhost:5432@shop/Pod/debug"));
    assert!(!stores.iter().any(|s| s.host == "x.example.com"), "relay pods are not apps");
}

#[test]
fn sorted_sql_first_then_managed_before_others() {
    let (w, data, svcs) = fixture();
    let stores = build(&w, &data, &svcs);
    let order: Vec<(DataStoreKind, DataStoreProvider)> = stores.iter().map(|s| (s.kind, s.provider)).collect();
    let mut sorted = order.clone();
    sorted.sort();
    assert_eq!(order, sorted);
    assert_eq!(stores[0].provider, DataStoreProvider::Aurora);
}

#[test]
fn an_app_with_postgres_client_keys_is_not_a_server() {
    let w = workloads_of(&[(
        "Deployment",
        vec![deploy("shop", "web", json!({"app": "web"}), json!([{"name": "web", "image": "web:1", "env": [
            {"name": "POSTGRES_HOST", "value": "db.example.com"}, {"name": "POSTGRES_PASSWORD", "value": "x"}, {"name": "POSTGRES_USER", "value": "web"}
        ]}]))],
    )]);
    let stores = build(&w, &EnvData::default(), &[]);
    assert_eq!(stores.len(), 1, "{stores:?}");
    assert!(stores[0].server.is_none());
    assert_eq!((stores[0].host.as_str(), stores[0].provider), ("db.example.com", DataStoreProvider::External));
}

#[test]
fn notes_name_what_could_not_be_read() {
    assert_eq!(unreadable_note("Secret", &[]), None);
    let failed: Vec<(String, String, String)> = (0..10).map(|i| ("shop".to_string(), format!("s{i}"), "Forbidden".to_string())).collect();
    let note = unreadable_note("Secret", &failed).unwrap();
    assert!(note.starts_with("10 Secrets could not be read (Forbidden): endpoints and users in them are not shown: shop/s0, shop/s1"), "{note}");
    assert!(note.ends_with("and 2 more"), "{note}");
    let one = unreadable_note("Secret", &failed[..1]).unwrap();
    assert!(one.starts_with("1 Secret could not"), "{one}");
}

#[test]
fn references_are_per_namespace() {
    let (w, _, _) = fixture();
    let refs = references(&w);
    assert!(refs.contains(&("payments".into(), "ledger-db".into(), true)));
    assert!(refs.contains(&("shop".into(), "orders-db".into(), true)));
    assert!(refs.contains(&("shop".into(), "api-env".into(), true)));
}

#[test]
fn the_service_that_maps_to_the_server_port_comes_before_a_one_port_metrics_service() {
    let w = workloads_of(&[(
        "StatefulSet",
        vec![deploy("shop", "postgres", json!({"app": "postgres"}), json!([
            {"name": "postgres", "image": "postgres:17", "ports": [{"name": "pg", "containerPort": 5432}]},
            {"name": "exporter", "image": "quay.io/prometheuscommunity/postgres-exporter", "ports": [{"containerPort": 9187}]}
        ]))],
    )]);
    let svcs = services_of(&[
        json!({"metadata": {"namespace": "shop", "name": "pgm"}, "spec": {"selector": {"app": "postgres"}, "ports": [{"port": 9187}]}}),
        json!({"metadata": {"namespace": "shop", "name": "postgres"}, "spec": {"selector": {"app": "postgres"}, "ports": [{"port": 5432, "targetPort": "pg"}]}}),
    ]);
    let stores = build(&w, &EnvData::default(), &svcs);
    let pg = stores.iter().find(|s| s.server.is_some()).expect("server");
    assert_eq!((pg.host.as_str(), pg.port), ("postgres.shop", 5432));
    assert_eq!(pg.server.as_ref().unwrap().services, ["postgres.shop", "pgm.shop"]);
}

#[test]
fn one_container_naming_two_databases_on_one_server_is_listed_for_both() {
    let host = "orders.cluster-c4r9xk2m1abc.eu-north-1.rds.amazonaws.com";
    let w = workloads_of(&[(
        "Deployment",
        vec![deploy("shop", "api", json!({"app": "api"}), json!([{"name": "api", "image": "api:1", "env": [
            {"name": "ORDERS_DATABASE_URL", "value": format!("postgres://api@{host}:5432/orders")},
            {"name": "BILLING_DATABASE_URL", "value": format!("postgres://api@{host}:5432/billing")}
        ]}]))],
    )]);
    let stores = build(&w, &EnvData::default(), &[]);
    assert_eq!(stores.len(), 1, "{stores:?}");
    assert_eq!(stores[0].databases, ["billing", "orders"]);
    assert_eq!(stores[0].used_by.len(), 2);
}
