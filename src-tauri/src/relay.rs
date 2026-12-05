//! Tunnels to a `host:port` that the cluster reaches and this machine may not: an Aurora / RDS
//! endpoint or an OpenSearch domain inside the cluster's VPC (database and search views).
//!
//! - **Relay.** A short-lived pod in the app's namespace (`kns-relay-xxxxx`, image
//!   [`RELAY_IMAGE`]: socat) listens on [`RELAY_PORT`] and forwards each connection to the target;
//!   kns opens one port-forward stream to it per connection. The pod is hardened (non-root, no
//!   capabilities, read-only root, RuntimeDefault seccomp, no service account token, small
//!   limits) and ends itself after [`RELAY_DEADLINE`] whatever happens to kns. It is deleted when
//!   the tunnel closes (its token is cancelled or the [`Tunnel`] dropped, also while it starts),
//!   and the ones still running when kns quits are deleted on the way out ([`cleanup`]); relays a
//!   previous run of kns on this machine left behind are deleted when the next relay starts in
//!   that namespace.
//!   Creating a pod is a cluster write: refused in a read-only context, and the UI asks the human
//!   first (namespace and target).
//! - **Direct.** A plain TCP connection from this machine (VPN, public endpoint); the choice for
//!   a read-only context.
//! - **TLS.** The tunnel carries bytes; clients run TLS end to end and name the real host: a
//!   stream is handed to a TLS connector with the host name (Postgres), and a client that dials
//!   an address gets a loopback port from [`Tunnel::listen`] to map the host name to (reqwest
//!   `resolve(host, addr)`), so SNI and certificate checks see the real name.
//! - **Target.** Only a host name or IP address and a port (1..=65535) reach the pod's args
//!   ([`check_target`]): nothing can be read as another socat option or address.
use std::{
    collections::HashMap,
    net::SocketAddr,
    pin::Pin,
    sync::{Arc, Mutex, OnceLock},
    task::{Context, Poll},
    time::Duration,
};

use k8s_openapi::api::core::v1::Pod;
use kube::api::{Api, DeleteParams, ListParams, LogParams, PostParams};
use rand::Rng;
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf, copy_bidirectional},
    net::{TcpListener, TcpStream},
    time::{sleep, timeout},
};
use tokio_util::sync::{CancellationToken, DropGuard};

use crate::{
    ctxflags, endpoints,
    ipc::{BackendError, Json, Result},
    session::Session,
    state::{AppState, lock},
};

/// The relay's image: socat (its entrypoint), small and widely mirrored.
pub const RELAY_IMAGE: &str = "docker.io/alpine/socat:1.8.0.3";
/// The port the relay listens on in its pod.
pub const RELAY_PORT: u16 = 8000;
/// A relay ends itself after this long (`activeDeadlineSeconds`).
pub const RELAY_DEADLINE: Duration = Duration::from_secs(8 * 3600);
/// How long a relay may take to start (an image pull included).
pub const RELAY_START: Duration = Duration::from_secs(90);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const DELETE_TIMEOUT: Duration = Duration::from_secs(15);
/// Present on every relay pod.
pub const RELAY_LABEL: &str = "kns.dev/relay";
/// The run of kns that started a relay.
pub const RUN_LABEL: &str = "kns.dev/relay-run";
pub const TARGET_ANNOTATION: &str = "kns.dev/relay-target";
const MANAGED_BY: &str = "app.kubernetes.io/managed-by";
/// Waiting reasons that will not get better by waiting.
const STUCK: [&str; 6] = ["ErrImagePull", "ImagePullBackOff", "InvalidImageName", "ErrImageNeverPull", "CreateContainerError", "CreateContainerConfigError"];

// ───────────────────────── pure ─────────────────────────

/// How a tunnel reaches its target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Mode {
    /// a relay pod in this namespace
    Relay { namespace: String },
    /// straight from this machine
    Direct,
}

/// A target host and port that can go into a relay's args; the host lowercase without brackets.
pub fn check_target(host: &str, port: u16) -> Result<String> {
    let host = host.trim().trim_start_matches('[').trim_end_matches(']').trim_end_matches('.').to_ascii_lowercase();
    if !endpoints::valid_host(&host) {
        return Err(BackendError::invalid(format!("\"{}\" is not a host name or IP address", crate::redact::clean_untrusted(&host, 100))));
    }
    if port == 0 {
        return Err(BackendError::invalid("the target port must be 1..65535"));
    }
    Ok(host)
}

