//! `:datastores`: every SQL database and OpenSearch / Elasticsearch cluster the apps of a namespace
//! (or of the context) use, in one list (docs/tools.md#datastores).
//!
//! Lists the Deployments, StatefulSets, DaemonSets, CronJobs and pods without a workload (one pod
//! per operator-owned set, such as a CloudNativePG cluster), reads the ConfigMaps and Secrets their
//! containers' env refers to (8 at a time), resolves each container's env and finds the endpoints
//! in it with `crate::endpoints`. Database and search servers that run in the cluster are entries
//! of their own; an app that names one of their Services is listed under the server. An
//! ExternalName Service the env names is followed to its host.
//!
//! Only reads. A list or a Secret that cannot be read becomes a note, never an error. Passwords and
//! API keys never leave Rust: only the env key and Secret they come from. Every free text from the
//! cluster passes `clean_untrusted`.
use std::collections::{BTreeMap, BTreeSet, HashMap};

use futures::StreamExt;

use crate::{
    contract::{DataStore, DataStoreEngine, DataStoreKind, DataStoreMap, DataStoreProvider, DataStoreServer, DataStoreUser, DataStoreWorkload, DataStoresRequest, DbEngine, DbProvider},
    database,
    endpoints::{self, Provider, SearchFlavor},
    env::{self, RawEnv},
    ipc::{Gvr, Json, Result},
    redact::clean_untrusted,
    relations,
    session::{Session, api_path},
    state::AppState,
};

/// Workloads read per map; a bigger cluster gets a note.
pub const MAX_WORKLOADS: usize = 1500;
/// ConfigMaps and Secrets read per map.
pub const MAX_READS: usize = 800;
const MAX_NAMESPACES: usize = 40;
const CONCURRENCY: usize = 8;
const MAX_TEXT: usize = 300;
/// Names listed in one note.
const MAX_NAMED: usize = 8;

fn s(v: &Json) -> &str {
    v.as_str().unwrap_or_default()
}

fn arr(v: &Json) -> &[Json] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn text(v: &str) -> String {
    clean_untrusted(v, MAX_TEXT)
}

fn opt_text(v: &Option<String>) -> Option<String> {
    v.as_deref().map(text)
}

// ───────────────────────── what is read ─────────────────────────

/// A workload (or a pod without one) and its pod template.
#[derive(Debug, Clone)]
pub struct Workload {
    pub kind: String,
    pub namespace: String,
    pub name: String,
    pub spec: Json,
    pub labels: Json,
}

impl Workload {
    fn reference(&self) -> DataStoreWorkload {
        DataStoreWorkload { kind: self.kind.clone(), namespace: self.namespace.clone(), name: text(&self.name) }
    }
    fn id(&self) -> String {
        format!("{}/{}/{}", self.namespace, self.kind, self.name)
    }
}

/// Owner kinds whose pods are read through the owner's template.
const TEMPLATED_OWNERS: [&str; 5] = ["ReplicaSet", "StatefulSet", "DaemonSet", "Job", "Node"];

/// The workloads of the lists: `(kind, items)` with kind `Deployment`, ..., `Pod`. Pods owned by a
/// workload are left out; of pods an operator owns (a CloudNativePG `Cluster`), one per owner, the
/// primary when labelled. kns's own relay pods are left out.
pub fn workloads_of(lists: &[(&str, Vec<Json>)]) -> Vec<Workload> {
    let mut out = Vec::new();
    let mut owned: BTreeMap<(String, String, String), &Json> = BTreeMap::new();
    for (kind, items) in lists {
        for o in items {
            let ns = s(&o["metadata"]["namespace"]).to_string();
            let name = s(&o["metadata"]["name"]).to_string();
            if *kind == "Pod" {
                if o["metadata"]["labels"].get(crate::relay::RELAY_LABEL).is_some() {
                    continue;
                }
                let refs = arr(&o["metadata"]["ownerReferences"]);
                if let Some(r) = refs.iter().find(|r| r["controller"].as_bool() == Some(true)).or_else(|| refs.first()) {
                    let owner_kind = s(&r["kind"]);
                    if TEMPLATED_OWNERS.contains(&owner_kind) {
                        continue;
                    }
                    let key = (ns.clone(), owner_kind.to_string(), s(&r["name"]).to_string());
                    let primary = database::is_primary(&o["metadata"]["labels"]);
                    match owned.get(&key) {
                        Some(prev) if !primary || database::is_primary(&prev["metadata"]["labels"]) => {}
                        _ => {
                            owned.insert(key, o);
                        }
                    }
                    continue;
                }
            }
            let Some(spec) = relations::pod_spec(o) else { continue };
            let labels = relations::pod_labels(o).cloned().unwrap_or(Json::Null);
            out.push(Workload { kind: kind.to_string(), namespace: ns, name, spec: spec.clone(), labels });
        }
    }
    for o in owned.into_values() {
        if let Some(spec) = relations::pod_spec(o) {
            out.push(Workload {
                kind: "Pod".into(),
                namespace: s(&o["metadata"]["namespace"]).to_string(),
                name: s(&o["metadata"]["name"]).to_string(),
                spec: spec.clone(),
                labels: o["metadata"]["labels"].clone(),
            });
        }
    }
    out.sort_by(|a, b| (&a.namespace, &a.name, &a.kind).cmp(&(&b.namespace, &b.name, &b.kind)));
    out
}

