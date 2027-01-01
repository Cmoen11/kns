//! Execution for one-shot, approved agent checks. The ticket fixes every input. Neither
//! a raw HTTP body nor a log stream can be requested through the result channel.
use std::{collections::VecDeque, time::Duration};

use serde_json::json;
use tokio::{sync::mpsc, time};

use super::{GateTicket, denied, now_ms, with_store};
use crate::{
    ipc::{BackendError, FnSink, Json, LogEvent, LogLine, LogQuery, LogTarget, ObjRef, Proposal, ProposalPayload, ProposalState, Result},
    mcp::{self, policy::Need},
    redact::{Redactor, clean_untrusted, is_secret_key},
    state::AppState,
};

const MAX_STREAMS: usize = 6;
const WINDOW: usize = 6;
const MAX_OBSERVED: usize = 10_000;

pub(super) fn credential(state: &AppState, client: &str) -> Option<String> {
    mcp::config(state)?.clients.into_iter().find(|c| c.name == client).map(|c| c.token_sha256)
}

fn allowed(state: &AppState, id: &str, client: &str, context: &str, payload: &ProposalPayload, need: Need) -> bool {
    let ns = match payload {
        ProposalPayload::Duel { target, .. } => Some(target.namespace()),
        ProposalPayload::Breakpoint { obj_ref, .. } => obj_ref.ns(),
        _ => return true,
    };
    let Some(owner) = credential(state, client) else { return false };
    let Ok(cx) = mcp::tools::access(state, Some(context), need) else { return false };
    ns.is_some_and(|s| !s.is_empty()) && cx.scope.allows(ns) && with_store(state, |s| {
        s.entry(id, now_ms()).is_ok_and(|e| {
            e.check_owner.as_ref() == Some(&owner) && e.proposal.client == client &&
                (need == Need::Read || e.proposal.state == ProposalState::Executing)
        })
    })
}

/// A client cannot recover results under a replacement credential or a narrowed scope.
pub(crate) fn visible(state: &AppState, p: &Proposal) -> bool {
    allowed(state, &p.id, &p.client, &p.context, &p.payload, Need::Read)
}

fn require(state: &AppState, t: &GateTicket) -> Result<()> {
    if !allowed(state, &t.proposal_id, &t.client, &t.context, &t.payload, Need::Propose) {
        return Err(denied("The requesting client or target is no longer allowed."));
    }
    Ok(())
}

pub(crate) fn validate_ref(obj: &ObjRef) -> Result<()> {
    if obj.ns().is_none_or(str::is_empty) || !matches!((obj.gvr.group.as_str(), obj.gvr.resource.as_str()),
        ("", "pods" | "services") | ("apps", "deployments" | "replicasets" | "daemonsets" | "statefulsets") | ("batch", "jobs" | "cronjobs")) {
        return Err(BackendError::invalid("Choose a namespaced Pod, Service or workload."));
    }
    Ok(())
}

pub(crate) fn validate_filter(field: &str, value: &str, seconds: u32) -> Result<()> {
    if !(1..=120).contains(&seconds) {
        return Err(BackendError::invalid("timeoutSeconds must be between 1 and 120."));
    }
    if field.is_empty() || field.len() > 64 || !field.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        || field.split(['.', '_', '-']).any(|part| is_secret_key(part) || matches!(part.to_ascii_lowercase().as_str(), "key" | "authorization" | "auth" | "cookie" | "signature"))
        || is_secret_key(field)
    {
        return Err(BackendError::invalid("Choose a non-sensitive log field such as status or level."));
    }
    if value.is_empty() || value.len() > 128 || value.trim() != value || value.chars().any(char::is_control)
        || clean_untrusted(value, 128) != value || Redactor::new().env_value(field, value) != value
    {
        return Err(BackendError::invalid("Use a non-sensitive single-line literal of 1–128 bytes."));
    }
    Ok(())
}

pub(super) async fn execute(state: &AppState, t: &GateTicket) -> Result<Json> {
    require(state, t)?;
    let data = match &t.payload {
        ProposalPayload::Duel { .. } => crate::duel::agent_summary(state, &t.payload).await?,
        ProposalPayload::Breakpoint { obj_ref, field, value, timeout_seconds } => {
            validate_ref(obj_ref)?;
            validate_filter(field, value, *timeout_seconds)?;
            watch(state, t, obj_ref, field, value, *timeout_seconds).await?
        }
        _ => return Err(BackendError::invalid("Unexpected agent check.")),
    };
    require(state, t)?;
    Ok(data)
}