/// A namespace name (DNS-1123 label).
fn valid_namespace(ns: &str) -> bool {
    !ns.is_empty() && ns.len() <= 63 && ns.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') && !ns.starts_with('-') && !ns.ends_with('-')
}

/// socat's address of the target: `TCP4:1.2.3.4:5432`, `TCP6:[2001:db8::1]:5432`, `TCP:host:5432`.
pub fn socat_target(host: &str, port: u16) -> String {
    match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(_)) => format!("TCP4:{host}:{port},connect-timeout=10"),
        Ok(std::net::IpAddr::V6(_)) => format!("TCP6:[{host}]:{port},connect-timeout=10"),
        Err(_) => format!("TCP:{host}:{port},connect-timeout=10"),
    }
}

/// Five characters of `[a-z0-9]`.
fn suffix() -> String {
    const ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    let mut bytes = [0u8; 5];
    rand::rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| ALPHABET[*b as usize % ALPHABET.len()] as char).collect()
}

/// This machine and user, as a label value: whose relays a sweep may delete.
pub fn owner_id() -> String {
    static ID: OnceLock<String> = OnceLock::new();
    ID.get_or_init(|| {
        let home = dirs::home_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
        let user = std::env::var("USER").or_else(|_| std::env::var("USERNAME")).unwrap_or_default();
        Sha256::digest(format!("kns-relay\u{0}{home}\u{0}{user}").as_bytes()).iter().take(6).map(|b| format!("{b:02x}")).collect()
    })
    .clone()
}

/// This run of kns, as a label value.
pub fn run_id() -> String {
    static ID: OnceLock<String> = OnceLock::new();
    ID.get_or_init(|| format!("{}{}", suffix(), suffix())).clone()
}

/// The relay pod forwarding `RELAY_PORT` to `host:port` (both checked by [`check_target`]).
pub fn relay_pod(name: &str, namespace: &str, host: &str, port: u16, owner: &str, run: &str) -> Json {
    json!({
        "apiVersion": "v1",
        "kind": "Pod",
        "metadata": {
            "name": name,
            "namespace": namespace,
            "labels": {
                MANAGED_BY: "kns",
                "app.kubernetes.io/name": "kns-relay",
                RELAY_LABEL: owner,
                RUN_LABEL: run,
            },
            "annotations": {
                TARGET_ANNOTATION: format!("{}:{port}", endpoints::bracket(host)),
                "kubernetes.io/description": "kns relay: forwards a port-forward from a kns user to the target; deleted when the connection closes",
            },
        },
        "spec": {
            "restartPolicy": "Never",
            "activeDeadlineSeconds": RELAY_DEADLINE.as_secs(),
            "terminationGracePeriodSeconds": 0,
            "automountServiceAccountToken": false,
            "enableServiceLinks": false,
            "nodeSelector": { "kubernetes.io/os": "linux" },
            "securityContext": {
                "runAsNonRoot": true,
                "runAsUser": 65534,
                "runAsGroup": 65534,
                "seccompProfile": { "type": "RuntimeDefault" },
            },
            "containers": [{
                "name": "relay",
                "image": RELAY_IMAGE,
                "imagePullPolicy": "IfNotPresent",
                "args": [format!("TCP-LISTEN:{RELAY_PORT},fork,reuseaddr"), socat_target(host, port)],
                "ports": [{ "name": "relay", "containerPort": RELAY_PORT, "protocol": "TCP" }],
                "resources": {
                    "requests": { "cpu": "10m", "memory": "16Mi" },
                    "limits": { "cpu": "250m", "memory": "64Mi" },
                },
                "securityContext": {
                    "allowPrivilegeEscalation": false,
                    "readOnlyRootFilesystem": true,
                    "runAsNonRoot": true,
                    "capabilities": { "drop": ["ALL"] },
                },
                "terminationMessagePolicy": "FallbackToLogsOnError",
            }],
        },
    })
}