/// The containers of a workload (init containers that keep running, too: native sidecars).
fn containers(spec: &Json) -> Vec<&Json> {
    arr(&spec["containers"]).iter().chain(arr(&spec["initContainers"]).iter().filter(|c| c["restartPolicy"].as_str() == Some("Always"))).collect()
}

/// The ConfigMaps and Secrets a set of workloads' env refers to: (namespace, name, is a Secret).
pub fn references(workloads: &[Workload]) -> BTreeSet<(String, String, bool)> {
    let mut out = BTreeSet::new();
    for w in workloads {
        for c in containers(&w.spec) {
            let (cms, secrets) = env::referenced(c);
            out.extend(cms.into_iter().map(|n| (w.namespace.clone(), n, false)));
            out.extend(secrets.into_iter().map(|n| (w.namespace.clone(), n, true)));
        }
    }
    out
}

/// The data of the ConfigMaps and Secrets that could be read, by namespace and name.
#[derive(Default)]
pub struct EnvData {
    pub cms: HashMap<String, HashMap<String, BTreeMap<String, String>>>,
    pub secrets: HashMap<String, HashMap<String, BTreeMap<String, String>>>,
}

impl EnvData {
    pub fn add(&mut self, ns: &str, name: &str, secret: bool, obj: &Json) {
        let map = if secret { &mut self.secrets } else { &mut self.cms };
        map.entry(ns.to_string()).or_default().insert(name.to_string(), env::object_data(obj, secret));
    }
    fn env(&self, ns: &str, c: &Json) -> Vec<RawEnv> {
        let empty = HashMap::new();
        env::collect_env(c, self.cms.get(ns).unwrap_or(&empty), self.secrets.get(ns).unwrap_or(&empty))
    }
}

/// A Service, for following names in the env.
#[derive(Debug, Clone)]
pub struct Svc {
    pub namespace: String,
    pub name: String,
    pub selector: serde_json::Map<String, Json>,
    /// (port, targetPort as written or the port)
    pub ports: Vec<(u16, Json)>,
    pub external_name: Option<String>,
}

pub fn services_of(items: &[Json]) -> Vec<Svc> {
    items
        .iter()
        .map(|o| Svc {
            namespace: s(&o["metadata"]["namespace"]).to_string(),
            name: s(&o["metadata"]["name"]).to_string(),
            selector: o["spec"]["selector"].as_object().cloned().unwrap_or_default(),
            ports: arr(&o["spec"]["ports"])
                .iter()
                .filter_map(|p| {
                    let port = u16::try_from(p["port"].as_u64()?).ok()?;
                    Some((port, if p["targetPort"].is_null() { Json::from(port) } else { p["targetPort"].clone() }))
                })
                .collect(),
            external_name: (o["spec"]["type"].as_str() == Some("ExternalName"))
                .then(|| o["spec"]["externalName"].as_str().map(|h| h.trim_end_matches('.').to_ascii_lowercase()))
                .flatten()
                .filter(|h| endpoints::valid_host(h)),
        })
        .collect()
}

// ───────────────────────── servers in the cluster ─────────────────────────

/// A database or search server a workload runs: (kind, engine, container, image, port).
type Server = (DataStoreKind, DataStoreEngine, String, String, u16);

fn sql_engine(e: DbEngine) -> DataStoreEngine {
    match e {
        DbEngine::Postgres => DataStoreEngine::Postgres,
        DbEngine::Mysql => DataStoreEngine::Mysql,
    }
}