struct Stream<'a>(&'a AppState, String);
impl Drop for Stream<'_> {
    fn drop(&mut self) { self.0.stop_stream(&self.1); }
}

// Only the parsed field participates in matching. No grep over raw log bytes or unmasked
// values, including for a key like 'token' hidden among other structured fields.
fn matches_field(line: &LogLine, field: &str, value: &str, r: &mut Redactor) -> bool {
    if field == "level" {
        return json!(line.level).as_str() == Some(value);
    }
    let candidate = if matches!(field, "msg" | "message") {
        line.msg.as_deref()
    } else {
        line.fields.iter().flatten().find(|(k, _)| k == field).map(|(_, v)| v.as_str())
    };
    candidate.is_some_and(|v| r.env_value(field, v) == value)
}

fn record(line: &LogLine, r: &mut Redactor) -> Json {
    let mut row = json!({
        "ts":clean_untrusted(&line.ts, 64), "pod":clean_untrusted(&line.pod, 253),
        "container":clean_untrusted(&line.container, 63), "level":line.level,
    });
    if let Some(msg) = &line.msg {
        let text: String = clean_untrusted(&r.text(msg), 256).chars().take(256).collect();
        row["message"] = json!(text);
    }
    for (k, v) in line.fields.iter().flatten() {
        if matches!(k.as_str(), "status" | "statusCode" | "http.status_code" | "durationMs" | "ms")
            && let Ok(number) = v.parse::<u32>()
        {
            row[k] = json!(number);
        }
    }
    row
}

#[derive(Default)]
struct Window {
    before: VecDeque<Json>,
    observed: usize,
    redactor: Redactor,
}

impl Window {
    fn observe(&mut self, line: &LogLine, field: &str, value: &str) -> Option<Json> {
        self.observed += 1;
        let record = record(line, &mut self.redactor);
        if matches_field(line, field, value, &mut self.redactor) {
            return Some(record);
        }
        if self.before.len() >= WINDOW { self.before.pop_front(); }
        self.before.push_back(record);
        None
    }
}