/// What a relay pod's status says: `Ok(true)` running, `Ok(false)` not yet, `Err` it will not start.
pub fn relay_state(pod: &Json) -> std::result::Result<bool, String> {
    let phase = pod.pointer("/status/phase").and_then(Json::as_str).unwrap_or_default();
    if matches!(phase, "Failed" | "Succeeded") {
        let why = pod.pointer("/status/message").or_else(|| pod.pointer("/status/reason")).and_then(Json::as_str).unwrap_or(phase);
        return Err(format!("the relay pod ended: {why}"));
    }
    let status = pod.pointer("/status/containerStatuses/0");
    if let Some(w) = status.and_then(|s| s.pointer("/state/waiting")) {
        let reason = w.get("reason").and_then(Json::as_str).unwrap_or_default();
        if STUCK.contains(&reason) {
            let msg = w.get("message").and_then(Json::as_str).unwrap_or_default();
            return Err(format!("the relay pod cannot start: {reason} {msg}").trim().to_string());
        }
    }
    if let Some(t) = status.and_then(|s| s.pointer("/state/terminated")) {
        let reason = t.get("reason").and_then(Json::as_str).unwrap_or("terminated");
        return Err(format!("the relay exited: {reason}"));
    }
    Ok(phase == "Running" && status.and_then(|s| s.get("ready")).and_then(Json::as_bool) == Some(true))
}

/// A relay pod of `owner` that a sweep deletes: another run's, or one that ended.
pub fn stale(pod: &Json, owner: &str, run: &str) -> bool {
    let label = |k: &str| pod.pointer("/metadata/labels").and_then(|l| l.get(k)).and_then(Json::as_str);
    if label(MANAGED_BY) != Some("kns") || label(RELAY_LABEL) != Some(owner) {
        return false;
    }
    let phase = pod.pointer("/status/phase").and_then(Json::as_str).unwrap_or_default();
    label(RUN_LABEL) != Some(run) || matches!(phase, "Failed" | "Succeeded")
}

// ───────────────────────── streams ─────────────────────────

/// A byte stream to the target.
pub trait Io: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Io for T {}

pub type BoxIo = Box<dyn Io>;

/// A port-forward stream that ends its port-forward when dropped.
struct Forwarded<S> {
    inner: S,
    _close: DropGuard,
}

impl<S: AsyncRead + Unpin> AsyncRead for Forwarded<S> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Forwarded<S> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

/// One port-forward stream to `pod:port` (a server in the cluster, no relay); the forward ends
/// when the stream is dropped or `cancel` is cancelled.
pub async fn forward(sess: &Session, ns: &str, pod: &str, port: u16, cancel: &CancellationToken) -> Result<BoxIo> {
    if cancel.is_cancelled() {
        return Err(BackendError::new(0, "TunnelClosed", "the tunnel is closed"));
    }
    let pods: Api<Pod> = Api::namespaced(sess.client.clone(), ns);
    let mut fwd = timeout(CONNECT_TIMEOUT, pods.portforward(pod, &[port])).await.map_err(|_| BackendError::new(0, "Network", format!("the port-forward to {pod} timed out")))??;
    let stream = fwd.take_stream(port).ok_or_else(|| BackendError::internal("port-forward stream missing"))?;
    let close = cancel.child_token();
    let ends = close.clone();
    tokio::spawn(async move {
        ends.cancelled().await;
        fwd.abort();
    });
    Ok(Box::new(Forwarded { inner: stream, _close: close.drop_guard() }))
}

// ───────────────────────── tunnel ─────────────────────────

struct Inner {
    host: String,
    port: u16,
    /// (session, namespace, pod) of a relay
    relay: Option<(Arc<Session>, String, String)>,
    cancel: CancellationToken,
}

impl Inner {
    async fn stream(&self) -> Result<BoxIo> {
        if self.cancel.is_cancelled() {
            return Err(BackendError::new(0, "TunnelClosed", "the tunnel is closed"));
        }
        match &self.relay {
            None => {
                let tcp = timeout(CONNECT_TIMEOUT, TcpStream::connect((self.host.as_str(), self.port)))
                    .await
                    .map_err(|_| BackendError::new(0, "Network", format!("connecting to {}:{} timed out", self.host, self.port)))?
                    .map_err(|e| BackendError::new(0, "Network", format!("{}:{}: {e}", self.host, self.port)))?;
                let _ = tcp.set_nodelay(true);
                Ok(Box::new(tcp))
            }
            Some((sess, ns, pod)) => {
                let pods: Api<Pod> = Api::namespaced(sess.client.clone(), ns);
                let mut fwd = timeout(CONNECT_TIMEOUT, pods.portforward(pod, &[RELAY_PORT]))
                    .await
                    .map_err(|_| BackendError::new(0, "Network", "the port-forward to the relay timed out"))??;
                let stream = fwd.take_stream(RELAY_PORT).ok_or_else(|| BackendError::internal("port-forward stream missing"))?;
                // the forward ends with the stream or the tunnel, whichever goes first
                let close = self.cancel.child_token();
                let ends = close.clone();
                tokio::spawn(async move {
                    ends.cancelled().await;
                    fwd.abort();
                });
                Ok(Box::new(Forwarded { inner: stream, _close: close.drop_guard() }))
            }
        }
    }
}