fn search_engine(f: SearchFlavor) -> DataStoreEngine {
    match f {
        SearchFlavor::OpenSearch => DataStoreEngine::Opensearch,
        SearchFlavor::Elasticsearch => DataStoreEngine::Elasticsearch,
    }
}

fn engine_word(e: DataStoreEngine) -> &'static str {
    match e {
        DataStoreEngine::Postgres => "PostgreSQL",
        DataStoreEngine::Mysql => "MySQL",
        DataStoreEngine::Opensearch => "OpenSearch",
        DataStoreEngine::Elasticsearch => "Elasticsearch",
    }
}

/// The servers a workload runs. A SQL server needs more than a client's env keys
/// (`POSTGRES_HOST` + `POSTGRES_PASSWORD` is an app): a database image, the server's env, its
/// port declared, or a CloudNativePG label.
pub fn servers_of(w: &Workload, data: &EnvData) -> Vec<Server> {
    let mut out = Vec::new();
    let cs = arr(&w.spec["containers"]);
    let found = database::detect_container(&w.spec).filter(|(name, image, engine, port)| {
        let c = cs.iter().find(|c| s(&c["name"]) == name);
        database::engine_of_image(image).is_some()
            || c.is_some_and(|c| endpoints::is_sql_server_env(&data.env(&w.namespace, c)))
            || c.is_some_and(|c| arr(&c["ports"]).iter().any(|p| p["containerPort"].as_u64() == Some(u64::from(*port)) && *port == endpoints::default_port(*engine)))
    });
    let found = found.or_else(|| {
        (w.labels.get("cnpg.io/cluster").is_some()).then(|| cs.first().map(|c| (s(&c["name"]).to_string(), s(&c["image"]).to_string(), DbEngine::Postgres, 5432))).flatten()
    });
    if let Some((c, image, engine, port)) = found {
        out.push((DataStoreKind::Sql, sql_engine(engine), c, image, port));
    }
    if let Some((c, image, flavor, port)) = endpoints::detect_search_container(&w.spec) {
        out.push((DataStoreKind::Search, search_engine(flavor), c, image, port));
    }
    out
}

/// The Services that select a workload's pods, each with the Service port that reaches `port`.
fn services_for<'a>(w: &Workload, container: &str, port: u16, services: &'a [Svc]) -> Vec<(&'a Svc, u16)> {
    let port_names: Vec<&str> = arr(&w.spec["containers"])
        .iter()
        .filter(|c| s(&c["name"]) == container)
        .flat_map(|c| arr(&c["ports"]).iter())
        .filter(|p| p["containerPort"].as_u64() == Some(u64::from(port)))
        .filter_map(|p| p["name"].as_str())
        .collect();
    let mut out = Vec::new();
    for svc in services.iter().filter(|x| x.namespace == w.namespace && !x.selector.is_empty() && x.external_name.is_none()) {
        if !svc.selector.iter().all(|(k, v)| w.labels.get(k) == Some(v)) {
            continue;
        }
        let exact = svc.ports.iter().find(|(_, t)| t.as_u64() == Some(u64::from(port)) || t.as_str().is_some_and(|n| port_names.contains(&n)));
        // a Service with one port whose target cannot be matched (a number the container does not
        // declare): kept, after the ones that do map to the server's port
        let hit = exact.map(|h| (h, true)).or_else(|| (svc.ports.len() == 1).then(|| (&svc.ports[0], false)));
        if let Some(((p, _), exact)) = hit {
            out.push((svc, *p, exact));
        }
    }
    // the Services that map to the server's port first; the plain one before headless and per-role ones
    out.sort_by_key(|(svc, _, exact)| (!exact, svc.name.contains("headless") || svc.name.ends_with("-hl"), svc.name.len(), svc.name.clone()));
    out.into_iter().map(|(svc, p, _)| (svc, p)).collect()
}

// ───────────────────────── labels ─────────────────────────

fn sql_provider(p: &Provider, engine: DbEngine) -> (DataStoreProvider, String) {
    let (dp, label, _) = database::provider_of(p, engine);
    let provider = match dp {
        DbProvider::Aurora => DataStoreProvider::Aurora,
        DbProvider::AuroraReader => DataStoreProvider::AuroraReader,
        DbProvider::RdsProxy => DataStoreProvider::RdsProxy,
        DbProvider::Rds => DataStoreProvider::Rds,
        DbProvider::Cluster => DataStoreProvider::Cluster,
        DbProvider::Sidecar => DataStoreProvider::Sidecar,
        DbProvider::External => DataStoreProvider::External,
    };
    (provider, label)
}