async fn watch(state: &AppState, t: &GateTicket, obj: &ObjRef, field: &str, value: &str, seconds: u32) -> Result<Json> {
    let end = time::Instant::now() + Duration::from_secs(seconds.into());
    let pods = time::timeout(Duration::from_secs(seconds.min(8).into()), crate::objects::pods_for(state, obj)).await
        .map_err(|_| BackendError::new(408, "Timeout", "Resolving log targets timed out."))?
        .map_err(|_| BackendError::new(0, "LogsUnavailable", "Could not resolve the approved log target."))?;
    let mut targets = vec![];
    'pods: for pod in pods {
        if Some(pod.namespace.as_str()) != obj.ns() || pod.phase != "Running" { continue; }
        for container in pod.containers {
            targets.push(LogTarget { namespace: pod.namespace.clone(), pod: pod.name.clone(), container });
            if targets.len() > MAX_STREAMS { break 'pods; }
        }
    }
    if targets.is_empty() {
        return Err(BackendError::invalid("No running containers on this target."));
    }
    let mut truncated = targets.len() > MAX_STREAMS;
    targets.truncate(MAX_STREAMS);
    let streams = targets.len();
    let query = LogQuery { context: t.context.clone(), targets, follow: true, tail_lines: Some(0),
        previous: None, since_seconds: None, since_time: None, parse: Some(true) };
    let (tx, mut rx) = mpsc::channel(8);
    require(state, t)?;
    let start = crate::logs::stream_logs(state, query, FnSink(move |event| tx.try_send(event).is_ok()));
    let id = time::timeout_at(end, start).await
        .map_err(|_| BackendError::new(408, "Timeout", "Starting the approved log watch timed out."))?
        .map_err(|_| BackendError::new(0, "LogsUnavailable", "Could not start the approved log watch."))?;
    let _stream = Stream(state, id);
    let mut window = Window::default();
    let mut check = time::interval(Duration::from_millis(500));
    let mut failed = 0;
    let mut timed_out = false;
    let hit = 'watch: loop {
        tokio::select! {
            biased;
            _ = time::sleep_until(end) => { timed_out = true; break None; }
            _ = check.tick() => require(state, t)?,
            event = rx.recv() => match event {
                Some(LogEvent::Lines { lines }) => {
                    for line in lines {
                        if let Some(hit) = window.observe(&line, field, value) { break 'watch Some(hit); }
                        if window.observed >= MAX_OBSERVED {
                            truncated = true;
                            break 'watch None;
                        }
                    }
                }
                Some(LogEvent::Error { .. }) => { failed += 1; truncated = true; }
                Some(LogEvent::End { .. }) => truncated = true,
                None if failed == streams => return Err(BackendError::new(0, "LogsUnavailable", "The approved log streams failed.")),
                None => { truncated = true; break None; }
            }
        }
    };
    if hit.is_none() { window.before.clear(); }
    Ok(json!({
        "matched": hit.is_some(), "timedOut": timed_out, "observed":window.observed, "streams":streams,
        "truncated":truncated, "hit":hit, "before":window.before, "redactions":window.redactor.count
    }))
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, atomic::{AtomicUsize, Ordering}};

    use super::*;
    use crate::{
        forward,
        ipc::{ApprovalChoices, ForwardQuery, McpPolicy, UiState},
        mcp::tools::call,
        proposals::{approve, claim},
    };

    #[test]
    fn filter_is_an_exact_non_secret_literal() {
        for (field, value, seconds) in [
            ("token", "a", 60), ("http.authorization", "b", 60), ("password", "c", 60),
            ("level", "Bearer abcd12345678", 60), ("level", "err\n", 60), ("level", "warn", 121), ("level", "error", 0),
        ] {
            assert!(validate_filter(field, value, seconds).is_err(), "{field}/{value}");
        }
        assert!(validate_filter("status", "500", 60).is_ok());
        assert!(validate_filter("http.response.status_code", "401", 1).is_ok());
    }

    // Only an in-memory Kubernetes service. Before approval the discovery and permission
    // probes may run, but a log request itself must never be sent.
    async fn setup(tag: &str) -> (AppState, Arc<AtomicUsize>, std::path::PathBuf) {
        let (state, base) = mcp::testing::state(tag).await;
        mcp::add_token(&state, "agent").await.unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let calls = hits.clone();
        let service = tower::service_fn(move |request: http::Request<kube::client::Body>| {
            let calls = calls.clone();
            async move {
                let response = match (request.method().as_str(), request.uri().path()) {
                    ("GET", "/api") => json!({"kind":"APIGroupDiscoveryList","items":[{
                        "metadata":{"name":""},"versions":[{"version":"v1","resources":[{
                            "resource":"pods","responseKind":{"kind":"Pod"},"scope":"Namespaced",
                            "singularResource":"pod","shortNames":["po"],"verbs":["list","get"]
                        }]}]
                    }]}).to_string(),
                    ("GET", "/apis") => json!({"kind":"APIGroupDiscoveryList","items":[]}).to_string(),
                    ("POST", "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews") => json!({"status":{"allowed":true}}).to_string(),
                    ("GET", "/api/v1/namespaces/shop/pods/orders") => json!({
                        "kind":"Pod", "apiVersion":"v1","metadata":{"name":"orders","namespace":"shop","uid":"one"},
                        "spec":{"containers":[{"name":"app","image":"orders"}]},"status":{"phase":"Running"}
                    }).to_string(),
                    ("GET", "/api/v1/namespaces/shop/pods/orders/log") => {
                        assert!(request.uri().query().unwrap().contains("tailLines=0"));
                        calls.fetch_add(1, Ordering::SeqCst);
                        let mut lines = String::new();
                        for i in 0..8 {
                            lines.push_str(&format!("2026-01-01T10:00:0{i}Z level=info status=200 msg=\"before-{i}\"\n"));
                        }
                        lines.push_str("2026-01-01T10:00:09Z {\"level\":\"error\",\"status\":500,\"message\":\"Bearer private-test-value\",\"password\":\"private-test-value\"}\n");
                        lines
                    }
                    other => panic!("unexpected request {other:?}"),
                };
                Ok::<_, std::convert::Infallible>(http::Response::new(axum::body::Body::from(response)))
            }
        });
        state.install_test_client("test", kube::Client::new(service, "shop"));
        mcp::policy_set(&state, "test", McpPolicy::Propose, Some(vec!["shop".into()])).await.unwrap();
        crate::uistate::publish(&state, UiState { context: Some("test".into()), connected: vec!["test".into()], ..Default::default() });
        (state, hits, base)
    }

    #[tokio::test]
    async fn approval_is_required_for_logs_and_only_the_same_scoped_client_can_read_the_masked_hit() {
        let (s, hits, base) = setup("checks-watch").await;
        let args = |ns: &str| json!({"ref":{"kind":"pod","namespace":ns,"name":"orders"},"field":"status","value":"500","timeoutSeconds":2});
        let err = call(&s, "agent", "propose_breakpoint", args("other")).await.result.unwrap_err();
        assert_eq!(err.code, "PolicyDenied");
        let mut invalid = args("shop");
        invalid["command"] = json!("anything");
        assert_eq!(call(&s, "agent", "propose_breakpoint", invalid).await.result.unwrap_err().code, "Invalid");
        let p = call(&s, "agent", "propose_breakpoint", args("shop")).await.result.unwrap();
        let id = p["proposal"]["id"].as_str().unwrap();
        assert_eq!(p["proposal"]["state"], "pending");
        assert!(approve(&s, id, ApprovalChoices::default()).await.is_err());
        claim(&s, id).unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), 0);
        let done = approve(&s, id, ApprovalChoices::default()).await.unwrap();
        assert_eq!(done.state, ProposalState::Approved, "{done:?}");
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        assert_eq!(s.stream_count(), 0);
        let req = json!({"id":id});
        let reply = call(&s, "agent", "wait_proposal", req.clone()).await.result.unwrap();
        assert!(!reply.to_string().contains("private-test-value"));
        assert!(reply["untrusted"].as_array().unwrap().contains(&json!("proposal.result.data.breakpoint")));
        let data = &reply["proposal"]["result"]["data"]["breakpoint"];
        assert_eq!(data["matched"], true, "{data}");
        assert_eq!(data["hit"]["status"], 500);
        assert_eq!(data["before"].as_array().unwrap().len(), WINDOW);
        assert_eq!(data["observed"], 9);
        assert_eq!(call(&s, "other", "get_proposal", req.clone()).await.result.unwrap_err().code, "NotFound");
        mcp::policy_set(&s, "test", McpPolicy::Propose, Some(vec!["other".into()])).await.unwrap();
        assert_eq!(call(&s, "agent", "get_proposal", req.clone()).await.result.unwrap_err().code, "NotFound");
        mcp::policy_set(&s, "test", McpPolicy::Propose, Some(vec!["shop".into()])).await.unwrap();
        assert!(call(&s, "agent", "get_proposal", req.clone()).await.result.is_ok());
        mcp::add_token(&s, "agent").await.unwrap();
        assert_eq!(call(&s, "agent", "get_proposal", req).await.result.unwrap_err().code, "NotFound");
        let _ = std::fs::remove_dir_all(base);
    }

    #[tokio::test]
    async fn duel_requires_typing_and_rechecks_the_live_forward_at_approval() {
        let (s, _, base) = setup("checks-duel").await;
        let q: ForwardQuery = serde_json::from_value(json!({
            "context":"test","target":{"kind":"pod","namespace":"shop","name":"orders"},"remotePort":80
        })).unwrap();
        let f = forward::start_forward(&s, q).await.unwrap();
        let port = if f.local_port != 8080 { 8080 } else { 8081 };
        let args = |path: &str| json!({"forwardId":f.id,"path":path,"localPort":port});
        for path in ["https://host", "//host", "/?token=x", "/%2F", "/../x"] {
            assert_eq!(call(&s, "agent", "propose_duel", args(path)).await.result.unwrap_err().code, "Invalid");
        }
        let p = call(&s, "agent", "propose_duel", args("/orders")).await.result.unwrap();
        let id = p["proposal"]["id"].as_str().unwrap();
        claim(&s, id).unwrap();
        assert_eq!(approve(&s, id, ApprovalChoices::default()).await.unwrap_err().reason, "NeedsApproval");
        forward::stop_forward(&s, &f.id).await.unwrap();
        let done = approve(&s, id, ApprovalChoices { typed:Some("test".into()), ..Default::default() }).await.unwrap();
        assert_eq!(done.state, ProposalState::Failed);
        assert!(done.result.unwrap().error.unwrap().message.contains("changed or stopped"));
        let _ = std::fs::remove_dir_all(base);
    }
}