/// A way to the target that lives until its token is cancelled or it is dropped.
pub struct Tunnel {
    inner: Arc<Inner>,
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        self.inner.cancel.cancel();
    }
}

impl Tunnel {
    /// Opens a tunnel to `host:port` in `context`. Relay mode creates the relay pod and waits until
    /// it runs (refused in a read-only context: 403 `ReadOnly`); the pod is deleted when `cancel`
    /// (or a child token the tunnel makes of it) is cancelled or the tunnel is dropped.
    pub async fn open(state: &AppState, context: &str, mode: Mode, host: &str, port: u16, cancel: &CancellationToken) -> Result<Tunnel> {
        let host = check_target(host, port)?;
        let cancel = cancel.child_token();
        let relay = match mode {
            Mode::Direct => None,
            Mode::Relay { namespace } => {
                if !valid_namespace(&namespace) {
                    return Err(BackendError::invalid("not a namespace name"));
                }
                if ctxflags::effective(state, context)?.read_only {
                    return Err(BackendError::new(
                        403,
                        "ReadOnly",
                        format!("context \"{context}\" is read-only in kns settings: kns does not start a relay pod there; connect directly instead"),
                    ));
                }
                let sess = state.session(context).await?;
                let pod = start_relay(&sess, &namespace, &host, port, &cancel).await?;
                Some((sess, namespace, pod))
            }
        };
        Ok(Tunnel { inner: Arc::new(Inner { host, port, relay, cancel }) })
    }

    /// A new connection to the target (one port-forward stream through the relay, or a TCP
    /// connection); it ends at the latest when the tunnel closes.
    pub async fn stream(&self) -> Result<BoxIo> {
        self.inner.stream().await
    }

    /// A loopback listener (`127.0.0.1:<ephemeral>`) that pipes every accepted connection through
    /// its own [`Tunnel::stream`], until the tunnel closes.
    pub async fn listen(&self) -> Result<SocketAddr> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(|e| BackendError::internal(e.to_string()))?;
        let addr = listener.local_addr().map_err(|e| BackendError::internal(e.to_string()))?;
        let inner = self.inner.clone();
        tokio::spawn(async move {
            loop {
                let accepted = tokio::select! {
                    r = listener.accept() => r,
                    _ = inner.cancel.cancelled() => return,
                };
                let Ok((mut tcp, _)) = accepted else { continue };
                let _ = tcp.set_nodelay(true);
                let inner = inner.clone();
                tokio::spawn(async move {
                    let Ok(mut stream) = inner.stream().await else { return };
                    tokio::select! {
                        _ = copy_bidirectional(&mut tcp, &mut stream) => {}
                        _ = inner.cancel.cancelled() => {}
                    }
                });
            }
        });
        Ok(addr)
    }

    /// The token whose cancellation closes the tunnel (and deletes its relay).
    pub fn token(&self) -> CancellationToken {
        self.inner.cancel.clone()
    }

    pub fn close(&self) {
        self.inner.cancel.cancel();
    }

    pub fn is_closed(&self) -> bool {
        self.inner.cancel.is_cancelled()
    }

    /// The target (host lowercase, no brackets).
    pub fn target(&self) -> (&str, u16) {
        (&self.inner.host, self.inner.port)
    }

    /// (namespace, pod) of the relay, in relay mode.
    pub fn relay(&self) -> Option<(&str, &str)> {
        self.inner.relay.as_ref().map(|(_, ns, pod)| (ns.as_str(), pod.as_str()))
    }

    /// The relay's last log lines (socat reports a refused or unresolvable target there).
    pub async fn relay_log(&self) -> Option<String> {
        let (sess, ns, pod) = self.inner.relay.as_ref()?;
        let pods: Api<Pod> = Api::namespaced(sess.client.clone(), ns);
        let params = LogParams { tail_lines: Some(20), ..Default::default() };
        let log = timeout(CONNECT_TIMEOUT, pods.logs(pod, &params)).await.ok()?.ok()?;
        let log = crate::redact::clean_untrusted(log.trim(), 2000);
        (!log.is_empty()).then_some(log)
    }
}