fn sql_db_provider(p: DataStoreProvider) -> DbProvider {
    match p {
        DataStoreProvider::Aurora => DbProvider::Aurora,
        DataStoreProvider::AuroraReader => DbProvider::AuroraReader,
        DataStoreProvider::RdsProxy => DbProvider::RdsProxy,
        DataStoreProvider::Rds => DbProvider::Rds,
        _ => DbProvider::External,
    }
}

/// What the search view calls where a cluster runs.
pub fn search_provider(p: &Provider, flavor: SearchFlavor) -> (DataStoreProvider, String) {
    let e = engine_word(search_engine(flavor));
    match p {
        Provider::AwsOpenSearch { .. } => (DataStoreProvider::OpenSearchService, "Amazon OpenSearch Service".into()),
        Provider::AwsOpenSearchServerless { .. } => (DataStoreProvider::OpenSearchServerless, "Amazon OpenSearch Serverless".into()),
        Provider::InCluster => (DataStoreProvider::Cluster, format!("{e} in the cluster")),
        Provider::Loopback => (DataStoreProvider::Sidecar, format!("{e} sidecar (localhost)")),
        _ => (DataStoreProvider::External, format!("{e} at another host")),
    }
}

// ───────────────────────── grouping ─────────────────────────

/// One endpoint as an app's env names it, before grouping.
struct Use {
    kind: DataStoreKind,
    engine: DataStoreEngine,
    flavor: Option<SearchFlavor>,
    db_engine: Option<DbEngine>,
    engine_guessed: bool,
    host: String,
    port: u16,
    provider: Provider,
    scheme: Option<String>,
    user: DataStoreUser,
}

fn sql_use(w: &Workload, container: &str, ep: &endpoints::SqlEndpoint) -> Use {
    Use {
        kind: DataStoreKind::Sql,
        engine: sql_engine(ep.engine),
        flavor: None,
        db_engine: Some(ep.engine),
        engine_guessed: ep.engine_guessed,
        host: ep.host.to_ascii_lowercase(),
        port: ep.port,
        provider: ep.provider.clone(),
        scheme: None,
        user: DataStoreUser {
            workload: w.reference(),
            container: text(container),
            host: text(&ep.host),
            port: ep.port,
            keys: ep.keys.iter().map(|k| text(k)).collect(),
            database: opt_text(&ep.database),
            user: opt_text(&ep.user),
            user_from: opt_text(&ep.user_from),
            password_from: opt_text(&ep.password_from),
            api_key_from: None,
            iam_auth: ep.iam_auth,
        },
    }
}

fn search_use(w: &Workload, container: &str, ep: &endpoints::SearchEndpoint) -> Use {
    Use {
        kind: DataStoreKind::Search,
        engine: search_engine(ep.flavor),
        flavor: Some(ep.flavor),
        db_engine: None,
        engine_guessed: false,
        host: ep.host.to_ascii_lowercase(),
        port: ep.port,
        provider: ep.provider.clone(),
        scheme: Some(ep.scheme.clone()),
        user: DataStoreUser {
            workload: w.reference(),
            container: text(container),
            host: text(&ep.host),
            port: ep.port,
            keys: ep.keys.iter().map(|k| text(k)).collect(),
            database: None,
            user: opt_text(&ep.user),
            user_from: opt_text(&ep.user_from),
            password_from: opt_text(&ep.password_from),
            api_key_from: opt_text(&ep.api_key_from),
            iam_auth: false,
        },
    }
}

fn kind_word(k: DataStoreKind) -> &'static str {
    match k {
        DataStoreKind::Sql => "sql",
        DataStoreKind::Search => "search",
    }
}

#[derive(Default)]
struct Grouper {
    stores: Vec<DataStore>,
    by_id: HashMap<String, usize>,
    /// (kind, `svc.ns`) → (Service port, store id)
    server_services: HashMap<(DataStoreKind, String), Vec<(u16, String)>>,
    /// (kind, workload id) → (container port, store id): `localhost` in the server's own pod
    server_pods: HashMap<(DataStoreKind, String), Vec<(u16, String)>>,
}

