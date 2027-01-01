//! Read-only log investigations. Scope every input before discovery, read a bounded
//! sample via the human's session, and redact before matching or counting anything.
#[path = "../../request_analysis.rs"]
mod analysis;

use std::time::Duration;

use rmcp::schemars;
use serde::Deserialize;
use serde_json::{Value, json};

use super::{Reply, access, from_backend, read::target, scrub, text};
use crate::{
    ipc::{ObjRef, PodRef},
    mcp::{McpError, describe::RefArg, policy::Need, valid_namespace},
    redact::{MAX_LINE, Redactor},
    state::AppState,
};

const MAX_PODS: usize = 8;
const MAX_CONTAINERS: usize = 2;
const MAX_BYTES: usize = 256 * 1024;
const MAX_EVENTS: usize = 40;
// Leave space for the second timeline, source metadata and the MCP envelope.
const TIMELINE_BYTES: usize = 88 * 1024;
const DIMENSIONS: &[&str] = &[
    "service",
    "servicename",
    "app",
    "application",
    "version",
    "serviceversion",
    "release",
    "region",
    "zone",
    "environment",
    "payment",
    "paymentmethod",
    "provider",
    "operation",
    "operationname",
    "spanname",
    "action",
    "errorcode",
    "errortype",
];

#[derive(Debug, Clone, Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContrastArgs {
    /// 1–8 named pods, workloads or services, each with an explicit namespace, in one connected context.
    pub refs: Vec<RefArg>,
    /// Exact request path beginning with /, excluding query string and fragment. Defaults to all paths.
    pub path: Option<String>,
    /// HTTP method such as POST. Defaults to all methods.
    pub method: Option<String>,
    /// Recent lines per regular container, 1–500. Defaults to 200.
    pub tail: Option<u32>,
}

#[derive(Debug, Clone, Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TraceArgs {
    /// 1–8 named pods, workloads or services, each with an explicit namespace, in one connected context.
    pub refs: Vec<RefArg>,
    /// Exact identifier value. Pass the value alone, without the field name.
    pub id: String,
    /// traceId (default), requestId, x-request-id, correlationId, orderId, spanId or transactionId. Case, dots, underscores and hyphens are ignored in field names.
    pub field: Option<String>,
    /// Optional second, distinct identifier in the same field. Returns the first observed event difference.
    pub compare: Option<String>,
    /// Recent lines per regular container, 1–500. Defaults to 200.
    pub tail: Option<u32>,
}

fn invalid(message: &str) -> McpError {
    McpError::new("Invalid", message)
}

fn valid_name(name: &str) -> bool {
    name.len() <= 253 && name.split('.').all(valid_namespace)
}

fn identifier_field(key: &str) -> bool {
    matches!(key, "traceid" | "requestid" | "xrequestid" | "correlationid" | "orderid" | "spanid" | "transactionid")
}

fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len()) && id.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.:/".contains(&c))
}

/// Pin omitted contexts before any await. Re-check the same contexts at the end
/// in case policy or connection state changed while waiting for Kubernetes.
pub(super) fn authorize(state: &AppState, refs: &mut [RefArg]) -> Result<String, McpError> {
    if !(1..=MAX_PODS).contains(&refs.len()) {
        return Err(invalid("pass 1–8 refs"));
    }
    let mut context = String::new();
    for a in refs {
        let cx = access(state, a.context.as_deref(), Need::Read)?;
        if !context.is_empty() && context != cx.context {
            return Err(invalid("all refs must be in the same context"));
        }
        if !a.namespace.as_deref().is_some_and(valid_namespace) || !valid_name(&a.name) || a.kind.is_empty() {
            return Err(invalid("each ref needs a kind, namespace and valid object name"));
        }
        cx.scope.check(&cx.context, a.namespace.as_deref(), true)?;
        context = cx.context;
        a.context = Some(context.clone());
    }
    Ok(context)
}

fn supported(obj: &ObjRef) -> bool {
    obj.ns().is_some()
        && matches!(
            (obj.gvr.group.as_str(), obj.gvr.resource.as_str()),
            ("", "pods" | "services" | "replicationcontrollers")
                | ("apps", "deployments" | "replicasets" | "statefulsets" | "daemonsets")
                | ("batch", "jobs" | "cronjobs")
        )
}

/// First take one pod per ref so a large deployment cannot monopolize the
/// timeline. Overlapping service, workload and pod selectors count once.
#[derive(Default)]
struct Selection {
    first: Vec<PodRef>,
    extra: Vec<PodRef>,
    limited: bool,
}

