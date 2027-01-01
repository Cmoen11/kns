//! Read-only impact and promotion checks. Keep every list in the checked namespace.
//! The desktop route map and owner tree follow references into other namespaces, so
//! these tools use local selectors and declarations only. No exec or Secret reads.
use std::collections::{BTreeMap, BTreeSet};

use rmcp::schemars;
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::{Reply, access, from_backend, read, ref_out, scrub};
use crate::{
    ipc::{Gvr, Json, ObjRef},
    mcp::{McpError, describe::RefArg, policy::Need, valid_namespace},
    redact::Redactor,
    relations,
    session::{api_path, with_query},
    state::AppState,
};

#[path = "../../impact_checks.rs"]
mod checks;
use checks::{list, s};

#[derive(Debug, Clone, Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WhatIfArgs {
    /// Namespaced Service, Pod, Deployment, StatefulSet, ReplicaSet, ReplicationController or DaemonSet.
    #[serde(rename = "ref")]
    pub obj: RefArg,
    /// Omit to preview deletion. Supply a nonnegative replica count to preview scaling a scalable controller.
    #[serde(default)]
    pub replicas: Option<u32>,
}

#[derive(Debug, Clone, Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PromoteArgs {
    /// Candidate Deployment including namespace, with the source context in ref.context.
    #[serde(rename = "ref")]
    pub obj: RefArg,
    /// Another connected context with read policy for the same namespace and Deployment.
    pub target_context: String,
}

// Resolve an omitted context only once. Check both sides before discovery and
// again before returning in case the user disconnected or narrowed the policy.
fn checked(state: &AppState, a: &mut RefArg) -> Result<(), McpError> {
    let cx = access(state, a.context.as_deref(), Need::Read)?;
    if !a.namespace.as_deref().is_some_and(valid_namespace) || a.name.len() > 253 || !a.name.split('.').all(valid_namespace) {
        return Err(McpError::new("Invalid", "provide a valid namespace and object name"));
    }
    cx.scope.check(&cx.context, a.namespace.as_deref(), true)?;
    a.context = Some(cx.context);
    Ok(())
}

async fn fetch(state: &AppState, obj: &ObjRef, r: &mut Redactor) -> Result<Json, McpError> {
    let cx = access(state, Some(&obj.context), Need::Read)?;
    cx.scope.check(&cx.context, obj.ns(), true)?;
    let live = crate::objects::get_json(state, obj).await.map_err(|e| from_backend(e, r))?;
    if live["metadata"]["namespace"].as_str() != obj.ns() || live["metadata"]["name"] != obj.name {
        return Err(McpError::new("Invalid", "the API did not return the requested object"));
    }
    Ok(live)
}

// Reject lookalike CRDs and read only these built-in resources, even without an allowlist.
fn support(gvr: &Gvr, replicas: Option<u32>) -> Result<bool, McpError> {
    let scalable = match (gvr.group.as_str(), gvr.resource.as_str()) {
        ("apps", "deployments" | "statefulsets" | "replicasets") | ("", "replicationcontrollers") => true,
        ("apps", "daemonsets") | ("", "pods" | "services") => false,
        _ => return Err(McpError::new("Invalid", "choose a Service, Pod, Deployment, ReplicaSet, ReplicationController, StatefulSet or DaemonSet")),
    };
    if replicas.is_some_and(|n| !scalable || n > i32::MAX as u32) {
        return Err(McpError::new("Invalid", "replicas requires a scalable workload and an integer from 0 to 2147483647"));
    }
    Ok(scalable)
}

fn gitops(obj: &Json) -> Option<&'static str> {
    if relations::flux_owner(obj).is_some() {
        Some("Flux")
    } else if obj["metadata"]["labels"]["argocd.argoproj.io/instance"].is_string()
        || obj["metadata"]["annotations"]["argocd.argoproj.io/tracking-id"].is_string()
    {
        Some("Argo CD")
    } else {
        None
    }
}