impl Grouper {
    fn add_server(&mut self, w: &Workload, (kind, engine, container, image, port): Server, services: &[Svc]) {
        let id = format!("server/{}/{container}", w.id());
        let svcs = services_for(w, &container, port, services);
        for (svc, p) in &svcs {
            self.server_services.entry((kind, format!("{}.{}", svc.name, svc.namespace))).or_default().push((*p, id.clone()));
        }
        self.server_pods.entry((kind, w.id())).or_default().push((port, id.clone()));
        let (host, svc_port) = match svcs.first() {
            Some((svc, p)) => (format!("{}.{}", svc.name, svc.namespace), *p),
            None => (format!("{}.{}", w.name, w.namespace), port),
        };
        let store = DataStore {
            id: id.clone(),
            kind,
            engine,
            provider: DataStoreProvider::Cluster,
            label: format!("{} in the cluster", engine_word(engine)),
            host: text(&host),
            port: svc_port,
            region: None,
            databases: vec![],
            iam_auth: false,
            engine_guessed: false,
            in_vpc: None,
            scheme: None,
            via_service: None,
            server: Some(DataStoreServer {
                workload: w.reference(),
                container: text(&container),
                image: text(&image),
                port,
                services: svcs.iter().map(|(svc, _)| text(&format!("{}.{}", svc.name, svc.namespace))).collect(),
            }),
            used_by: vec![],
        };
        self.by_id.insert(id, self.stores.len());
        self.stores.push(store);
    }

    fn server_match(map: &HashMap<(DataStoreKind, String), Vec<(u16, String)>>, kind: DataStoreKind, key: &str, port: u16) -> Option<String> {
        let list = map.get(&(kind, key.to_string()))?;
        list.iter().find(|(p, _)| *p == port).or_else(|| (list.len() == 1).then(|| &list[0])).map(|(_, id)| id.clone())
    }

    fn push_user(&mut self, id: &str, u: Use) {
        let Some(&i) = self.by_id.get(id) else { return };
        let store = &mut self.stores[i];
        // one container may name two databases (or users) on the same server: both are listed
        if !store.used_by.iter().any(|x| x.workload == u.user.workload && x.container == u.user.container && x.database == u.user.database && x.user == u.user.user) {
            store.used_by.push(u.user);
        }
    }

    fn add_use(&mut self, w: &Workload, mut u: Use, services: &[Svc]) {
        let mut via_service = None;
        let key_host = match &u.provider {
            Provider::InCluster => {
                let Some(cn) = endpoints::cluster_name(&u.host) else { return };
                let svc_key = format!("{}.{}", cn.service, cn.namespace.clone().unwrap_or_else(|| w.namespace.clone()));
                let svc = services.iter().find(|x| format!("{}.{}", x.name, x.namespace) == svc_key);
                match svc.and_then(|x| x.external_name.clone()).filter(|_| cn.pod.is_none()) {
                    // an ExternalName Service: the host it points at
                    Some(target) => {
                        u.provider = endpoints::classify(&target);
                        u.host = target.clone();
                        via_service = Some(svc_key);
                        target
                    }
                    None => {
                        if let Some(id) = Self::server_match(&self.server_services, u.kind, &svc_key, u.port) {
                            return self.push_user(&id, u);
                        }
                        svc_key
                    }
                }
            }
            Provider::Loopback => {
                if let Some(id) = Self::server_match(&self.server_pods, u.kind, &w.id(), u.port).filter(|id| self.by_id.contains_key(id)) {
                    return self.push_user(&id, u);
                }
                u.host.clone()
            }
            _ => u.host.clone(),
        };
        let mut id = format!("{}/{key_host}:{}", kind_word(u.kind), u.port);
        if u.provider == Provider::Loopback {
            // localhost is a different server in every pod
            id.push_str(&format!("@{}", w.id()));
        }
        if !self.by_id.contains_key(&id) {
            let (provider, label) = match (u.db_engine, u.flavor) {
                (Some(e), _) if u.engine_guessed => {
                    let (p, l) = sql_provider(&u.provider, e);
                    (p, database::label_without_engine(sql_db_provider(p), l))
                }
                (Some(e), _) => sql_provider(&u.provider, e),
                (_, Some(f)) => search_provider(&u.provider, f),
                _ => return,
            };
            let store = DataStore {
                id: id.clone(),
                kind: u.kind,
                engine: u.engine,
                provider,
                label,
                host: text(&key_host),
                port: u.port,
                region: u.provider.region().map(str::to_string),
                databases: vec![],
                iam_auth: false,
                engine_guessed: u.engine_guessed,
                in_vpc: endpoints::opensearch_in_vpc(&key_host),
                scheme: u.scheme.clone(),
                via_service: via_service.as_deref().map(text),
                server: None,
                used_by: vec![],
            };
            self.by_id.insert(id.clone(), self.stores.len());
            self.stores.push(store);
        }
        // another app's env names the engine of a store the first one did not
        if let (Some(&i), Some(e), false) = (self.by_id.get(&id), u.db_engine, u.engine_guessed)
            && self.stores[i].engine_guessed
        {
            let (provider, label) = sql_provider(&u.provider, e);
            let s = &mut self.stores[i];
            (s.engine, s.provider, s.label, s.engine_guessed) = (sql_engine(e), provider, label, false);
        }
        self.push_user(&id, u);
    }
}