impl Selection {
    fn include(&mut self, obj: &ObjRef, pods: Vec<PodRef>) -> Result<(), McpError> {
        if pods.is_empty() {
            return Err(McpError::new("NotFound", "a requested object has no pods"));
        }
        let mut first = true;
        for pod in pods {
            if Some(pod.namespace.as_str()) != obj.ns()
                || !valid_name(&pod.name)
                || (obj.gvr.resource == "pods" && obj.name != pod.name)
                || pod.containers.is_empty()
                || !pod.containers.iter().all(|c| valid_namespace(c))
            {
                return Err(McpError::new("Invalid", "unexpected pod returned for the requested object"));
            }
            if self.first.iter().any(|p| p.namespace == pod.namespace && p.name == pod.name) {
                first = false;
                continue;
            }
            if first {
                self.extra.retain(|p| p.namespace != pod.namespace || p.name != pod.name);
                self.first.push(pod);
                first = false;
            } else if !self.extra.iter().any(|p| p.namespace == pod.namespace && p.name == pod.name) {
                if self.extra.len() + self.first.len() < MAX_PODS {
                    self.extra.push(pod);
                } else {
                    self.limited = true;
                }
            }
        }
        self.limited |= self.extra.len() + self.first.len() > MAX_PODS;
        self.extra.truncate(MAX_PODS - self.first.len());
        Ok(())
    }
}

#[derive(Default)]
struct Sample {
    context: String,
    tail: u32,
    rows: Vec<Value>,
    sources: Vec<Value>,
    limited: bool,
    skipped: usize,
}

impl Sample {
    fn add(&mut self, pod: &PodRef, container: &str, raw: &str, r: &mut Redactor) {
        let before = self.rows.len();
        self.limited |= raw.len() >= MAX_BYTES;
        // Keep the newest complete records even if a backend ignores tail_lines.
        let lines: Vec<_> = raw.lines().rev().take(self.tail as usize + 1).collect();
        self.limited |= lines.len() >= self.tail as usize;
        for line in lines.into_iter().take(self.tail as usize).rev() {
            let Some((ts, body)) = line.split_once(' ').filter(|(ts, _)| ts.parse::<jiff::Timestamp>().is_ok()) else {
                self.skipped += 1;
                continue;
            };
            // Do not match against a possibly partial token on oversized lines.
            if body.len() > MAX_LINE {
                self.skipped += 1;
                continue;
            }
            let safe = text(r, body);
            let parsed = crate::logparse::parse(&safe).unwrap_or_default();
            let fields: Vec<_> = parsed
                .fields
                .into_iter()
                .filter_map(|(k, v)| {
                    // Only disclose dimensions and identifiers needed for this analysis.
                    // Free-form fields and messages cannot become comparison categories.
                    let key = analysis::norm(&k);
                    if !analysis::is_request_key(&key) && !identifier_field(&key) && !DIMENSIONS.contains(&key.as_str()) {
                        return None;
                    }
                    let value = r.env_value(&k, &v);
                    Some((k, value))
                })
                .collect();
            let message = parsed.msg.map(|s| text(r, &s));
            self.rows.push(json!({"namespace":pod.namespace,"pod":pod.name,"container":container,"node":pod.node,
                "ts":ts,"text":safe,"fields":fields,"level":parsed.level,"msg":message}));
        }
        self.sources.push(json!({"namespace":pod.namespace,"pod":pod.name,"container":container,"lines":self.rows.len()-before}));
    }

    fn reply(&self, mut data: Value, r: &mut Redactor) -> Reply {
        data["context"] = json!(self.context);
        data["sources"] = json!(self.sources);
        data["tail"] = json!(self.tail);
        data["lines"] = json!(self.rows.len());
        data["skippedLines"] = json!(self.skipped);
        data["sampleLimited"] = json!(self.limited || self.skipped > 0);
        let mut events_limited = false;
        for (key, count) in [("events", "eventCount"), ("comparisonEvents", "comparisonEventCount")] {
            if let Some(events) = data.get_mut(key).and_then(Value::as_array_mut) {
                let total = events.len();
                let mut bytes = 0;
                let keep = events
                    .iter()
                    .take(MAX_EVENTS)
                    .take_while(|event| {
                        bytes += event.to_string().len() + 1;
                        bytes <= TIMELINE_BYTES
                    })
                    .count();
                events.truncate(keep);
                events_limited |= keep < total;
                data[count] = json!(total);
            }
        }
        if data.get("events").is_some() {
            data["eventsLimited"] = json!(events_limited);
        }
        scrub(r, &mut data);
        Reply::new(data, &["context", "sources", "differences", "events", "comparisonEvents", "path", "method", "field", "id", "compare"])
    }
}