async fn delete_pod(pods: &Api<Pod>, name: &str) {
    let params = DeleteParams { grace_period_seconds: Some(0), ..Default::default() };
    let _ = timeout(DELETE_TIMEOUT, pods.delete(name, &params)).await;
}

/// The relays this run created and has not deleted yet, by `namespace/name`: deleted on quit.
fn live() -> &'static Mutex<HashMap<String, Api<Pod>>> {
    static LIVE: OnceLock<Mutex<HashMap<String, Api<Pod>>>> = OnceLock::new();
    LIVE.get_or_init(Default::default)
}

/// Deletes the relays still running (kns quits); waits a few seconds at most.
pub fn cleanup() {
    let pods: Vec<(String, Api<Pod>)> = lock(live()).drain().collect();
    if pods.is_empty() {
        return;
    }
    tauri::async_runtime::block_on(async move {
        let all = pods.iter().map(|(key, api)| delete_pod(api, key.rsplit('/').next().unwrap_or_default()));
        let _ = timeout(Duration::from_secs(5), futures::future::join_all(all)).await;
    });
}

/// Deletes the relays of this machine's user in `ns` that another run left or that ended; best effort.
pub async fn sweep(sess: &Session, ns: &str) -> usize {
    let pods: Api<Pod> = Api::namespaced(sess.client.clone(), ns);
    let owner = owner_id();
    let lp = ListParams::default().labels(&format!("{MANAGED_BY}=kns,{RELAY_LABEL}={owner}"));
    let Ok(Ok(list)) = timeout(CONNECT_TIMEOUT, pods.list(&lp)).await else { return 0 };
    let run = run_id();
    let mut n = 0;
    for p in list.items {
        let Ok(v) = serde_json::to_value(&p) else { continue };
        if stale(&v, &owner, &run)
            && let Some(name) = p.metadata.name.as_deref()
        {
            delete_pod(&pods, name).await;
            n += 1;
        }
    }
    n
}