/// Every data store of the workloads, servers in the cluster included: SQL first, then search;
/// managed services before other hosts, Services and sidecars; then by host.
pub fn build(workloads: &[Workload], data: &EnvData, services: &[Svc]) -> Vec<DataStore> {
    let mut g = Grouper::default();
    let mut servers: HashMap<String, Vec<Server>> = HashMap::new();
    for w in workloads {
        let found = servers_of(w, data);
        for sv in &found {
            g.add_server(w, sv.clone(), services);
        }
        servers.insert(w.id(), found);
    }
    for w in workloads {
        let own = servers.get(&w.id()).map(Vec::as_slice).unwrap_or_default();
        for c in containers(&w.spec) {
            let name = s(&c["name"]);
            let env = data.env(&w.namespace, c);
            let serves = |k: DataStoreKind| own.iter().any(|(kind, _, cn, _, _)| *kind == k && cn == name);
            if !serves(DataStoreKind::Sql) {
                for ep in endpoints::sql_endpoints(&env) {
                    g.add_use(w, sql_use(w, name, &ep), services);
                }
            }
            if !serves(DataStoreKind::Search) {
                for ep in endpoints::search_endpoints(&env) {
                    g.add_use(w, search_use(w, name, &ep), services);
                }
            }
        }
    }
    let mut stores = g.stores;
    for st in &mut stores {
        st.used_by.sort_by(|a, b| (&a.workload.namespace, &a.workload.name, &a.container).cmp(&(&b.workload.namespace, &b.workload.name, &b.container)));
        let dbs: BTreeSet<String> = st.used_by.iter().filter_map(|u| u.database.clone()).filter(|d| !d.is_empty()).collect();
        st.databases = dbs.into_iter().collect();
        st.iam_auth = st.used_by.iter().any(|u| u.iam_auth);
    }
    stores.sort_by(|a, b| (a.kind, a.provider, &a.host, a.port, &a.id).cmp(&(b.kind, b.provider, &b.host, b.port, &b.id)));
    stores
}

/// One note for the objects that could not be read.
pub fn unreadable_note(what: &str, failed: &[(String, String, String)]) -> Option<String> {
    if failed.is_empty() {
        return None;
    }
    let reasons: BTreeSet<&str> = failed.iter().map(|(_, _, r)| r.as_str()).collect();
    let names: Vec<String> = failed.iter().take(MAX_NAMED).map(|(ns, n, _)| format!("{ns}/{n}")).collect();
    let more = if failed.len() > MAX_NAMED { format!(" and {} more", failed.len() - MAX_NAMED) } else { String::new() };
    Some(text(&format!(
        "{} {what}{} could not be read ({}): endpoints and users in them are not shown: {}{more}",
        failed.len(),
        if failed.len() == 1 { "" } else { "s" },
        reasons.into_iter().collect::<Vec<_>>().join(", "),
        names.join(", ")
    )))
}

// ───────────────────────── reading ─────────────────────────