const LIMIT: usize = 40;
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Preview {
    services: BTreeSet<String>,
    routes: BTreeSet<Route>,
    possible_clients: BTreeSet<String>,
    autoscalers: BTreeSet<String>,
    unavailable: Vec<&'static str>,
    truncated: Vec<&'static str>,
    filtered: usize,
}

#[derive(Serialize, Eq, PartialEq, Ord, PartialOrd)]
struct Route {
    route: String,
    service: String,
}

impl Preview {
    fn route(&mut self, route: &str, service: &str) {
        if !self.services.contains(service) {
            return;
        }
        if self.routes.len() < LIMIT * 2 {
            self.routes.insert(Route { route: route.into(), service: service.into() });
        } else if !self.truncated.contains(&"routes") {
            self.truncated.push("routes");
        }
    }

    fn inspect(&mut self, resource: &'static str, page: &Json, obj: &ObjRef, live: &Json, dns: Option<&regex::Regex>) {
        let rows = list(&page["items"]);
        if rows.len() > LIMIT || !s(&page["metadata"]["continue"]).is_empty() {
            self.truncated.push(resource);
        }
        for item in rows.iter().take(LIMIT) {
            if item["metadata"]["namespace"].as_str() != obj.ns() {
                self.filtered += 1;
                continue;
            }
            let name = relations::name_of(item);
            let label = format!("{resource}/{name}");
            match resource {
                "services" => {
                    if relations::pod_labels(live).is_some_and(|l| relations::service_selects(item, l)) {
                        self.services.insert(name.to_owned());
                    }
                }
                "horizontalpodautoscalers" => {
                    let t = &item["spec"]["scaleTargetRef"];
                    if t["name"] == obj.name && t["kind"] == live["kind"] && s(&t["apiVersion"]).split_once('/').map_or("", |(group, _)| group) == obj.gvr.group
                    {
                        self.autoscalers.insert(name.to_owned());
                    }
                }
                "deployments" | "statefulsets" | "daemonsets" => {
                    if dns.is_some_and(|p| checks::mentions_service(item, p)) {
                        self.possible_clients.insert(label);
                    }
                }
                "ingresses" => {
                    for backend in relations::ingress_services(item) {
                        self.route(&label, &backend);
                    }
                }
                "httproutes" | "grpcroutes" => {
                    for backend in list(&item["spec"]["rules"]).iter().flat_map(|rule| list(&rule["backendRefs"])) {
                        if backend["namespace"].as_str().is_some_and(|n| Some(n) != obj.ns()) {
                            self.filtered += 1;
                            continue;
                        }
                        let service = s(&backend["name"]);
                        if backend["kind"].as_str().unwrap_or("Service") == "Service" && s(&backend["group"]).is_empty() {
                            self.route(&label, service);
                        }
                    }
                }
                _ => {}
            }
        }
    }
}

async fn inventory(state: &AppState, obj: &ObjRef, live: &Json, scalable: bool, r: &mut Redactor) -> Result<Preview, McpError> {
    let cx = access(state, Some(&obj.context), Need::Read)?;
    cx.scope.check(&cx.context, obj.ns(), true)?;
    let session = state.session(&obj.context).await.map_err(|e| from_backend(e, r))?;
    let disc = session.discovery(None).await.map_err(|e| from_backend(e, r))?;
    let mut preview = Preview::default();
    let mut lists = vec![];
    let ns = obj.ns().ok_or_else(|| McpError::new("Invalid", "namespace required"))?;
    let mut dns = None;
    if obj.gvr.resource == "services" {
        preview.services.insert(obj.name.clone());
        dns = checks::address_pattern(&obj.name, ns);
        if dns.is_some() {
            lists.extend([("apps", "deployments"), ("apps", "statefulsets"), ("apps", "daemonsets")]);
        } else {
            preview.unavailable.push("possibleClients");
        }
    } else {
        lists.push(("", "services"));
        if scalable {
            lists.push(("autoscaling", "horizontalpodautoscalers"));
        }
    }
    lists.extend([("networking.k8s.io", "ingresses"), ("gateway.networking.k8s.io", "httproutes"), ("gateway.networking.k8s.io", "grpcroutes")]);
    // Prefer the served API version. Never follow a Gateway parent or a foreign backendRef.
    for (group, resource) in lists {
        let Some(api) = disc.preferred.iter().find(|a| a.namespaced && a.gvr.group == group && a.gvr.resource == resource) else {
            preview.unavailable.push(resource);
            continue;
        };
        let path = with_query(&api_path(&api.gvr, Some(ns), None), &[("limit", &LIMIT.to_string())]);
        match session.get(&path).await {
            Ok(mut page) if page["items"].is_array() => {
                // A service name must never act as a probe into sensitive env values.
                if group == "apps" {
                    for item in page["items"].as_array_mut().into_iter().flatten().take(LIMIT) {
                        if item["metadata"]["namespace"] == ns {
                            r.object(&api.gvr, item);
                        }
                    }
                }
                preview.inspect(resource, &page, obj, live, dns.as_ref());
            }
            _ => preview.unavailable.push(resource),
        }
    }
    Ok(preview)
}

