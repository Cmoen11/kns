//! `start_forward` / `list_forwards` / `stop_forward`: local TCP listeners tunnelled to a pod port.
//!
//! Forwards outlive any one view, so they are not streams: they live in `AppState::forwards`.
//!
//! Query shape (docs/plan-features.md §2.4): the v2 `ForwardQuery` (target, `PortRef`, `pin`,
//! owner via proposals) is accepted next to the legacy wire shape the current UI sends
//! (`{context, namespace, pod, remotePort, localPort?, address?}`), through `ForwardQueryWire`.
//! A1 implements pod targets; Service/workload targets, named ports and `open_forward` are B-fwd's.
use std::{
    future::Future,
    io,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    pin::pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU32, Ordering},
    },
    time::Duration,
};

use futures::FutureExt;
use k8s_openapi::api::core::v1::Pod;
use kube::api::Api;
use serde::Deserialize;
use socket2::{Domain, Protocol, Socket, Type};
use tokio::{
    io::copy_bidirectional,
    net::{TcpListener, TcpStream},
    task::{JoinHandle, JoinSet},
    time::{sleep, timeout},
};
use tokio_util::sync::CancellationToken;

use crate::{
    events,
    ipc::{BackendError, BackendEvent, Forward, ForwardOwner, ForwardStatus, ForwardTarget, Gvr, PortRef, ProposalPayload, Result},
    proposals,
    session::{api_path, timed},
    state::{AppState, lock},
};

/// A non-pinned requested port that is busy moves up to this many ports, then to a free one.
const PORT_FALLBACK: u16 = 20;

/// The v2 forward query (§2.4).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ForwardQuery {
    pub context: String,
    pub target: ForwardTarget,
    pub remote_port: PortRef,
    /// 0 / absent = a free port
    #[serde(default)]
    pub local_port: Option<u16>,
    /// true: fail with `AddrInUse` instead of moving to the next free port
    #[serde(default)]
    pub pin: Option<bool>,
    /// loopback IP literal only: 127.0.0.1 (default), ::1, or 127.x.y.z
    #[serde(default)]
    pub address: Option<String>,
    /// `[A-Za-z0-9 ._-]{1,40}`
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub dev_set: Option<String>,
    /// set when the human executes an agent proposal; Rust gates on it and takes the owner from the ticket
    #[serde(default)]
    pub proposal_id: Option<String>,
}

/// The query the current UI (`PfStartDialog`) sends. Deleted by B-fwd with the TS change.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyForwardQuery {
    pub context: String,
    pub namespace: String,
    pub pod: String,
    pub remote_port: u16,
    #[serde(default)]
    pub local_port: Option<u16>,
    #[serde(default)]
    pub address: Option<String>,
}

/// What `start_forward` accepts on the wire: v2, or the legacy shape converted to a pod target.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(untagged)]
pub enum ForwardQueryWire {
    V2(ForwardQuery),
    Legacy(LegacyForwardQuery),
}

impl From<ForwardQueryWire> for ForwardQuery {
    fn from(wire: ForwardQueryWire) -> Self {
        match wire {
            ForwardQueryWire::V2(q) => q,
            ForwardQueryWire::Legacy(l) => ForwardQuery {
                context: l.context,
                target: ForwardTarget::Pod { namespace: l.namespace, name: l.pod },
                remote_port: PortRef::Number(l.remote_port),
                // today's dialog asks for an exact port and reports AddrInUse: keep that
                pin: Some(l.local_port.is_some_and(|p| p != 0)),
                local_port: l.local_port,
                // the dialog offers "localhost"; it means the loopback address
                address: l.address.map(|a| if a.trim().eq_ignore_ascii_case("localhost") { "127.0.0.1".into() } else { a }),
                label: None,
                dev_set: None,
                proposal_id: None,
            },
        }
    }
}

/// The bind address: an IP literal that is loopback, default 127.0.0.1. Host names (also
/// `localhost`), wildcard and LAN addresses are refused, for humans as well.
pub fn parse_address(address: Option<&str>) -> Result<IpAddr> {
    let text = address.map(str::trim).filter(|a| !a.is_empty());
    let Some(text) = text else { return Ok(IpAddr::V4(Ipv4Addr::LOCALHOST)) };
    let ip: IpAddr = text
        .trim_start_matches('[')
        .trim_end_matches(']')
        .parse()
        .map_err(|_| BackendError::invalid(format!("\"{text}\" is not an IP address; use 127.0.0.1 or ::1")))?;
    if !ip.is_loopback() {
        return Err(BackendError::invalid(format!("{ip} is not a loopback address; forwards bind to 127.0.0.1 or ::1 only")));
    }
    Ok(ip)
}

