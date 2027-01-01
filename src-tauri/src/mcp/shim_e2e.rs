//! The stdio shim against the real server (H3 acceptance): the listener of `server::start` on a
//! free loopback port, the auth gate and rmcp behind it, the shim's own HTTP client in front.
//! The investigation test uses an in-memory kube-rs client without loading kubeconfig.
use std::{path::PathBuf, sync::Arc};

use serde_json::{Value, json};

use super::shim::{Outcome, Shim};
use crate::{mcp, state::AppState};

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

fn write_config(base: &std::path::Path, port: u16, enabled: bool) -> PathBuf {
    let path = base.join("shim").join("mcp.json");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, json!({ "schema": 1, "enabled": enabled, "port": port }).to_string()).unwrap();
    path
}

async fn add_client(state: &AppState, name: &str) -> String {
    let token = mcp::auth::new_token();
    let hash = mcp::auth::hash_token(&token);
    mcp::update(state, |c| {
        c.clients.push(mcp::StoredClient { name: name.into(), token_sha256: hash, created_at: "t".into() });
        Ok(())
    })
    .await
    .unwrap();
    token
}

/// Runs one message through the shim on a blocking thread (the server shares the runtime).
async fn through(shim: &Arc<Shim>, msg: Value) -> Outcome {
    let shim = shim.clone();
    tokio::task::spawn_blocking(move || shim.handle(&msg.to_string())).await.unwrap()
}