fn impact_reply(obj: &ObjRef, live: &Json, replicas: Option<u32>, preview: Preview, r: &mut Redactor) -> Reply {
    let controller = list(&live["metadata"]["ownerReferences"]).iter().any(|o| o["controller"] == true);
    let finalizers = list(&live["metadata"]["finalizers"]).len();
    let managed = gitops(live);
    let mut effects = vec![];
    match replicas {
        None if obj.gvr.resource == "services" => {
            effects.push("The Service name stops resolving. Routes referencing it lose that backend. Selected pods remain.")
        }
        None => effects.push("Selected Services may lose endpoints. Other owners or workloads may keep serving."),
        Some(0) => effects.push("This controller would provide no replicas. Check other backends before scaling to zero."),
        Some(n) if live["spec"]["replicas"] == n => effects.push("The desired replica count is unchanged."),
        Some(n) if live["spec"]["replicas"].as_u64().is_some_and(|current| current > u64::from(n)) => {
            effects.push("Fewer desired replicas may reduce capacity.")
        }
        Some(_) => effects.push("Additional replicas may require quota and schedulable resources."),
    }
    if controller || managed.is_some() || !preview.autoscalers.is_empty() {
        effects.push("A controller or GitOps reconciler may restore the declared state.");
    }
    if replicas.is_none() && finalizers > 0 {
        effects.push("Finalizers can delay deletion.");
    }
    let mut result = json!({
        "ref": ref_out(obj), "action": if replicas.is_some() { "scale" } else { "delete" },
        "desiredReplicas": live["spec"]["replicas"].as_u64(), "requestedReplicas": replicas,
        "readyReplicas": live["status"]["readyReplicas"].as_u64(), "gitOps": managed, "controlled": controller,
        "finalizers": finalizers, "effects": effects, "matches": preview,
        "limits": "Same-namespace declarations only. Up to 40 objects per list. DNS matches are hints. No traffic, quota or admission checks."
    });
    scrub(r, &mut result);
    Reply::new(result, &["ref", "matches"])
}

pub(crate) async fn whatif(state: &AppState, mut p: WhatIfArgs, r: &mut Redactor) -> Result<Reply, McpError> {
    checked(state, &mut p.obj)?;
    let (_, obj, _) = read::target(state, &p.obj, r).await?;
    if obj.ns().is_none() {
        return Err(McpError::new("Invalid", "choose a namespaced resource"));
    }
    let scalable = support(&obj.gvr, p.replicas)?;
    let live = fetch(state, &obj, r).await?;
    let preview = inventory(state, &obj, &live, scalable, r).await?;
    checked(state, &mut p.obj)?;
    Ok(impact_reply(&obj, &live, p.replicas, preview, r))
}