fn valid_label(label: &str) -> bool {
    (1..=40).contains(&label.len()) && label.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b' ' | b'.' | b'_' | b'-'))
}

/// A socket bound to `addr` without `SO_REUSEADDR`; on Windows with `SO_EXCLUSIVEADDRUSE`, so no
/// other process can bind the same port on a more specific address. Not listening yet.
fn bind_socket(addr: SocketAddr) -> io::Result<Socket> {
    let socket = Socket::new(Domain::for_address(addr), Type::STREAM, Some(Protocol::TCP))?;
    #[cfg(windows)]
    exclusive(&socket)?;
    if addr.is_ipv6() {
        socket.set_only_v6(true)?;
    }
    socket.bind(&addr.into())?;
    Ok(socket)
}

#[cfg(windows)]
fn exclusive(socket: &Socket) -> io::Result<()> {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::{SO_EXCLUSIVEADDRUSE, SOL_SOCKET, setsockopt};
    let on: i32 = 1;
    // SAFETY: a valid socket handle, an option the API defines, and a 4-byte int that outlives the call.
    let rc = unsafe {
        setsockopt(socket.as_raw_socket() as usize, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, (&on as *const i32).cast(), size_of::<i32>() as i32)
    };
    if rc == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
}

/// True when something already holds `port` on the wildcard address of either family, so a
/// local service on `*:port` is never shadowed by a loopback forward. A family the machine does
/// not have counts as free. Only binds (no listen), so no firewall prompt.
fn wildcard_busy(port: u16) -> bool {
    [IpAddr::V4(Ipv4Addr::UNSPECIFIED), IpAddr::V6(Ipv6Addr::UNSPECIFIED)]
        .into_iter()
        .any(|ip| matches!(bind_socket(SocketAddr::new(ip, port)), Err(e) if e.kind() == io::ErrorKind::AddrInUse))
}

fn listen_on(addr: SocketAddr, probe_wildcard: bool) -> io::Result<std::net::TcpListener> {
    if probe_wildcard && wildcard_busy(addr.port()) {
        return Err(io::Error::new(io::ErrorKind::AddrInUse, format!("port {} is in use", addr.port())));
    }
    let socket = bind_socket(addr)?;
    socket.listen(1024)?;
    socket.set_nonblocking(true)?;
    Ok(socket.into())
}

/// The listener for a forward: a free port when none was asked for; the asked port when pinned
/// (or `AddrInUse`); otherwise the asked port, the next `PORT_FALLBACK` ports, then a free one.
/// The returned listener's port is the truth.
pub fn choose_listener(address: IpAddr, requested: Option<u16>, pin: bool) -> Result<std::net::TcpListener> {
    let requested = requested.filter(|p| *p != 0);
    let Some(port) = requested else { return Ok(listen_on(SocketAddr::new(address, 0), false)?) };
    if pin {
        return listen_on(SocketAddr::new(address, port), true)
            .map_err(|e| BackendError::new(0, "AddrInUse", format!("local port {port} is not free ({e}); it is pinned")));
    }
    let last = port.saturating_add(PORT_FALLBACK);
    for candidate in port..=last {
        match listen_on(SocketAddr::new(address, candidate), true) {
            Ok(listener) => return Ok(listener),
            Err(e) if e.kind() == io::ErrorKind::AddrInUse || e.kind() == io::ErrorKind::PermissionDenied => continue,
            Err(e) => return Err(e.into()),
        }
    }
    Ok(listen_on(SocketAddr::new(address, 0), false)?)
}

pub struct ForwardEntry {
    /// Static part; `connections`, `status` and `message` are filled in from `shared` when listed.
    info: Forward,
    shared: Arc<Shared>,
    cancel: CancellationToken,
    task: JoinHandle<()>,
}

#[derive(Default)]
struct Shared {
    /// Open client connections.
    connections: AtomicU32,
    /// Why the most recent connection failed, if it did.
    error: Mutex<Option<String>>,
}

impl ForwardEntry {
    fn snapshot(&self) -> Forward {
        let message = lock(&self.shared.error).clone();
        Forward {
            connections: self.shared.connections.load(Ordering::Relaxed),
            status: if message.is_some() { ForwardStatus::Error } else { ForwardStatus::Active },
            message,
            ..self.info.clone()
        }
    }
}