fn one(o: &Outcome) -> Value {
    assert_eq!(o.stdout.len(), 1, "{o:?}");
    assert!(!o.stdout[0].contains('\n'));
    serde_json::from_str(&o.stdout[0]).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tool_list_through_the_shim_and_revoked_token_is_401() {
    let (state, base) = mcp::testing::state("shim-e2e").await;
    let token = add_client(&state, "claude-code").await;
    let port = free_port();
    let cancel = mcp::server::start(state.clone(), port).await.unwrap();
    let config = write_config(&base, port, true);
    let shim = Arc::new(Shim::new(Some(config.clone()), Some(token.clone())));

    // revision 2025-11-25: initialize agrees on it, later requests carry it
    let init = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
        "protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": { "name": "stdio-client", "version": "1" } } });
    let v = one(&through(&shim, init).await);
    assert_eq!(v["result"]["protocolVersion"], "2025-11-25", "{v}");
    let o = through(&shim, json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).await;
    assert!(o.stdout.is_empty(), "a notification has no answer: {o:?}");
    let v = one(&through(&shim, json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" })).await);
    let names: Vec<&str> = v["result"]["tools"].as_array().unwrap().iter().filter_map(|t| t["name"].as_str()).collect();
    assert!(names.contains(&"get_status") && names.contains(&"propose_dev_set_up"), "{names:?}");
    let call = json!({ "jsonrpc": "2.0", "id": "c3", "method": "tools/call", "params": { "name": "get_status", "arguments": {} } });
    let v = one(&through(&shim, call).await);
    assert_eq!(v["id"], "c3");
    assert!(v["result"]["structuredContent"]["hint"].as_str().unwrap_or_default().contains(":mcp"), "{v}");
    let prompt = json!({ "jsonrpc": "2.0", "id": 4, "method": "prompts/get", "params": { "name": "dev_config", "arguments": { "target": "web" } } });
    let v = one(&through(&shim, prompt).await);
    assert!(v["result"]["messages"][0]["content"]["text"].as_str().unwrap_or_default().contains("web"), "{v}");
    // a JSON-RPC error from the server passes through unchanged (policy off)
    let read = json!({ "jsonrpc": "2.0", "id": 5, "method": "resources/read", "params": { "uri": "kns://selection" } });
    let v = one(&through(&shim, read).await);
    assert!(v["error"].is_object() && v["error"]["data"]["kns"].is_null(), "{v}");
    // identity is the token's name, not clientInfo
    let rows = mcp::audit_tail(&state, 10).await.unwrap();
    assert!(rows.iter().any(|r| r.client == "claude-code" && r.tool == "get_status"), "{rows:?}");

    // revision 2026-07-28: no initialize; _meta and the Mcp-Method/Mcp-Name headers
    let meta = json!({ "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { "name": "x", "version": "1" } });
    let fresh = Arc::new(Shim::new(Some(config.clone()), Some(token.clone())));
    let v = one(&through(&fresh, json!({ "jsonrpc": "2.0", "id": 6, "method": "tools/list", "params": { "_meta": meta } })).await);
    assert!(v["result"]["tools"].as_array().is_some_and(|t| !t.is_empty()), "{v}");
    let call = json!({ "jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": { "name": "get_status", "arguments": {}, "_meta": meta } });
    let v = one(&through(&fresh, call).await);
    assert!(v["result"]["structuredContent"].is_object(), "Mcp-Name matched the body: {v}");

    // a wrong token and a revoked token: 401 as a JSON-RPC error with the request id
    let wrong = Arc::new(Shim::new(Some(config.clone()), Some("not-a-token".into())));
    let v = one(&through(&wrong, json!({ "jsonrpc": "2.0", "id": 8, "method": "tools/list" })).await);
    assert_eq!((v["id"].clone(), v["error"]["data"]["kns"].clone()), (json!(8), json!("Unauthorized")), "{v}");
    mcp::client_revoke(&state, "claude-code").await.unwrap();
    let o = through(&shim, json!({ "jsonrpc": "2.0", "id": 9, "method": "tools/list" })).await;
    let v = one(&o);
    assert_eq!(v["id"], 9);
    assert_eq!(v["error"]["data"]["kns"], "Unauthorized", "{v}");
    assert!(v["error"]["message"].as_str().unwrap().contains("401"));
    assert!(!o.stdout[0].contains(&token) && !o.stderr.unwrap_or_default().contains(&token), "the token is never echoed");

    // the app stops: "kns is not running"; with the server switched off the hint says ":mcp on"
    cancel.cancel();
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let v = one(&through(&shim, json!({ "jsonrpc": "2.0", "id": 10, "method": "tools/list" })).await);
    assert_eq!(v["error"]["data"]["kns"], "NotRunning", "{v}");
    assert!(v["error"]["message"].as_str().unwrap().contains(&format!("127.0.0.1:{port}")), "{v}");
    write_config(&base, port, false);
    let v = one(&through(&shim, json!({ "jsonrpc": "2.0", "id": 11, "method": "ping" })).await);
    assert!(v["error"]["message"].as_str().unwrap().contains(":mcp on"), "{v}");
    let _ = std::fs::remove_dir_all(base);
}

/// The CLI (`kns-mcp tools / help / call / resources / guide`) against the real server.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cli_commands_through_the_real_server() {
    use super::cli::command;
    let (state, base) = mcp::testing::state("cli-e2e").await;
    let token = add_client(&state, "kns-cli").await;
    let port = free_port();
    let cancel = mcp::server::start(state.clone(), port).await.unwrap();
    let config = write_config(&base, port, true);
    let shim = Arc::new(Shim::new(Some(config.clone()), Some(token)));
    let run = |cmd: &'static str, args: Vec<&str>| {
        let shim = shim.clone();
        let args: Vec<String> = args.into_iter().map(String::from).collect();
        tokio::task::spawn_blocking(move || {
            command(&shim, cmd, &args, &mut std::io::empty())
        })
    };

    let tools = run("tools", vec![]).await.unwrap().unwrap();
    assert!(tools.contains("get_status") && tools.contains("propose_scale"), "{tools}");
    assert!(tools.lines().any(|l| l.starts_with("get_status") && l.contains(" read ")), "{tools}");
    let json: Value = serde_json::from_str(&run("tools", vec!["--json"]).await.unwrap().unwrap()).unwrap();
    assert!(json.as_array().is_some_and(|t| t.len() > 20));

    // Exercise the exact examples shown to shell agents through HTTP. They must
    // parse and reach the policy check, even when every context is off.
    for name in ["contrast_logs", "trace_request", "capture_incident", "preview_impact", "check_promotion", "propose_breakpoint", "propose_duel"] {
        assert!(tools.contains(name));
        let help = run("help", vec![name]).await.unwrap().unwrap();
        let sample = help.lines().find_map(|l| l.strip_prefix("Example: kns-mcp call ")).unwrap();
        let err = run("call", sample.split_whitespace().collect()).await.unwrap().unwrap_err();
        let out: Value = serde_json::from_str(err.stdout.as_deref().unwrap()).unwrap();
        assert_eq!(out["error"]["code"], "PolicyDenied", "{sample}: {err:?}");
    }

    let help = run("help", vec!["get_logs"]).await.unwrap().unwrap();
    assert!(help.contains("ref.kind *") && help.contains("tail") && help.contains("Example: kns-mcp call get_logs"), "{help}");
    let e = run("help", vec!["get_stat"]).await.unwrap().unwrap_err();
    assert!(e.code == 2 && e.message.contains("get_status"), "{e:?}");

    let status: Value = serde_json::from_str(&run("call", vec!["get_status"]).await.unwrap().unwrap()).unwrap();
    assert!(status["hint"].as_str().unwrap_or_default().contains(":mcp"), "{status}");
    // typed arguments reach the server; a policy-off context is a tool error (exit 1)
    let e = run("call", vec!["list_resources", "kind=pods", "limit=5", "context=nope"]).await.unwrap().unwrap_err();
    assert_eq!(e.code, 1, "{e:?}");
    // an unknown argument is the server's own error, not a crash
    let e = run("call", vec!["get_status", "bogus:=1"]).await.unwrap().unwrap_err();
    assert_eq!(e.code, 1, "{e:?}");

    let guide = run("guide", vec![]).await.unwrap().unwrap();
    assert!(guide.contains("get_status") && guide.contains("kns-mcp help"), "{guide}");
    assert!(run("resources", vec![]).await.unwrap().is_ok());

    // kns gone: exit 3
    cancel.cancel();
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let e = run("call", vec!["get_status"]).await.unwrap().unwrap_err();
    assert_eq!(e.code, 3, "{e:?}");
    let _ = std::fs::remove_dir_all(base);
}

/// An in-memory kube-rs service for agent investigations. Every request is
/// checked. Only GET and an RBAC self-check can pass. No system kubeconfig is used.
fn investigation_client(tag: &'static str) -> kube::Client {
    let service = tower::service_fn(move |request: http::Request<kube::client::Body>| async move {
        let path = request.uri().path();
        if path == "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews" {
            assert_eq!(request.method(), http::Method::POST);
            return Ok(http::Response::new(axum::body::Body::from(json!({"status":{"allowed":true}}).to_string())));
        }
        assert_eq!(request.method(), http::Method::GET);
        let response = match path {
            "/api" | "/apis" => {
                let (group, resource, kind, short) = if path == "/api" {
                    ("", "pods", "Pod", "po")
                } else {
                    ("apps", "deployments", "Deployment", "deploy")
                };
                json!({"kind":"APIGroupDiscoveryList","items":[{
                    "metadata":{"name":group},"versions":[{"version":"v1","resources":[{
                        "resource":resource,"responseKind":{"kind":kind},"scope":"Namespaced",
                        "singularResource":kind.to_lowercase(),"shortNames":[short],"verbs":["list","get"]
                    }]}]
                }]}).to_string()
            }
            "/api/v1/namespaces/shop/pods/checkout" => json!({
                "kind":"Pod", "apiVersion":"v1","metadata":{"name":"checkout","namespace":"shop","uid":"one"},
                "spec":{"containers":[{"name":"main","image":"shop/web"}]},"status":{"phase":"Running"}
            }).to_string(),
            "/api/v1/namespaces/shop/pods/checkout/log" => concat!(
                "2026-01-01T10:00:00Z {\"status\":200,\"traceId\":\"good\",\"version\":\"1\",\"path\":\"/checkout\"}\n",
                "2026-01-01T10:00:01Z {\"status\":500,\"traceId\":\"bad\",\"version\":\"2\",\"path\":\"/checkout\",\"password\":\"private-test-value\"}\n"
            ).into(),
            "/apis/apps/v1/namespaces/shop/deployments/orders" => json!({
                "kind":"Deployment","apiVersion":"apps/v1","metadata":{"name":"orders","namespace":"shop","generation":1},
                "spec":{"replicas":1,"template":{"metadata":{"labels":{"app":"orders"}},"spec":{"containers":[{
                    "name":"api","image":format!("orders:{tag}"),"env":[{"name":"MODE","value":"private-test-value"}]
                }]}}},"status":{"observedGeneration":1,"readyReplicas":1,"availableReplicas":1,"updatedReplicas":1,"replicas":1}
            }).to_string(),
            _ => {
                assert!(path.contains("/namespaces/shop/") && !path.contains("secrets"), "unexpected Kubernetes request {path}");
                json!({"items":[],"metadata":{}}).to_string()
            }
        };
        Ok::<_, std::convert::Infallible>(http::Response::new(axum::body::Body::from(response)))
    });
    kube::Client::new(service, "shop")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn agent_investigates_through_kns_mcp_and_receives_replayable_evidence() {
    use crate::ipc::{McpPolicy, UiState};
    let (state, base) = mcp::testing::state("investigations-e2e").await;
    let token = add_client(&state, "investigator").await;
    for (context, tag) in [("test", "2"), ("prod", "1")] {
        state.install_test_client(context, investigation_client(tag));
        mcp::policy_set(&state, context, McpPolicy::Read, Some(vec!["shop".into()])).await.unwrap();
    }
    crate::uistate::publish(&state, UiState { context: Some("test".into()), connected: vec!["test".into(), "prod".into()], ..Default::default() });
    let port = free_port();
    let cancel = mcp::server::start(state.clone(), port).await.unwrap();
    let shim = Arc::new(Shim::new(Some(write_config(&base, port, true)), Some(token)));
    let run = |cmd: &str| {
        let shim = shim.clone();
        let cmd = cmd.to_string();
        tokio::task::spawn_blocking(move || {
            let args: Vec<String> = cmd.split_whitespace().map(String::from).collect();
            let output = super::cli::command(&shim, "call", &args, &mut std::io::empty()).unwrap();
            assert!(!output.contains("private-test-value"), "{cmd}: {output}");
            let response: Value = serde_json::from_str(&output).unwrap();
            assert!(response["untrusted"].is_array() && response["redactions"].is_object());
            response
        })
    };
    let contrast = run("contrast_logs refs.0.kind=pod refs.0.namespace=shop refs.0.name=checkout path=/checkout").await.unwrap();
    assert_eq!((contrast["failed"].as_u64(), contrast["successful"].as_u64()), (Some(1), Some(1)), "{contrast}");
    let trace = run("trace_request refs.0.kind=pod refs.0.namespace=shop refs.0.name=checkout id=bad compare=good").await.unwrap();
    assert_eq!(trace["events"][0]["status"], 500, "{trace}");
    assert_eq!(trace["comparisonEvents"][0]["status"], 200);
    let capture = run("capture_incident refs.0.kind=pod refs.0.namespace=shop refs.0.name=checkout").await.unwrap();
    let file: crate::incident_file::Incident = serde_json::from_value(capture["incident"].clone()).unwrap();
    assert!(file.valid() && capture["incident"].to_string().contains("/checkout"), "{capture}");
    let impact = run("preview_impact ref.kind=deploy ref.namespace=shop ref.name=orders replicas=0").await.unwrap();
    assert_eq!(impact["requestedReplicas"], 0, "{impact}");
    let comparison = run("check_promotion ref.kind=deploy ref.namespace=shop ref.name=orders targetContext=prod").await.unwrap();
    assert!(comparison.to_string().contains("orders:1") && comparison.to_string().contains("orders:2"), "{comparison}");
    // No watch starts until the desktop claims and approves the request. Only
    // a human-side call can perform those steps. Read its result through MCP.
    mcp::policy_set(&state, "test", McpPolicy::Propose, Some(vec!["shop".into()])).await.unwrap();
    let pending = run("propose_breakpoint ref.kind=pod ref.namespace=shop ref.name=checkout field=status value=500 timeoutSeconds=3").await.unwrap();
    let id = pending["proposal"]["id"].as_str().unwrap();
    assert_eq!(pending["proposal"]["state"], "pending");
    assert!(crate::proposals::gate(&state, id, "breakpoint").is_err());
    crate::proposals::claim(&state, id).unwrap();
    crate::proposals::approve(&state, id, Default::default()).await.unwrap();
    let finished = run(&format!("wait_proposal id={id} timeoutSeconds=1")).await.unwrap();
    assert_eq!(finished["proposal"]["state"], "approved", "{finished}");
    assert_eq!(finished["proposal"]["result"]["data"]["breakpoint"]["hit"]["status"], 500, "{finished}");
    mcp::policy_set(&state, "test", McpPolicy::Read, Some(vec!["different".into()])).await.unwrap();
    let hidden = mcp::tools::call(&state, "investigator", "get_proposal", json!({"id":id})).await;
    assert_eq!(hidden.result.unwrap_err().code, "NotFound");
    cancel.cancel();
    let _ = std::fs::remove_dir_all(base);
}
