//! :duel compares a GET to the user's app with a GET through a running kns forward.
//! The webview chooses a port, a forward id and a path. No URL, DNS, proxy, credentials,
//! redirects, custom HTTP headers, retries or response headers cross that boundary.
use std::{
    net::{Ipv4Addr, SocketAddr},
    time::{Duration, Instant},
};

use bytes::Bytes;
use http_body_util::{BodyExt, Empty};
use hyper::{Request, Uri, client::conn::http1};
use hyper_util::rt::TokioIo;
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::{net::TcpStream, task::JoinSet, time::timeout};

use crate::{
    forward,
    ipc::{BackendError, Forward, ForwardStatus, Gvr, Json, ProposalPayload, Result},
    redact::{Redactor, clean_untrusted, is_secret_key},
    state::AppState,
};

const MAX_BODY: usize = 512 * 1024;
const TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DuelRequest {
    context: String,
    forward_id: String,
    local_port: u16,
    path: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(untagged)]
enum Reading {
    Response { status: u16, bytes: usize, body: String, redactions: u32 },
    Error { error: String },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DuelSample {
    elapsed_ms: u64,
    #[serde(flatten)]
    reading: Reading,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct DuelResult {
    cluster: DuelSample,
    local: DuelSample,
}

fn path_uri(path: &str) -> Result<Uri> {
    let bad = || BackendError::invalid("Enter an HTTP path starting with / (up to 2048 ASCII characters).");
    if !path.starts_with('/') || path.starts_with("//") || path.contains(['#', '\\']) || !path.is_ascii() || path.len() > 2048 {
        return Err(bad());
    }
    for (i, b) in path.bytes().enumerate() {
        if b == b'%' && !path.as_bytes().get(i + 1..i + 3).is_some_and(|s| s.iter().all(u8::is_ascii_hexdigit)) {
            return Err(bad());
        }
    }
    let decoded = percent_decode_str(path).decode_utf8().map_err(|_| bad())?;
    if decoded.starts_with("//") || decoded.contains('\\') || decoded.chars().any(char::is_control) {
        return Err(bad());
    }
    let uri: Uri = path.parse().map_err(|_| bad())?;
    if uri.authority().is_some() || uri.scheme().is_some() {
        return Err(bad());
    }
    // Neither endpoint is intended to receive credentials.
    if let Some((_, query)) = decoded.split_once('?') {
        for term in query.split(['&', ';']) {
            let name = term.split('=').next().unwrap_or_default();
            if is_secret_key(name) || matches!(name.to_ascii_lowercase().as_str(), "key" | "authorization" | "signature" | "sig") {
                return Err(BackendError::invalid("Remove credentials from the test path."));
            }
        }
    }
    Ok(uri)
}

fn endpoints(req: &DuelRequest, forwards: &[Forward]) -> Result<(SocketAddr, SocketAddr)> {
    let f = forwards.iter()
        .find(|f| f.id == req.forward_id && f.context == req.context && f.status == ForwardStatus::Active)
        .ok_or_else(|| BackendError::invalid("Select a running port-forward in this context."))?;
    if req.local_port == 0 || forwards.iter().any(|f| f.local_port == req.local_port && f.address == "127.0.0.1") {
        return Err(BackendError::invalid("Choose your local app's port, separate from kns forwards."));
    }
    let cluster = SocketAddr::new(forward::parse_address(Some(&f.address))?, f.local_port);
    Ok((cluster, (Ipv4Addr::LOCALHOST, req.local_port).into()))
}

/// Poll the HTTP driver for exactly as long as we need the response. Dropping the JoinSet
/// cancels the driver on timeout and on early return for large or unsupported responses.
async fn read(addr: SocketAddr, path: Uri) -> std::result::Result<(u16, Vec<u8>, bool), String> {
    let socket = TcpStream::connect(addr).await.map_err(|e| format!("Could not connect to {addr} ({e})"))?;
    let (mut sender, conn) = http1::handshake::<_, Empty<Bytes>>(TokioIo::new(socket)).await.map_err(|_| "HTTP/1.1 handshake failed.")?;
    let mut driver = JoinSet::new();
    driver.spawn(conn);
    let request = Request::get(path)
        .header("Host", addr.to_string())
        .header("Accept", "application/json, text/plain, */*")
        .header("Accept-Encoding", "identity")
        .header("Connection", "close")
        .body(Empty::new()).map_err(|_| "Invalid request.")?;
    let response = sender.send_request(request).await.map_err(|_| "No HTTP/1.1 response. Check the service and port.")?;
    let (parts, mut body) = response.into_parts();
    let json = parts.headers.get("content-type").and_then(|v| v.to_str().ok())
        .is_some_and(|value| value.split(';').next().unwrap_or_default().trim().to_ascii_lowercase().ends_with("json"));
    if parts.headers.get("content-length").and_then(|v| v.to_str().ok()?.parse::<usize>().ok()).is_some_and(|n| n > MAX_BODY) {
        return Err("Response exceeds 512 KiB. Try a smaller page.".into());
    }
    if parts.headers.get("content-encoding").is_some_and(|v| v != "identity") {
        return Err("Compressed response. Use an endpoint that accepts identity encoding.".into());
    }
    let mut bytes = Vec::new();
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|_| "Response ended prematurely.")?;
        if let Ok(chunk) = frame.into_data() {
            if bytes.len() + chunk.len() > MAX_BODY {
                return Err("Response exceeds 512 KiB. Try a smaller page.".into());
            }
            bytes.extend_from_slice(&chunk);
        }
    }
    Ok((parts.status.as_u16(), bytes, json))
}