async fn list(session: &Session, notes: &mut Vec<String>, gvr: &Gvr, scope: Option<&str>, fallback: &[String]) -> Vec<Json> {
    let resource = gvr.resource.as_str();
    let items = |l: Json| arr(&l["items"]).to_vec();
    match session.get(&api_path(gvr, scope, None)).await {
        Ok(l) => items(l),
        Err(e) if e.code == 403 && scope.is_none() && !fallback.is_empty() => {
            let mut out = Vec::new();
            let mut failed = 0;
            for ns in fallback.iter().take(MAX_NAMESPACES) {
                match session.get(&api_path(gvr, Some(ns), None)).await {
                    Ok(l) => out.extend(items(l)),
                    Err(_) => failed += 1,
                }
            }
            let shown = fallback.iter().take(MAX_NAMESPACES).cloned().collect::<Vec<_>>().join(", ");
            notes.push(text(&format!("{resource}: forbidden across all namespaces; looked in {shown}{}", if failed > 0 { format!(" ({failed} refused)") } else { String::new() })));
            out
        }
        Err(e) if e.code == 403 => {
            notes.push(format!("{resource}: forbidden"));
            vec![]
        }
        Err(e) => {
            notes.push(format!("{resource}: {}", clean_untrusted(e.message.lines().next().unwrap_or_default(), 200)));
            vec![]
        }
    }
}

pub async fn data_stores(state: &AppState, req: &DataStoresRequest) -> Result<DataStoreMap> {
    let session = state.session(&req.context).await?;
    let mut notes = Vec::new();
    let scope = req.namespace.as_deref().filter(|n| !n.is_empty());
    let kinds = [
        ("Deployment", Gvr::new("apps", "v1", "deployments")),
        ("StatefulSet", Gvr::new("apps", "v1", "statefulsets")),
        ("DaemonSet", Gvr::new("apps", "v1", "daemonsets")),
        ("CronJob", Gvr::new("batch", "v1", "cronjobs")),
        ("Pod", Gvr::new("", "v1", "pods")),
    ];
    let mut lists = Vec::new();
    for (kind, gvr) in &kinds {
        lists.push((*kind, list(&session, &mut notes, gvr, scope, &req.namespaces).await));
    }
    let services = services_of(&list(&session, &mut notes, &Gvr::new("", "v1", "services"), scope, &req.namespaces).await);
    let mut workloads = workloads_of(&lists);
    drop(lists);
    if workloads.len() > MAX_WORKLOADS {
        notes.push(format!("{} workloads; read the first {MAX_WORKLOADS} (by namespace and name)", workloads.len()));
        workloads.truncate(MAX_WORKLOADS);
    }

    let mut refs: Vec<(String, String, bool)> = references(&workloads).into_iter().collect();
    if refs.len() > MAX_READS {
        notes.push(format!("{} ConfigMaps and Secrets named in env; read the first {MAX_READS}: endpoints in the others are not shown", refs.len()));
        refs.truncate(MAX_READS);
    }
    let session = &session;
    let read: Vec<((String, String, bool), Result<Json>)> = futures::stream::iter(refs)
        .map(|r| async move {
            let gvr = if r.2 { Gvr::new("", "v1", "secrets") } else { Gvr::new("", "v1", "configmaps") };
            let got = session.get(&api_path(&gvr, Some(&r.0), Some(&r.1))).await;
            (r, got)
        })
        .buffer_unordered(CONCURRENCY)
        .collect()
        .await;
    let mut data = EnvData::default();
    let (mut bad_secrets, mut bad_cms) = (Vec::new(), Vec::new());
    for ((ns, name, secret), got) in read {
        match got {
            Ok(obj) => data.add(&ns, &name, secret, &obj),
            // an optional reference to an object that is not there names nothing
            Err(e) if e.code == 404 => {}
            Err(e) => (if secret { &mut bad_secrets } else { &mut bad_cms }).push((ns, name, if e.reason.is_empty() { e.code.to_string() } else { e.reason.clone() })),
        }
    }
    bad_secrets.sort();
    bad_cms.sort();
    notes.extend(unreadable_note("Secret", &bad_secrets));
    notes.extend(unreadable_note("ConfigMap", &bad_cms));

    let stores = build(&workloads, &data, &services);
    Ok(DataStoreMap { stores, workloads: workloads.len() as u32, notes, at: jiff::Timestamp::now().round(jiff::Unit::Second).map(|t| t.to_string()).unwrap_or_default() })
}

pub mod cmd {
    use crate::{
        contract::{DataStoreMap, DataStoresRequest},
        ipc::Result,
        state::AppState,
    };

    /// Every database and search cluster the apps of a namespace (or every namespace) use.
    #[tauri::command]
    pub async fn data_stores(state: tauri::State<'_, AppState>, req: DataStoresRequest) -> Result<DataStoreMap> {
        super::data_stores(&state, &req).await
    }
}

#[cfg(test)]
mod tests;