/// Creates a relay to `host:port` in `ns`, waits until it runs and arranges its deletion on
/// `cancel` (also cancelled when this future is dropped before the relay runs).
async fn start_relay(sess: &Arc<Session>, ns: &str, host: &str, port: u16, cancel: &CancellationToken) -> Result<String> {
    sweep(sess, ns).await;
    let pods: Api<Pod> = Api::namespaced(sess.client.clone(), ns);
    let name = format!("kns-relay-{}", suffix());
    let spec: Pod = serde_json::from_value(relay_pod(&name, ns, host, port, &owner_id(), &run_id()))?;
    // deleted when the tunnel closes, from here on (a create that timed out may still have happened)
    let key = format!("{ns}/{name}");
    lock(live()).insert(key.clone(), pods.clone());
    let (pods2, name2, cancel2, key2) = (pods.clone(), name.clone(), cancel.clone(), key.clone());
    tokio::spawn(async move {
        cancel2.cancelled().await;
        if lock(live()).remove(&key2).is_some() {
            delete_pod(&pods2, &name2).await;
        }
    });
    let starting = cancel.clone().drop_guard();
    let created = timeout(CONNECT_TIMEOUT, pods.create(&PostParams::default(), &spec)).await.map_err(|_| BackendError::new(0, "Network", "creating the relay pod timed out"))?;
    created.map_err(|e| {
        // not created: nothing to delete (a name taken by another pod stays)
        lock(live()).remove(&key);
        let e = BackendError::from(e);
        BackendError::new(e.code, e.reason, format!("kns could not create a relay pod in namespace {ns}: {}", e.message))
    })?;
    let started = tokio::time::Instant::now();
    loop {
        if cancel.is_cancelled() {
            return Err(BackendError::new(0, "TunnelClosed", "cancelled while the relay started"));
        }
        let state = match timeout(CONNECT_TIMEOUT, pods.get(&name)).await {
            Ok(Ok(p)) => relay_state(&serde_json::to_value(&p)?),
            Ok(Err(e)) => Err(BackendError::from(e).message),
            Err(_) => Ok(false),
        };
        match state {
            Ok(true) => {
                starting.disarm();
                return Ok(name);
            }
            Ok(false) if started.elapsed() < RELAY_START => sleep(Duration::from_millis(500)).await,
            Ok(false) => return Err(BackendError::new(0, "RelayStart", format!("the relay pod {name} in {ns} did not start within {} s", RELAY_START.as_secs()))),
            Err(why) => return Err(BackendError::new(0, "RelayStart", crate::redact::clean_untrusted(&why, 500))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn targets_are_checked() {
        assert_eq!(check_target("Orders.Cluster-x.eu-west-1.rds.amazonaws.com.", 5432).unwrap(), "orders.cluster-x.eu-west-1.rds.amazonaws.com");
        assert_eq!(check_target("[2001:db8::1]", 5432).unwrap(), "2001:db8::1");
        assert_eq!(check_target("10.0.0.7", 3306).unwrap(), "10.0.0.7");
        for bad in ["", "a b", "x,fork", "x:1,exec", "host:5432", "-h", "a/b", "$(id)", "a;b", "exec:sh"] {
            assert!(check_target(bad, 5432).is_err(), "{bad}");
        }
        assert!(check_target("db", 0).is_err());
    }

    #[test]
    fn socat_addresses() {
        assert_eq!(socat_target("db.example.com", 5432), "TCP:db.example.com:5432,connect-timeout=10");
        assert_eq!(socat_target("10.1.2.3", 3306), "TCP4:10.1.2.3:3306,connect-timeout=10");
        assert_eq!(socat_target("2001:db8::1", 443), "TCP6:[2001:db8::1]:443,connect-timeout=10");
    }

    #[test]
    fn pod_is_hardened() {
        let p = relay_pod("kns-relay-ab12c", "shop", "x.cluster-a.eu-west-1.rds.amazonaws.com", 5432, "owner1", "run1");
        let spec = &p["spec"];
        let c = &spec["containers"][0];
        assert_eq!(c["image"], RELAY_IMAGE);
        assert_eq!(c["args"], json!(["TCP-LISTEN:8000,fork,reuseaddr", "TCP:x.cluster-a.eu-west-1.rds.amazonaws.com:5432,connect-timeout=10"]));
        assert!(c.get("command").is_none());
        assert_eq!(spec["securityContext"]["runAsNonRoot"], true);
        assert_eq!(spec["securityContext"]["seccompProfile"]["type"], "RuntimeDefault");
        assert_eq!(c["securityContext"]["capabilities"]["drop"], json!(["ALL"]));
        assert_eq!(c["securityContext"]["readOnlyRootFilesystem"], true);
        assert_eq!(c["securityContext"]["allowPrivilegeEscalation"], false);
        assert_eq!(spec["automountServiceAccountToken"], false);
        assert_eq!(spec["activeDeadlineSeconds"], 8 * 3600);
        assert_eq!(spec["restartPolicy"], "Never");
        assert!(c["resources"]["limits"]["memory"].is_string());
        let labels = &p["metadata"]["labels"];
        assert_eq!((labels[MANAGED_BY].as_str(), labels[RELAY_LABEL].as_str(), labels[RUN_LABEL].as_str()), (Some("kns"), Some("owner1"), Some("run1")));
        assert_eq!(p["metadata"]["annotations"][TARGET_ANNOTATION], "x.cluster-a.eu-west-1.rds.amazonaws.com:5432");
        // it is a valid Pod
        let pod: Pod = serde_json::from_value(p).unwrap();
        assert_eq!(pod.metadata.namespace.as_deref(), Some("shop"));
        let p6 = relay_pod("n", "ns", "2001:db8::1", 443, "o", "r");
        assert_eq!(p6["metadata"]["annotations"][TARGET_ANNOTATION], "[2001:db8::1]:443");
    }

    #[test]
    fn ids() {
        assert_eq!(owner_id(), owner_id());
        assert_eq!(owner_id().len(), 12);
        assert_eq!(run_id(), run_id());
        assert_eq!(run_id().len(), 10);
        assert!(run_id().chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()));
        assert!(valid_namespace("shop-prod") && !valid_namespace("Shop") && !valid_namespace("") && !valid_namespace("a/b"));
    }

    #[test]
    fn relay_states() {
        let pod = |status: Json| json!({ "status": status });
        assert_eq!(relay_state(&pod(json!({ "phase": "Pending" }))), Ok(false));
        assert_eq!(relay_state(&pod(json!({ "phase": "Running", "containerStatuses": [{ "ready": true, "state": { "running": {} } }] }))), Ok(true));
        assert_eq!(relay_state(&pod(json!({ "phase": "Running", "containerStatuses": [{ "ready": false, "state": { "running": {} } }] }))), Ok(false));
        assert!(relay_state(&pod(json!({ "phase": "Pending", "containerStatuses": [{ "state": { "waiting": { "reason": "ImagePullBackOff", "message": "denied" } } }] }))).unwrap_err().contains("ImagePullBackOff"));
        assert!(relay_state(&pod(json!({ "phase": "Failed", "message": "deadline" }))).unwrap_err().contains("deadline"));
        assert!(relay_state(&pod(json!({ "phase": "Running", "containerStatuses": [{ "state": { "terminated": { "reason": "Error" } } }] }))).is_err());
    }

    #[test]
    fn stale_relays() {
        let pod = |owner: &str, run: &str, phase: &str| json!({ "metadata": { "labels": { MANAGED_BY: "kns", RELAY_LABEL: owner, RUN_LABEL: run } }, "status": { "phase": phase } });
        assert!(stale(&pod("me", "old", "Running"), "me", "now"));
        assert!(!stale(&pod("me", "now", "Running"), "me", "now"));
        assert!(stale(&pod("me", "now", "Failed"), "me", "now"));
        assert!(!stale(&pod("someone", "old", "Running"), "me", "now"));
        assert!(!stale(&json!({ "metadata": { "labels": { RELAY_LABEL: "me" } } }), "me", "now"));
    }

    #[tokio::test]
    async fn read_only_context_refuses_a_relay() {
        let state = AppState::default();
        ctxflags::set(&state, Some(HashMap::from([("prod".to_string(), ctxflags::CtxFlags { protected: false, read_only: true })])));
        let token = CancellationToken::new();
        let err = Tunnel::open(&state, "prod", Mode::Relay { namespace: "shop".into() }, "db.example.com", 5432, &token).await.err().unwrap();
        assert_eq!((err.code, err.reason.as_str()), (403, "ReadOnly"));
        // a bad target is refused before anything else
        let err = Tunnel::open(&state, "prod", Mode::Relay { namespace: "shop".into() }, "x,fork", 5432, &token).await.err().unwrap();
        assert_eq!(err.reason, "Invalid");
        let err = Tunnel::open(&state, "prod", Mode::Relay { namespace: "../x".into() }, "db", 5432, &token).await.err().unwrap();
        assert_eq!(err.reason, "Invalid");
    }

    #[tokio::test]
    async fn direct_tunnel_and_listener() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        // an echo server stands in for the target
        let echo = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = echo.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = echo.accept().await {
                tokio::spawn(async move {
                    let (mut r, mut w) = s.split();
                    let _ = tokio::io::copy(&mut r, &mut w).await;
                });
            }
        });
        let state = AppState::default();
        let token = CancellationToken::new();
        let t = Tunnel::open(&state, "any", Mode::Direct, "127.0.0.1", port, &token).await.unwrap();
        assert_eq!(t.target(), ("127.0.0.1", port));
        assert_eq!(t.relay(), None);
        let mut s = t.stream().await.unwrap();
        s.write_all(b"ping").await.unwrap();
        let mut buf = [0u8; 4];
        s.read_exact(&mut buf).await.unwrap();
        assert_eq!(&buf, b"ping");
        // through the loopback listener, twice
        let addr = t.listen().await.unwrap();
        for _ in 0..2 {
            let mut c = TcpStream::connect(addr).await.unwrap();
            c.write_all(b"pong").await.unwrap();
            c.read_exact(&mut buf).await.unwrap();
            assert_eq!(&buf, b"pong");
        }
        // the parent's token closes it
        token.cancel();
        assert!(t.is_closed());
        assert_eq!(t.stream().await.err().unwrap().reason, "TunnelClosed");
        // dropping a tunnel closes its child token
        let token = CancellationToken::new();
        let t = Tunnel::open(&state, "any", Mode::Direct, "127.0.0.1", port, &token).await.unwrap();
        let child = t.token();
        drop(t);
        assert!(child.is_cancelled() && !token.is_cancelled());
    }
}