fn masked(status: u16, bytes: Vec<u8>, expects_json: bool) -> Reading {
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return Reading::Error { error: "Expected UTF-8 text or JSON.".into() };
    };
    let mut redactor = Redactor::new();
    let body = match serde_json::from_str::<Json>(text) {
        Ok(mut value) => {
            redactor.object(&Gvr::new("", "", ""), &mut value);
            value.to_string()
        }
        Err(_) if expects_json && !text.is_empty() => {
            return Reading::Error { error: "Invalid JSON or nesting exceeds the JSON parser limit.".into() };
        }
        Err(_) => redactor.text(text),
    };
    let clean = clean_untrusted(&body, usize::MAX);
    let redactions = redactor.count + u32::from(body != clean);
    Reading::Response { status, bytes: bytes.len(), body: clean, redactions }
}

async fn request(addr: SocketAddr, path: Uri) -> DuelSample {
    let start = Instant::now();
    let result = timeout(TIMEOUT, read(addr, path)).await;
    let elapsed_ms = start.elapsed().as_millis() as u64;
    let reading = match result {
        Err(_) => Reading::Error { error: "Timed out after 8 seconds.".into() },
        Ok(Err(error)) => Reading::Error { error },
        Ok(Ok((status, bytes, json))) => tokio::task::spawn_blocking(move || masked(status, bytes, json)).await
            .unwrap_or_else(|_| Reading::Error { error: "Could not read the response.".into() }),
    };
    DuelSample { elapsed_ms, reading }
}

pub async fn get(state: &AppState, req: DuelRequest) -> Result<DuelResult> {
    let path = path_uri(&req.path)?;
    let (cluster, local) = endpoints(&req, &forward::snapshots(state))?;
    let (cluster, local) = tokio::join!(request(cluster, path.clone()), request(local, path));
    Ok(DuelResult { cluster, local })
}

/// The agent subset excludes query strings and escapes. Bind both endpoints from the same
/// snapshot that verifies the approved target, even if a forward was stopped during review.
pub(crate) fn validate_agent(payload: &ProposalPayload, forwards: &[Forward]) -> Result<(Uri, SocketAddr, SocketAddr)> {
    let ProposalPayload::Duel { context, forward_id, target, remote_port, local_port, path } = payload else {
        return Err(BackendError::invalid("Expected a duel proposal."));
    };
    let uri = path_uri(path)?;
    if path.len() > 256 || !path.bytes().all(|b| b.is_ascii_alphanumeric() || b"/-._".contains(&b))
        || path.split('/').any(|s| matches!(s, "." | "..")) || Redactor::new().text(path) != *path
    {
        return Err(BackendError::invalid("Use a GET path up to 256 characters with letters, digits, /, -, _ or . and no query or credentials."));
    }
    if *local_port < 1024 {
        return Err(BackendError::invalid("Choose an app port from 1024 to 65535."));
    }
    if !forwards.iter().any(|f| &f.id == forward_id && &f.context == context && &f.target == target && &f.remote_port == remote_port) {
        return Err(BackendError::invalid("The approved forward changed or stopped."));
    }
    let req = DuelRequest { context: context.clone(), forward_id: forward_id.clone(), local_port: *local_port, path: path.clone() };
    let (cluster, local) = endpoints(&req, forwards)?;
    Ok((uri, cluster, local))
}

