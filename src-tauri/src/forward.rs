//! `start_forward` / `list_forwards` / `stop_forward`: local TCP listeners tunnelled to a pod port.
//!
//! Forwards outlive any one view, so they are not streams: they live in `AppState::forwards`.
use std::{
    future::Future,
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
use tokio::{
    io::copy_bidirectional,
    net::{TcpListener, TcpStream},
    task::{JoinHandle, JoinSet},
    time::{sleep, timeout},
};
use tokio_util::sync::CancellationToken;

use crate::{
    ipc::{BackendError, Forward, ForwardQuery, ForwardStatus, Gvr, Result},
    session::{api_path, timed},
    state::{AppState, lock},
};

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

/// Binds the local port and starts accepting. Bind failures are returned (`AddrInUse`, ...).
pub async fn start_forward(state: &AppState, query: ForwardQuery) -> Result<Forward> {
    let session = state.session(&query.context).await?;
    // A typo in the pod name should fail here, not on the first connection.
    session.get(&api_path(&Gvr::new("", "v1", "pods"), Some(&query.namespace), Some(&query.pod))).await?;

    let address = query.address.filter(|a| !a.is_empty()).unwrap_or_else(|| "127.0.0.1".into());
    let listener = TcpListener::bind((address.as_str(), query.local_port.unwrap_or(0))).await?;
    let local_port = listener.local_addr()?.port();

    let shared = Arc::new(Shared::default());
    let cancel = CancellationToken::new();
    let target = Target {
        pods: Api::namespaced(session.client.clone(), &query.namespace),
        pod: query.pod.clone(),
        port: query.remote_port,
        shared: shared.clone(),
    };
    let task = tokio::spawn(accept_loop(listener, target, cancel.clone()));
    let info = Forward {
        id: state.next_id("f"),
        context: query.context,
        namespace: query.namespace,
        pod: query.pod,
        remote_port: query.remote_port,
        local_port,
        address,
        connections: 0,
        status: ForwardStatus::Active,
        message: None,
    };
    state.forwards().insert(info.id.clone(), ForwardEntry { info: info.clone(), shared, cancel, task });
    Ok(info)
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
        if timeout(Duration::from_secs(5), entry.task).await.is_err() {
            return Err(BackendError::internal(format!("forward {id} did not stop in time")));
        }
    }
    Ok(())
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
    use super::AppState;
    use crate::ipc::{Forward, ForwardQuery, Result};

    #[tauri::command]
    pub async fn start_forward(state: tauri::State<'_, AppState>, query: ForwardQuery) -> Result<Forward> {
        super::start_forward(&state, query).await
    }

    #[tauri::command]
    pub async fn list_forwards(state: tauri::State<'_, AppState>) -> Result<Vec<Forward>> {
        super::list_forwards(&state).await
    }

    #[tauri::command]
    pub async fn stop_forward(state: tauri::State<'_, AppState>, id: String) -> Result<()> {
        super::stop_forward(&state, &id).await
    }
}