/// Starts a forward owned by `owner` (§2.1 internal API; B-dev and H2 call it). Binds the local
/// port and starts accepting; bind failures are returned (`AddrInUse`, ...).
pub async fn start(state: &AppState, query: ForwardQuery, owner: ForwardOwner) -> Result<Forward> {
    let address = parse_address(query.address.as_deref())?;
    if let Some(label) = &query.label
        && !valid_label(label)
    {
        return Err(BackendError::invalid("a forward label is 1-40 of A-Z a-z 0-9 space . _ -"));
    }
    let ForwardTarget::Pod { namespace, name: pod } = &query.target else {
        return Err(BackendError::not_implemented(&format!("forwarding to a {} (B-fwd)", query.target.kind())));
    };
    let PortRef::Number(remote_port) = query.remote_port else {
        return Err(BackendError::not_implemented("named ports (B-fwd)"));
    };
    let session = state.session(&query.context).await?;
    // A typo in the pod name should fail here, not on the first connection.
    session.get(&api_path(&Gvr::new("", "v1", "pods"), Some(namespace), Some(pod))).await?;

    let listener = TcpListener::from_std(choose_listener(address, query.local_port, query.pin.unwrap_or(false))?)?;
    let local_port = listener.local_addr()?.port();

    let shared = Arc::new(Shared::default());
    let cancel = CancellationToken::new();
    let target = Target {
        pods: Api::namespaced(session.client.clone(), namespace),
        pod: pod.clone(),
        port: remote_port,
        shared: shared.clone(),
    };
    let task = tokio::spawn(accept_loop(listener, target, cancel.clone()));
    let requested_by = match &owner {
        ForwardOwner::Agent { client, .. } => Some(client.clone()),
        ForwardOwner::User => None,
    };
    let info = Forward {
        id: state.next_id("f"),
        context: query.context.clone(),
        pod: pod.clone(),
        namespace: namespace.clone(),
        resolved_pod: Some(pod.clone()),
        target: query.target.clone(),
        remote_port: query.remote_port.clone(),
        resolved_port: Some(remote_port),
        local_port,
        address: address.to_string(),
        connections: 0,
        status: ForwardStatus::Active,
        message: None,
        dev_set: query.dev_set.clone(),
        owner,
        requested_by,
        started_at: jiff::Timestamp::now().as_millisecond(),
    };
    state.forwards().insert(info.id.clone(), ForwardEntry { info: info.clone(), shared, cancel, task });
    events::emit(state, BackendEvent::Forwards);
    Ok(info)
}

/// The `start_forward` command: a human start, or step "forward" of an approved proposal (owner
/// from the gate ticket, the request must match the approved payload).
pub async fn start_forward(state: &AppState, query: ForwardQuery) -> Result<Forward> {
    let Some(id) = query.proposal_id.clone() else { return start(state, query, ForwardOwner::User).await };
    let ticket = proposals::gate(state, &id, "forward")?;
    let matches = matches!(&ticket.payload, ProposalPayload::Forward { context, target, remote_port, local_port }
        if *context == query.context && *target == query.target && *remote_port == query.remote_port
            && local_port.is_none_or(|p| query.local_port == Some(p)));
    if !matches {
        let error = BackendError::invalid(format!("the forward does not match proposal {id}"));
        let _ = proposals::finish_step(state, &ticket, Err(error.clone()));
        return Err(error);
    }
    let started = start(state, query, ticket.owner()).await;
    let outcome = started
        .as_ref()
        .map(|f| serde_json::json!({ "localPort": f.local_port, "address": f.address }))
        .map_err(Clone::clone);
    proposals::finish_step(state, &ticket, outcome)?;
    started
}

/// All forwards, oldest first.
pub async fn list_forwards(state: &AppState) -> Result<Vec<Forward>> {
    let mut forwards: Vec<Forward> = state.forwards().values().map(ForwardEntry::snapshot).collect();
    forwards.sort_by(|a, b| (a.id.len(), &a.id).cmp(&(b.id.len(), &b.id)));
    Ok(forwards)
}

/// Closes the listener and every open connection; the port is free when this returns.
/// An unknown id is not an error (the forward is gone either way).
pub async fn stop_forward(state: &AppState, id: &str) -> Result<()> {
    let entry = state.forwards().remove(id);
    if let Some(entry) = entry {
        entry.cancel.cancel();
        events::emit(state, BackendEvent::Forwards);
        if timeout(Duration::from_secs(5), entry.task).await.is_err() {
            return Err(BackendError::internal(format!("forward {id} did not stop in time")));
        }
    }
    Ok(())
}