fn metadata(sample: &DuelSample) -> Json {
    let ms = sample.elapsed_ms;
    match &sample.reading {
        Reading::Response { status, bytes, redactions, .. } => json!({"elapsedMs":ms,"status":status,"bytes":bytes,"redactions":redactions}),
        Reading::Error { .. } => json!({"elapsedMs":ms,"error":"No comparable response"}),
    }
}

// JSON keys can themselves carry user data. Name only conventional fields and withhold
// unknown keys. Never return body text (including error bodies), headers or field values.
fn changes(a: &Json, b: &Json, path: &str, out: &mut Vec<String>) {
    if out.len() >= 21 || a == b { return; }
    match (a, b) {
        (Json::Object(left), Json::Object(right)) if path.len() < 96 => {
            for key in left.keys().chain(right.keys().filter(|k| !left.contains_key(*k))) {
                let name = match key.as_str() {
                    "id" | "data" | "items" | "result" | "results" | "status" | "message" | "code" | "error" | "errors" |
                    "amount" | "count" | "total" | "price" | "currency" | "value" | "version" | "timestamp" | "name" | "type" |
                    "quantity" | "state" | "success" | "ok" | "createdAt" | "updatedAt" | "page" | "size" => key,
                    _ => "<field>",
                };
                let child = format!("{path}.{name}");
                match (left.get(key), right.get(key)) {
                    (Some(x), Some(y)) => changes(x, y, &child, out),
                    _ => out.push(child),
                }
                if out.len() >= 21 { break; }
            }
        }
        (Json::Array(left), Json::Array(right)) if path.len() < 96 => {
            for (i, (x,y)) in left.iter().zip(right).enumerate() {
                changes(x, y, &format!("{path}[{i}]"), out);
                if out.len() >= 21 { return; }
            }
            if left.len() != right.len() { out.push(format!("{path}.length")); }
        }
        _ => out.push(path.to_string()),
    }
}

fn summary(cluster: DuelSample, local: DuelSample) -> Json {
    let mut data = json!({"cluster":metadata(&cluster), "local":metadata(&local), "comparable":false});
    if let (Reading::Response { status: sa, body: a, .. }, Reading::Response { status: sb, body: b, .. }) = (cluster.reading, local.reading) {
        data["comparable"] = json!(true);
        let mut paths = vec![];
        let same_body = match (serde_json::from_str::<Json>(&a), serde_json::from_str::<Json>(&b)) {
            (Ok(x), Ok(y)) => {
                changes(&x, &y, "$", &mut paths);
                paths.is_empty()
            }
            _ => a == b,
        };
        data["equalAfterMasking"] = json!(sa == sb && same_body);
        data["truncated"] = json!(paths.len() > 20);
        paths.truncate(20);
        data["changedPaths"] = json!(paths);
    }
    data
}

pub(crate) async fn agent_summary(state: &AppState, payload: &ProposalPayload) -> Result<Json> {
    let (path, cluster, local) = validate_agent(payload, &forward::snapshots(state))?;
    let (cluster, local) = tokio::join!(request(cluster, path.clone()), request(local, path));
    Ok(summary(cluster, local))
}

// Serialize read/modify/write across desktop panes and CLI clients. The only persisted values
// are the stable target key, path and exclusions. No response bodies or local ports are stored.
static WRITE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn edit_cases(dir: &std::path::Path, key: &str, path: &str, ignore: &str, remove: bool) -> Result<()> {
    let _guard = WRITE.lock().await;
    let mut stored = crate::store::load_state(dir, "duel").await?;
    if stored.is_null() {
        stored = json!({"schema":1,"data":{"cases":{}}});
    }
    let invalid = || BackendError::invalid("Unrecognized duel case file. Check duel.json.");
    if stored["schema"] != 1 { return Err(invalid()); }
    let sets = stored.pointer_mut("/data/cases").and_then(Json::as_object_mut).ok_or_else(invalid)?;
    let rows = sets.entry(key).or_insert_with(|| json!([])).as_array_mut().ok_or_else(invalid)?;
    let index = rows.iter().position(|v| v["path"] == path);
    if remove {
        if let Some(i) = index { rows.remove(i); }
        if rows.is_empty() { sets.remove(key); }
    } else {
        let row = json!({"path":path, "ignore":ignore});
        if let Some(i) = index {
            rows[i] = row;
        } else if rows.len() < 20 {
            rows.push(row);
        } else {
            return Err(BackendError::invalid("This target already has 20 saved cases."));
        }
    }
    crate::store::save_state(dir, "duel", &stored).await
}