// Emit only container names and image references, never a pod spec or environment values.
fn images(deploy: &Json) -> BTreeMap<String, String> {
    let spec = &deploy["spec"]["template"]["spec"];
    list(&spec["containers"]).iter().chain(list(&spec["initContainers"])).map(|c| (s(&c["name"]).into(), s(&c["image"]).into())).collect()
}

fn side(obj: &ObjRef, deploy: &Json) -> Json {
    let images = images(deploy);
    let shown: Vec<Json> = images.iter().take(LIMIT).map(|(name, image)| json!({"container":name, "image":image})).collect();
    json!({"ref":ref_out(obj), "rollout":checks::rollout(deploy), "gitOps":gitops(deploy), "images":shown, "imagesTruncated":images.len() > LIMIT})
}

fn promotion_reply(src: &ObjRef, candidate: &Json, dst: &ObjRef, target: Option<&Json>, r: &mut Redactor) -> Reply {
    let mut result = json!({
        "candidate":side(src, candidate), "target":{"ref":ref_out(dst), "missing":true},
        "limits":"Live Deployment declarations only. No configuration values, Secret or ConfigMap lookups, GitOps revisions or migration checks."
    });
    if let Some(live) = target {
        let mut left = checks::References::new();
        let mut right = checks::References::new();
        let candidate_env = checks::configuration(candidate, false, &mut left);
        let target_env = checks::configuration(live, false, &mut right);
        let difference = |a: &BTreeSet<String>, b: &BTreeSet<String>| {
            let mut names = a.difference(b);
            let shown: Vec<_> = names.by_ref().take(LIMIT).collect();
            json!({"names":shown, "truncated":names.next().is_some()})
        };
        result["target"] = side(dst, live);
        result["comparison"] = json!({
            "imagesDiffer":images(candidate) != images(live),
            "candidateOnlyEnv":difference(&candidate_env, &target_env),
            "targetOnlyEnv":difference(&target_env, &candidate_env),
            "configurationReferencesDiffer":left != right,
            "candidateReferenceCount":left.len(), "targetReferenceCount":right.len()
        });
    }
    scrub(r, &mut result);
    Reply::new(result, &["candidate", "target", "comparison"])
}