async fn collect(state: &AppState, mut refs: Vec<RefArg>, tail: u32, r: &mut Redactor) -> Result<Sample, McpError> {
    let context = authorize(state, &mut refs)?;
    let mut selection = Selection::default();
    for a in &refs {
        let (_, obj, _) = target(state, a, r).await?;
        if !supported(&obj) {
            return Err(invalid("supply named pods, workloads or services only"));
        }
        let pods = crate::objects::pods_for(state, &obj).await.map_err(|e| from_backend(e, r))?;
        selection.include(&obj, pods)?;
    }
    let session = state.session(&context).await.map_err(|e| from_backend(e, r))?;
    let mut sample = Sample { context, tail, limited: selection.limited, ..Default::default() };
    for pod in selection.first.into_iter().chain(selection.extra) {
        let api: kube::Api<k8s_openapi::api::core::v1::Pod> = kube::Api::namespaced(session.client.clone(), &pod.namespace);
        sample.limited |= pod.containers.len() > MAX_CONTAINERS;
        for container in pod.containers.iter().take(MAX_CONTAINERS) {
            let cx = access(state, Some(&sample.context), Need::Read)?;
            cx.scope.check(&cx.context, Some(&pod.namespace), true)?;
            let params = kube::api::LogParams {
                container: Some(container.clone()),
                timestamps: true,
                tail_lines: Some(i64::from(tail)),
                limit_bytes: Some(MAX_BYTES as i64),
                ..Default::default()
            };
            let raw = api.logs(&pod.name, &params).await.map_err(|e| from_backend(e.into(), r))?;
            sample.add(&pod, container, &raw, r);
        }
    }
    authorize(state, &mut refs)?;
    Ok(sample)
}

async fn sample(state: &AppState, refs: Vec<RefArg>, tail: Option<u32>, r: &mut Redactor) -> Result<Sample, McpError> {
    let tail = tail.unwrap_or(200);
    if !(1..=500).contains(&tail) {
        return Err(invalid("tail must be 1–500"));
    }
    tokio::time::timeout(Duration::from_secs(30), collect(state, refs, tail, r))
        .await
        .map_err(|_| McpError::new("Timeout", "reading container logs took over 30 s").hint("try fewer targets or a smaller tail"))?
}

pub(super) async fn contrast(state: &AppState, p: ContrastArgs, r: &mut Redactor) -> Result<Reply, McpError> {
    if p.path
        .as_ref()
        .is_some_and(|s| !s.starts_with('/') || s.len() > 512 || s.contains(['?', '#']) || s.chars().any(|c| c.is_whitespace() || c.is_control()))
    {
        return Err(invalid("path must start with / and omit queries or fragments"));
    }
    if p.method.as_ref().is_some_and(|s| s.is_empty() || s.len() > 16 || !s.bytes().all(|c| c.is_ascii_alphabetic())) {
        return Err(invalid("method must be an HTTP method"));
    }
    let s = sample(state, p.refs, p.tail, r).await?;
    Ok(s.reply(analysis::contrast(&s.rows, &p.path.unwrap_or_default(), &p.method.unwrap_or_default().to_ascii_uppercase()), r))
}