async fn update(state: &AppState, req: DuelRequest, ignore: String, remove: bool) -> Result<()> {
    path_uri(&req.path)?;
    if ignore.encode_utf16().count() > 512 || ignore.chars().any(char::is_control) {
        return Err(BackendError::invalid("Invalid ignored fields."));
    }
    let f = forward::get(state, &req.forward_id).filter(|f| f.context == req.context)
        .ok_or_else(|| BackendError::invalid("Select a forward in this context first."))?;
    let kind = match &f.target {
        crate::ipc::ForwardTarget::Workload { gvr, .. } => json!([gvr.group, gvr.resource]),
        _ => json!(f.target.kind()),
    };
    let key = json!([f.context, f.target.namespace(), kind, f.target.name(), f.remote_port]).to_string();
    edit_cases(&crate::rpc::config_dir(state)?, &key, &req.path, &ignore, remove).await
}

pub async fn save(state: &AppState, req: DuelRequest, ignore: String) -> Result<()> {
    update(state, req, ignore, false).await
}

pub mod cmd {
    use super::*;

    #[tauri::command]
    pub async fn duel_get(state: tauri::State<'_, AppState>, req: DuelRequest) -> Result<DuelResult> {
        get(&state, req).await
    }

    #[tauri::command]
    pub async fn duel_save(state: tauri::State<'_, AppState>, req: DuelRequest, ignore: String, remove: bool) -> Result<()> {
        update(&state, req, ignore, remove).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{contract::drift::Fixtures, ipc::{ForwardOwner, ForwardTarget, PortRef}};
    use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::TcpListener};

    fn req() -> DuelRequest {
        DuelRequest { context: "dev".into(), forward_id: "f1".into(), local_port: 8080, path: "/api/orders/123".into() }
    }