/// Stops every forward still owned by the agent `client` (revocation, policy lowered to off);
/// forwards the human took over are left alone. Returns how many were stopped.
pub async fn stop_by_owner(state: &AppState, client: &str) -> Result<usize> {
    let ids: Vec<String> = state
        .forwards()
        .iter()
        .filter(|(_, e)| matches!(&e.info.owner, ForwardOwner::Agent { client: c, .. } if c == client))
        .map(|(id, _)| id.clone())
        .collect();
    for id in &ids {
        stop_forward(state, id).await?;
    }
    Ok(ids.len())
}

#[derive(Clone)]
struct Target {
    pods: Api<Pod>,
    pod: String,
    port: u16,
    shared: Arc<Shared>,
}

async fn accept_loop(listener: TcpListener, target: Target, cancel: CancellationToken) {
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            _ = cancel.cancelled() => break,
            // Reap finished connections so the set does not grow.
            Some(_) = connections.join_next(), if !connections.is_empty() => {}
            accepted = listener.accept() => match accepted {
                Ok((tcp, _)) => {
                    let _ = tcp.set_nodelay(true);
                    target.shared.connections.fetch_add(1, Ordering::Relaxed);
                    connections.spawn(connection(tcp, target.clone()));
                }
                // Per-connection failures (aborted handshake, out of descriptors): keep listening.
                Err(e) => {
                    *lock(&target.shared.error) = Some(format!("accept: {e}"));
                    tokio::select! {
                        _ = cancel.cancelled() => break,
                        _ = sleep(Duration::from_millis(100)) => {}
                    }
                }
            },
        }
    }
    drop(listener);
    connections.shutdown().await;
}

/// Decrements the connection count on every way out of a connection, abort included.
struct Open(Arc<Shared>);

impl Drop for Open {
    fn drop(&mut self) {
        self.0.connections.fetch_sub(1, Ordering::Relaxed);
    }
}

/// One client connection: its own port-forward stream to the pod, copied both ways.
async fn connection(mut tcp: TcpStream, target: Target) {
    let _open = Open(target.shared.clone());
    let outcome = async {
        let mut forwarder = timed(target.pods.portforward(&target.pod, &[target.port])).await?;
        let mut stream = forwarder
            .take_stream(target.port)
            .ok_or_else(|| BackendError::internal("port-forward stream missing"))?;
        // The kubelet reports e.g. "connection refused" on the port's error channel.
        // Fused: once resolved it stays pending, so it can be polled again after the copy.
        let mut port_error = pin!(flatten(forwarder.take_error(target.port)).fuse());
        let message = tokio::select! {
            // I/O errors here are the client or the pod hanging up; not a fault of the forward.
            // The error message may arrive just after the data stream closed.
            _ = copy_bidirectional(&mut tcp, &mut stream) => {
                timeout(Duration::from_millis(100), &mut port_error).await.ok().flatten()
            }
            Some(message) = &mut port_error => Some(message),
        };
        message.map_or(Ok(()), |m| Err(BackendError::new(0, "PortForward", m)))
    }
    .await;
    *lock(&target.shared.error) = outcome.err().map(|e| e.message);
}

async fn flatten(error: Option<impl Future<Output = Option<String>>>) -> Option<String> {
    match error {
        Some(e) => e.await,
        None => None,
    }
}

pub mod cmd {
    use super::{AppState, ForwardQueryWire};
    use crate::ipc::{BackendError, Forward, ForwardTarget, ForwardTargetInfo, Result};

    #[tauri::command]
    pub async fn start_forward(state: tauri::State<'_, AppState>, query: ForwardQueryWire) -> Result<Forward> {
        super::start_forward(&state, query.into()).await
    }

    #[tauri::command]
    pub async fn list_forwards(state: tauri::State<'_, AppState>) -> Result<Vec<Forward>> {
        super::list_forwards(&state).await
    }

    #[tauri::command]
    pub async fn stop_forward(state: tauri::State<'_, AppState>, id: String) -> Result<()> {
        super::stop_forward(&state, &id).await
    }

    /// B-fwd: Service -> EndpointSlice -> ready pod; workload -> selector -> ready pod.
    #[tauri::command]
    #[allow(unused_variables)]
    pub async fn resolve_forward_target(state: tauri::State<'_, AppState>, context: String, target: ForwardTarget) -> Result<ForwardTargetInfo> {
        Err(BackendError::not_implemented("resolve_forward_target"))
    }