pub(super) async fn trace(state: &AppState, p: TraceArgs, r: &mut Redactor) -> Result<Reply, McpError> {
    let field = p.field.as_deref().unwrap_or("traceId");
    if field.len() > 32 || !identifier_field(&analysis::norm(field)) {
        return Err(invalid("field must be a supported correlation identifier"));
    }
    if !valid_id(&p.id) || p.compare.as_deref().is_some_and(|other| !valid_id(other) || other == p.id) {
        return Err(invalid("supply distinct identifiers of 1–128 letters, digits or -_.:/"));
    }
    let s = sample(state, p.refs, p.tail, r).await?;
    Ok(s.reply(analysis::trace(&s.rows, field, &p.id, p.compare.as_deref()), r))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        ipc::{Gvr, McpPolicy, UiState},
        mcp::{
            self,
            tools::{call, envelope},
        },
    };

    fn pod(name: &str) -> PodRef {
        PodRef {
            uid: None,
            namespace: "shop".into(),
            name: name.into(),
            containers: vec!["api".into()],
            init_containers: vec![],
            ephemeral_containers: vec![],
            node: None,
            phase: "Running".into(),
        }
    }

    #[test]
    fn scope_rejects_unexpected_pods_and_samples_each_target_once() {
        let mut obj =
            ObjRef { context: "sample".into(), gvr: Gvr::new("apps", "v1", "deployments"), namespace: Some("shop".into()), name: "shop-api".into() };
        assert!(supported(&obj));
        let mut selected = Selection::default();
        let foreign = PodRef { namespace: "denied".into(), ..pod("foreign") };
        assert!(selected.include(&obj, vec![foreign]).is_err());
        assert!(selected.include(&obj, vec![pod("../escape")]).is_err());
        selected.include(&obj, (0..20).map(|i| pod(&format!("app-{i}"))).collect()).unwrap();
        obj.gvr = Gvr::new("", "v1", "pods");
        obj.name = "app-4".into();
        assert!(selected.include(&obj, vec![pod("different")]).is_err());
        selected.include(&obj, vec![pod("app-4")]).unwrap();
        obj.name = "ledger".into();
        selected.include(&obj, vec![pod("ledger")]).unwrap();
        assert!(selected.limited);
        let names: Vec<_> = selected.first.into_iter().chain(selected.extra).map(|p| p.name).collect();
        assert_eq!(names.len(), MAX_PODS);
        assert!(names.contains(&"ledger".to_owned()));
        assert_eq!(names.iter().filter(|n| *n == "app-4").count(), 1);
        obj.gvr = Gvr::new("", "v1", "nodes");
        assert!(!supported(&obj));
    }

    #[test]
    fn contrast_counts_redacted_json_and_logfmt_and_discards_private_fields() {
        let mut r = Redactor::new();
        let mut s = Sample { context: "sample".into(), tail: 5, ..Default::default() };
        s.add(&pod("app"),"api",concat!(
            "partial record with no timestamp\n",
            "2026-10-12T01:00:00Z {\"status\":500,\"path\":\"/pay?token=secret-1\",\"method\":\"POST\",\"version\":\"new\",\"password\":\"secret-2\",\"other\":\"secret-3\",\"transactionId\":\"secret-4\"}\n",
            "2026-10-12T01:00:01Z status=200 path=/pay method=POST version=old password=secret-5\n",
            "2026-10-12T01:00:02Z status=500 path=/elsewhere method=POST\n"
        ),&mut r);
        let result = envelope(s.reply(analysis::contrast(&s.rows, "/pay", "POST"), &mut r), &r).unwrap();
        assert_eq!(result["lines"], 3);
        assert_eq!(result["skippedLines"], 1);
        assert_eq!(result["failed"], 1);
        assert_eq!(result["successful"], 1);
        assert_eq!(result["differences"][0]["field"], ".version");
        assert_eq!(result["differences"][0]["gapPp"], 100.0);
        assert!(!result.to_string().contains("secret-"));
        assert!(r.count > 0);
        assert!(result["untrusted"].as_array().unwrap().contains(&json!("differences")));
    }

    #[test]
    fn trace_orders_across_pods_and_limits_returned_events() {
        let mut r = Redactor::new();
        let mut s = Sample { tail: 50, ..Default::default() };
        s.add(
            &pod("ledger"),
            "api",
            concat!(
                "2026-10-12T01:00:01Z trace_id=a operation=pay status=500 path=/pay?token=hidden-1\n",
                "2026-10-12T01:00:03Z trace_id=b operation=pay status=200 path=/pay msg=\"password=hidden-2\"\n"
            ),
            &mut r,
        );
        s.add(
            &pod("web"),
            "api",
            concat!("2026-10-12T01:00:00Z traceId=a operation=submit\n", "2026-10-12T01:00:02Z traceId=b operation=submit\n"),
            &mut r,
        );
        s.add(&pod("async"), "api", &"2026-10-12T01:00:04Z traceId=a operation=report\n".repeat(60), &mut r);
        let result = envelope(s.reply(analysis::trace(&s.rows, "traceId", "a", Some("b")), &mut r), &r).unwrap();
        assert_eq!(result["firstDifference"], 2);
        assert_eq!(result["events"][0]["service"], "web");
        assert_eq!(result["events"][1]["offsetMs"], 1000);
        assert_eq!(result["events"].as_array().unwrap().len(), MAX_EVENTS);
        assert_eq!(result["eventCount"], 52);
        assert_eq!(result["comparisonEventCount"], 2);
        assert_eq!(result["sampleLimited"], true);
        assert_eq!(result["eventsLimited"], true);
        assert!(!result.to_string().contains("hidden-"));
    }

    #[test]
    fn large_event_lists_preserve_counts_and_fit_the_result_envelope() {
        let mut r = Redactor::new();
        let s = Sample::default();
        let list = vec![json!({"operation":"a".repeat(4096)}); 40];
        let result = envelope(s.reply(json!({"events":list, "comparisonEvents":list}), &mut r), &r).unwrap();
        assert_eq!(result["eventCount"], 40);
        assert_eq!(result["comparisonEventCount"], 40);
        assert_eq!(result["eventsLimited"], true);
        assert!(result["events"].as_array().unwrap().len() < 40);
    }

    #[tokio::test]
    async fn authorization_pins_the_selected_context_and_checks_revocation() {
        let (state, base) = mcp::testing::state("tools-investigation-policy").await;
        let select = |name: &str| {
            crate::uistate::publish(
                &state,
                UiState { context: Some(name.into()), connected: vec!["default".into(), "staging".into()], ..Default::default() },
            )
        };
        for name in ["default", "staging"] {
            mcp::policy_set(&state, name, McpPolicy::Read, Some(vec!["shop".into()])).await.unwrap();
        }
        select("default");
        let mut args: TraceArgs = serde_json::from_value(json!({"refs":[{"kind":"deploy","namespace":"shop","name":"orders"}],"id":"abc"})).unwrap();
        assert_eq!(authorize(&state, &mut args.refs).unwrap(), "default");
        select("staging");
        assert_eq!(authorize(&state, &mut args.refs).unwrap(), "default");
        let mut mixed = vec![args.refs[0].clone(), RefArg { context: Some("staging".into()), ..args.refs[0].clone() }];
        assert_eq!(authorize(&state, &mut mixed).unwrap_err().code, "Invalid");
        mcp::policy_set(&state, "default", McpPolicy::Read, Some(vec!["ops".into()])).await.unwrap();
        assert_eq!(authorize(&state, &mut args.refs).unwrap_err().code, "PolicyDenied");
        let _ = std::fs::remove_dir_all(base);
    }

    #[tokio::test]
    async fn both_tools_check_all_namespaces_and_policy_before_any_discovery() {
        let (state, base) = mcp::testing::state("tools-investigation").await;
        crate::uistate::publish(&state, UiState { context: Some("default".into()), connected: vec!["default".into()], ..Default::default() });
        let ref_for = |ns: &str| json!({"kind":"deploy","namespace":ns,"name":"orders"});
        let allowed = ref_for("shop");
        let denied = ref_for("ops");
        let client = "claude-code";
        for tool in ["contrast_logs", "trace_request"] {
            let mut args = json!({"refs":[allowed]});
            if tool == "trace_request" {
                args["id"] = json!("829134");
            }
            assert_eq!(call(&state, client, tool, args).await.result.unwrap_err().code, "PolicyDenied");
        }
        mcp::policy_set(&state, "default", McpPolicy::Read, Some(vec!["shop".into()])).await.unwrap();
        for tool in ["contrast_logs", "trace_request"] {
            let mut args = json!({"refs":[allowed,denied]});
            if tool == "trace_request" {
                args["id"] = json!("829134");
            }
            assert_eq!(call(&state, client, tool, args).await.result.unwrap_err().code, "PolicyDenied");
        }
        for (tool, args) in [
            ("contrast_logs", json!({"refs":[]})),
            ("contrast_logs", json!({"refs":[allowed],"path":"/api?password=x"})),
            ("trace_request", json!({"refs":[allowed],"id":"x","field":"token"})),
            ("trace_request", json!({"refs":[allowed],"id":"x","tail":501})),
            ("trace_request", json!({"refs":[allowed],"id":"x","namespace":"other"})),
            ("trace_request", json!({"refs":[ref_for("../forbidden")],"id":"x"})),
        ] {
            assert_eq!(call(&state, client, tool, args).await.result.unwrap_err().code, "Invalid");
        }
        crate::uistate::publish(&state, UiState { context: Some("default".into()), ..Default::default() });
        assert_eq!(call(&state, client, "contrast_logs", json!({"refs":[allowed]})).await.result.unwrap_err().code, "NotConnected");
        let _ = std::fs::remove_dir_all(base);
    }
}