    #[test]
    fn drift() {
        let mut f = Fixtures::new("duel");
        f.add("request", "DuelRequest", &req());
        f.add("result", "DuelResult", &DuelResult {
            cluster: DuelSample { elapsed_ms: 12, reading: masked(200, br#"{"total":1299}"#.to_vec(), true) },
            local: DuelSample { elapsed_ms: 2, reading: Reading::Error { error: "Local app unavailable.".into() } },
        });
        f.check();
    }

    #[tokio::test]
    async fn concurrent_cases_are_saved_reloaded_and_removed_per_target() {
        let dir = std::env::temp_dir().join(format!("kns-duel-{}", rand::random::<u64>()));
        let (a, b) = tokio::join!(edit_cases(&dir, "shop", "/orders", "id", false), edit_cases(&dir, "shop", "/health", "", false));
        a.unwrap();
        b.unwrap();
        edit_cases(&dir, "shop", "/orders", "token", false).await.unwrap();
        let stored = crate::store::load_state(&dir, "duel").await.unwrap();
        let rows = stored["data"]["cases"]["shop"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.contains(&json!({"path":"/orders","ignore":"token"})));
        edit_cases(&dir, "shop", "/orders", "", true).await.unwrap();
        let reload = crate::store::load_state(&dir, "duel").await.unwrap();
        assert_eq!(reload["data"]["cases"]["shop"], json!([{"path":"/health","ignore":""}]));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn origin_form_paths_only() {
        for path in ["/", "/api/orders?limit=12", "/test/%C3%A5?q=two%20words"] {
            assert_eq!(path_uri(path).unwrap().to_string(), path);
        }
        for path in ["", "//host/path", "https://example.org", "path", "/%2fhost", "/%0d%0a", "/%zz", "/a#fragment",
            "/\\host", "/a\r\nX", "/?token=unsafe", "/?api%4Bey=hidden", "/?password=secret", "/?key=value"] {
            assert!(path_uri(path).is_err(), "{path:?}");
        }
        assert!(path_uri(&format!("/{}", "a".repeat(2048))).is_err());
    }

    #[test]
    fn requires_a_distinct_app_and_active_forward_in_the_selected_context() {
        let mut f = Forward {
            id: "f1".into(), context: "dev".into(), target: ForwardTarget::Service { namespace: "shop".into(), name: "orders".into() },
            namespace: "shop".into(), pod: "orders-pod".into(), resolved_pod: None, remote_port: PortRef::Number(80),
            resolved_port: None, address: "127.0.0.1".into(), local_port: 31001, status: ForwardStatus::Active, connections: 0, message: None,
            label: None, dev_set: None, owner: ForwardOwner::User, requested_by: None, started_at: 0, idle_stop_at: None,
        };
        let target = |f: &Forward| endpoints(&req(), std::slice::from_ref(f));
        let agent = |path: &str, target, port| validate_agent(&ProposalPayload::Duel {
            context: "dev".into(), forward_id: f.id.clone(), remote_port: f.remote_port.clone(),
            target, local_port: port, path: path.into(),
        }, std::slice::from_ref(&f));
        assert!(agent("/health/v1", f.target.clone(), 8080).is_ok());
        for path in ["/?foo=1", "/%2e", "/../admin", "//example.org", "https://example.org", "/."] {
            assert!(agent(path, f.target.clone(), 8080).is_err());
        }
        assert!(agent("/health", ForwardTarget::Pod {namespace:"other".into(), name:"orders".into()}, 8080).is_err());
        assert!(agent("/health", f.target.clone(), 80).is_err());
        assert!(agent("/health", f.target.clone(), 31001).is_err());
        assert!(endpoints(&req(), &[]).is_err());
        assert_eq!(target(&f).unwrap().0.to_string(), "127.0.0.1:31001");
        f.context = "prod".into();
        assert!(target(&f).is_err());
        f.context = "dev".into();
        f.status = ForwardStatus::Waiting;
        assert!(target(&f).is_err());
        f.status = ForwardStatus::Active;
        f.address = "203.0.113.1".into();
        assert!(target(&f).is_err());
        f.address = "127.0.0.1".into();
        f.local_port = 8080;
        assert!(target(&f).is_err());
    }

    #[test]
    fn agent_summary_never_returns_bodies_keys_or_raw_errors() {
        let sample = |body: Json| DuelSample { elapsed_ms: 12, reading: masked(200, body.to_string().into_bytes(), true) };
        let a = sample(json!({"secret-id":"no","items":[{"total":12}],"private-key-id":"never-emit","token":"hide-this"}));
        let b = sample(json!({"items":[{"total":15}],"private-key-id":"never-emit-2","token":"hide-that"}));
        let data = summary(a,b);
        assert_eq!(data["comparable"], true);
        assert_eq!(data["equalAfterMasking"], false);
        assert!(data["changedPaths"].as_array().unwrap().contains(&json!("$.items[0].total")));
        for needle in ["private-key-id", "never-emit", "secret-id", "hide-this", "token"] { assert!(!data.to_string().contains(needle)); }
        let data = summary(sample(json!(vec![0;50])), sample(json!(vec![1;50])));
        assert_eq!(data["changedPaths"].as_array().unwrap().len(), 20);
        assert_eq!(data["truncated"], true);
        let error = DuelSample { elapsed_ms: 1, reading: Reading::Error { error:"private".into() } };
        assert!(!summary(error,sample(json!(12))).to_string().contains("private"));
    }

    #[test]
    fn secrets_hidden_before_crossing_ipc() {
        let raw = br#"{"user":"kns","credentials":{"password":"sensitive"}}"#;
        let Reading::Response { body, redactions, .. } = masked(200, raw.to_vec(), true) else { panic!() };
        assert_eq!(redactions, 1);
        assert!(!body.contains("sensitive"));
        assert!(body.contains("kns"));
        assert!(matches!(masked(200, vec![255], false), Reading::Error { .. }));
        assert!(matches!(masked(200, b"broken".to_vec(), true), Reading::Error { .. }));
    }

    async fn serve(status: u16, payload: Vec<u8>) -> SocketAddr {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut request = vec![0; 4096];
            let n = s.read(&mut request).await.unwrap();
            let text = String::from_utf8_lossy(&request[..n]).to_ascii_lowercase();
            assert!(text.starts_with("get /orders?limit=1 http/1.1\r\n"));
            assert!(!text.contains("authorization") && !text.contains("cookie"));
            let headers = format!("HTTP/1.1 {status} Test\r\nLocation: /next\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", payload.len());
            s.write_all(headers.as_bytes()).await.unwrap();
            let _ = s.write_all(&payload).await;
        });
        addr
    }

    #[tokio::test]
    async fn sends_get_once_and_returns_redirects_without_following() {
        let addr = serve(302, b"moved".to_vec()).await;
        let sample = request(addr, path_uri("/orders?limit=1").unwrap()).await;
        assert!(matches!(sample.reading, Reading::Response { status: 302, bytes: 5, .. }));
    }

    #[tokio::test]
    async fn refuses_oversize_bodies_instead_of_comparing_a_prefix() {
        let addr = serve(200, vec![b'a'; MAX_BODY + 1]).await;
        let sample = request(addr, path_uri("/orders?limit=1").unwrap()).await;
        assert!(matches!(sample.reading, Reading::Error { error } if error.contains("512 KiB")));
    }
}