    /// B-fwd: Rust builds `http://<address>:<localPort>/` from its own record and opens it with
    /// tauri-plugin-opener (the webview has no opener permission).
    #[tauri::command]
    #[allow(unused_variables)]
    pub async fn open_forward(state: tauri::State<'_, AppState>, id: String) -> Result<()> {
        Err(BackendError::not_implemented("open_forward"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wire(json: serde_json::Value) -> ForwardQuery {
        serde_json::from_value::<ForwardQueryWire>(json).expect("decodes").into()
    }

    #[test]
    fn legacy_wire_shape_becomes_a_pod_target() {
        let q = wire(serde_json::json!({
            "context": "default", "namespace": "web", "pod": "web-1", "remotePort": 8080, "localPort": 18080, "address": "127.0.0.1"
        }));
        assert_eq!(q.target, ForwardTarget::Pod { namespace: "web".into(), name: "web-1".into() });
        assert_eq!(q.remote_port, PortRef::Number(8080));
        assert_eq!((q.local_port, q.pin), (Some(18080), Some(true)), "an explicit port stays exact, as today");
        let free = wire(serde_json::json!({ "context": "c", "namespace": "n", "pod": "p", "remotePort": 80 }));
        assert_eq!((free.local_port, free.pin, free.address), (None, Some(false), None));
        let localhost = wire(serde_json::json!({ "context": "c", "namespace": "n", "pod": "p", "remotePort": 80, "address": "localhost" }));
        assert_eq!(localhost.address.as_deref(), Some("127.0.0.1"));
    }

    #[test]
    fn v2_wire_shape() {
        let q = wire(serde_json::json!({
            "context": "default",
            "target": { "kind": "service", "namespace": "kafka", "name": "kafka" },
            "remotePort": "local", "localPort": 9094, "pin": true, "label": "kafka", "proposalId": "p1"
        }));
        assert_eq!(q.target, ForwardTarget::Service { namespace: "kafka".into(), name: "kafka".into() });
        assert_eq!(q.remote_port, PortRef::Name("local".into()));
        assert_eq!((q.pin, q.proposal_id.as_deref()), (Some(true), Some("p1")));
        let bad = serde_json::json!({ "context": "c", "target": { "kind": "node", "name": "x" }, "remotePort": 1 });
        assert!(serde_json::from_value::<ForwardQueryWire>(bad).is_err());
    }

    #[test]
    fn loopback_parsing() {
        for ok in ["127.0.0.1", "::1", "[::1]", "127.1.2.3", " 127.0.0.1 "] {
            assert!(parse_address(Some(ok)).is_ok(), "{ok}");
        }
        assert_eq!(parse_address(None).unwrap(), IpAddr::V4(Ipv4Addr::LOCALHOST));
        assert_eq!(parse_address(Some("")).unwrap(), IpAddr::V4(Ipv4Addr::LOCALHOST));
        for bad in ["0.0.0.0", "localhost", "10.0.0.1", "::", "192.168.1.5", "example.com", "127.0.0.1:80"] {
            assert_eq!(parse_address(Some(bad)).unwrap_err().reason, "Invalid", "{bad}");
        }
    }

    #[test]
    fn labels() {
        assert!(valid_label("kafka ui_1.x-y"));
        for bad in ["", "a/b", "x\u{202E}", &"a".repeat(41)] {
            assert!(!valid_label(bad), "{bad}");
        }
    }

    #[test]
    fn free_port_and_pinned_port() {
        let lo = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let free = choose_listener(lo, None, false).unwrap();
        let port = free.local_addr().unwrap().port();
        assert_ne!(port, 0);
        let err = choose_listener(lo, Some(port), true).unwrap_err();
        assert_eq!(err.reason, "AddrInUse", "a held port is not free when pinned");
        let moved = choose_listener(lo, Some(port), false).unwrap();
        assert_ne!(moved.local_addr().unwrap().port(), port, "unpinned moves on");
    }

    #[test]
    fn a_wildcard_listener_shadows_nothing() {
        // something holding *:p (all interfaces) must make p busy for a loopback forward.
        // Bound, not listening: a wildcard listener in a test would raise a firewall prompt.
        let blocker = bind_socket(SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0)).unwrap();
        let port = blocker.local_addr().unwrap().as_socket().unwrap().port();
        assert!(wildcard_busy(port));
        assert_eq!(choose_listener(IpAddr::V4(Ipv4Addr::LOCALHOST), Some(port), true).unwrap_err().reason, "AddrInUse");
    }
}