pub(crate) async fn promote(state: &AppState, mut p: PromoteArgs, r: &mut Redactor) -> Result<Reply, McpError> {
    checked(state, &mut p.obj)?;
    if p.target_context.trim().is_empty() || p.obj.context.as_ref() == Some(&p.target_context) {
        return Err(McpError::new("Invalid", "choose another context for targetContext"));
    }
    // Gate both sides before any discovery or object fetch, even if the candidate is absent.
    let mut other = RefArg { context: Some(p.target_context), kind: "deployments.apps".into(), ..p.obj.clone() };
    checked(state, &mut other)?;
    let (_, src, _) = read::target(state, &p.obj, r).await?;
    let (_, dst, _) = read::target(state, &other, r).await?;
    if [&src, &dst].iter().any(|o| o.ns().is_none() || o.gvr.group != "apps" || o.gvr.resource != "deployments") {
        return Err(McpError::new("Invalid", "check_promotion takes an apps Deployment"));
    }
    let candidate = fetch(state, &src, r).await?;
    let target = match fetch(state, &dst, r).await {
        Ok(t) => Some(t),
        Err(e) if e.code == "NotFound" => None,
        Err(e) => return Err(e),
    };
    checked(state, &mut p.obj)?;
    checked(state, &mut other)?;
    Ok(promotion_reply(&src, &candidate, &dst, target.as_ref(), r))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        ipc::{McpPolicy, UiState},
        mcp::{
            self,
            tools::{call, parse},
        },
    };

    fn deployment(context: &str) -> ObjRef {
        ObjRef { context: context.into(), namespace: Some("shop".into()), gvr: Gvr::new("apps", "v1", "deployments"), name: "web".into() }
    }

    #[test]
    fn restricted_kinds_and_arguments() {
        let a = json!({"kind":"deploy", "namespace":"shop", "name":"web"});
        assert!(parse::<WhatIfArgs>(&json!({"ref":a, "replicas":0})).is_ok());
        assert!(parse::<WhatIfArgs>(&json!({"ref":a, "replicas":-1})).is_err());
        assert!(parse::<WhatIfArgs>(&json!({"ref":a, "sample":true})).is_err());
        assert!(parse::<PromoteArgs>(&json!({"ref":a, "targetContext":"prod", "file":"x"})).is_err());
        assert!(support(&Gvr::new("", "v1", "services"), Some(0)).is_err());
        assert!(support(&Gvr::new("", "v1", "secrets"), None).is_err());
        assert!(support(&Gvr::new("other", "v1", "deployments"), None).is_err());
        assert!(support(&deployment("test").gvr, Some(u32::MAX)).is_err());
        assert!(support(&deployment("test").gvr, Some(0)).unwrap());
    }

    #[tokio::test]
    async fn both_context_policies_and_scopes_are_checked_before_discovery() {
        let (state, dir) = mcp::testing::state("impact").await;
        let args = json!({"ref":{"kind":"deploy","name":"web","namespace":"shop"},"targetContext":"prod"});
        let connect = |connected| crate::uistate::publish(&state, UiState { context: Some("test".into()), connected, ..Default::default() });
        connect(vec!["test".into()]);
        let check = || call(&state, "agent", "check_promotion", args.clone());
        assert_eq!(check().await.result.unwrap_err().code, "PolicyDenied");
        mcp::policy_set(&state, "test", McpPolicy::Read, Some(vec!["shop".into()])).await.unwrap();
        let denied = check().await.result.unwrap_err();
        assert_eq!(denied.code, "PolicyDenied");
        assert!(denied.message.contains("prod"));
        mcp::policy_set(&state, "prod", McpPolicy::Read, Some(vec!["another".into()])).await.unwrap();
        assert_eq!(check().await.result.unwrap_err().code, "NotConnected");
        connect(vec!["test".into(), "prod".into()]);
        assert_eq!(check().await.result.unwrap_err().code, "PolicyDenied");
        let invalid = json!({"ref":args["ref"],"targetContext":"test"});
        assert_eq!(call(&state, "agent", "check_promotion", invalid).await.result.unwrap_err().code, "Invalid");
        let other = json!({"ref":{"kind":"svc","name":"web","namespace":"another"}});
        assert_eq!(call(&state, "agent", "preview_impact", other).await.result.unwrap_err().code, "PolicyDenied");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn local_service_selectors_routes_and_autoscalers() {
        let obj = deployment("test");
        let live = json!({
            "kind":"Deployment",
            "metadata":{"labels":{"kustomize.toolkit.fluxcd.io/name":"secret-location","kustomize.toolkit.fluxcd.io/namespace":"hidden-ns"}},
            "spec":{"replicas":2,"template":{"metadata":{"labels":{"app":"web"}}}}
        });
        let mut matches = Preview::default();
        matches.inspect(
            "services",
            &json!({"metadata":{"continue":"more"},"items":[
                {"metadata":{"name":"web","namespace":"shop"},"spec":{"selector":{"app":"web"}}},
                {"metadata":{"name":"other","namespace":"shop"},"spec":{"selector":{"app":"api"}}},
                {"metadata":{"name":"hidden","namespace":"hidden-ns"},"spec":{"selector":{"app":"web"}}}
            ]}),
            &obj,
            &live,
            None,
        );
        matches.inspect(
            "httproutes",
            &json!({"items":[{"metadata":{"name":"api","namespace":"shop"},"spec":{"rules":[{"backendRefs":[
                {"name":"web"},{"name":"web","namespace":"hidden-ns"},{"name":"other"},{"name":"web","kind":"Bucket"}
            ]}]}}]}),
            &obj,
            &live,
            None,
        );
        matches.inspect(
            "ingresses",
            &json!({"items":[
                {"metadata":{"name":"public","namespace":"shop"},"spec":{"defaultBackend":{"service":{"name":"web"}}}}
            ]}),
            &obj,
            &live,
            None,
        );
        matches.inspect(
            "horizontalpodautoscalers",
            &json!({"items":[
                {"metadata":{"name":"auto","namespace":"shop"},"spec":{"scaleTargetRef":{"apiVersion":"apps/v1","kind":"Deployment","name":"web"}}}
            ]}),
            &obj,
            &live,
            None,
        );
        let v = impact_reply(&obj, &live, Some(0), matches, &mut Redactor::new()).data;
        assert_eq!(v["action"], "scale");
        assert_eq!(v["requestedReplicas"], 0);
        assert_eq!(v["matches"]["services"], json!(["web"]));
        assert_eq!(v["matches"]["autoscalers"], json!(["auto"]));
        assert_eq!(v["matches"]["truncated"], json!(["services"]));
        assert_eq!(v["matches"]["filtered"], 2);
        assert_eq!(list(&v["matches"]["routes"]).len(), 2);
        assert_eq!(v["gitOps"], "Flux");
        assert!(!v.to_string().contains("hidden") && !v.to_string().contains("secret-location"));
    }

    #[test]
    fn service_hints_never_include_env_or_arguments() {
        let obj = ObjRef { gvr: Gvr::new("", "v1", "services"), ..deployment("test") };
        let dns = checks::address_pattern("web", "shop").unwrap();
        let row = |name, url| {
            json!({"metadata":{"namespace":"shop","name":name},"spec":{"template":{"spec":{"initContainers":[
                {"args":[url, "--private=unrelated"], "env":[{"name":"TOKEN","value":"private-token"}]}
            ]}}}})
        };
        let mut matches = Preview::default();
        matches.inspect(
            "deployments",
            &json!({"items":[row("client","http://web.shop.svc:443"),row("other","http://web.other.svc")]}),
            &obj,
            &Json::Null,
            Some(&dns),
        );
        let v = impact_reply(&obj, &Json::Null, None, matches, &mut Redactor::new()).data;
        assert_eq!(v["action"], "delete");
        assert_eq!(v["matches"]["possibleClients"], json!(["deployments/client"]));
        assert!(!v.to_string().contains("private") && !v.to_string().contains("http://"));
    }

    #[test]
    fn promotion_reports_only_rollout_images_and_declared_differences() {
        let (src, dst) = (deployment("test"), deployment("prod"));
        let candidate = json!({
            "metadata":{"generation":1},
            "spec":{"replicas":1,"template":{"spec":{"containers":[{"name":"web","image":"image:v2","env":[
                {"name":"RETRY","value":"private-value"},
                {"name":"AUTH","valueFrom":{"secretKeyRef":{"name":"private-secret","key":"private-key"}}}
            ]}]}}},
            "status":{"observedGeneration":1,"replicas":1,"readyReplicas":1,"availableReplicas":1,"updatedReplicas":1}
        });
        let target = json!({"spec":{"template":{"spec":{"containers":[{"name":"web","image":"Bearer abc.def-123\u{202e}","env":[{"name":"RETRY","value":"private-b"}]}]}}}});
        let mut r = Redactor::new();
        let v = promotion_reply(&src, &candidate, &dst, Some(&target), &mut r).data;
        assert_eq!(v["candidate"]["rollout"]["level"], "ok");
        assert_eq!(v["target"]["rollout"]["level"], "unknown");
        assert_eq!(v["comparison"]["imagesDiffer"], true);
        assert_eq!(v["comparison"]["configurationReferencesDiffer"], true);
        assert_eq!(v["comparison"]["candidateOnlyEnv"]["names"], json!(["web/AUTH"]));
        assert!(!v.to_string().contains("private"));
        assert!(!v.to_string().contains("abc.def-123") && !v.to_string().contains('\u{202e}'));
        assert!(r.count > 0);
        let missing = promotion_reply(&src, &candidate, &dst, None, &mut r).data;
        assert_eq!(missing["target"]["missing"], true);
        assert!(missing["comparison"].is_null());
    }
}
