//! Process-wide state: one session per context and the registry of running streams.
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use tokio::sync::OnceCell;
use tokio_util::sync::CancellationToken;

use crate::{
    exec::ExecHandle,
    forward::ForwardEntry,
    ipc::{BackendError, Result},
    session::Session,
};

/// Upper bound for building a session. Generous: an exec credential plugin may wait for a browser login.
const BUILD_TIMEOUT: Duration = Duration::from_secs(300);

/// Build result of one context, shared by every caller that asked while it was being built.
type SessionCell = Arc<OnceCell<Result<Arc<Session>>>>;

#[derive(Clone, Default)]
pub struct AppState(Arc<Inner>);

#[derive(Default)]
struct Inner {
    sessions: Mutex<HashMap<String, SessionCell>>,
    streams: Mutex<HashMap<String, CancellationToken>>,
    /// Input side of running exec sessions, keyed by their stream id.
    execs: Mutex<HashMap<String, ExecHandle>>,
    forwards: Mutex<HashMap<String, ForwardEntry>>,
    next_id: AtomicU64,
}

/// Locks a std mutex, recovering the data if a holder panicked.
pub fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl AppState {
    /// Session for a context, built from the kubeconfig on first use. Concurrent first calls share
    /// one build (credential plugins run once); a failed build is reported to all of them and
    /// then forgotten, so the next call tries again.
    pub async fn session(&self, context: &str) -> Result<Arc<Session>> {
        let cell = lock(&self.0.sessions).entry(context.to_string()).or_default().clone();
        // Built outside the map lock: a slow credential plugin must not stall the other contexts.
        let built = cell
            .get_or_init(|| async {
                match tokio::time::timeout(BUILD_TIMEOUT, Session::build(context)).await {
                    Ok(session) => session.map(Arc::new),
                    Err(_) => Err(BackendError::config(format!("context \"{context}\": building the client timed out"))),
                }
            })
            .await
            .clone();
        if built.is_err() {
            self.forget(context, |c| Arc::ptr_eq(c, &cell));
        }
        built
    }

    /// Forgets `session` so the next use re-reads the kubeconfig (running streams keep their client).
    /// A newer session of the same context is left alone.
    pub fn drop_session(&self, session: &Arc<Session>) {
        self.forget(&session.context, |c| matches!(c.get(), Some(Ok(s)) if Arc::ptr_eq(s, session)));
    }

    fn forget(&self, context: &str, is_it: impl Fn(&SessionCell) -> bool) {
        let mut sessions = lock(&self.0.sessions);
        if sessions.get(context).is_some_and(is_it) {
            sessions.remove(context);
        }
    }

    /// Unique id for streams, forwards and other handles: `<prefix><n>`.
    pub fn next_id(&self, prefix: &str) -> String {
        format!("{prefix}{}", self.0.next_id.fetch_add(1, Ordering::Relaxed) + 1)
    }

    /// Registers a cancellable stream. The task that runs it must own the returned handle:
    /// dropping it removes the id from the registry.
    pub fn register_stream(&self) -> StreamHandle {
        let id = self.next_id("s");
        let cancel = CancellationToken::new();
        lock(&self.0.streams).insert(id.clone(), cancel.clone());
        StreamHandle { id, cancel, state: self.clone() }
    }

    /// Cancels a table/log/exec stream. Returns false for an unknown (or already finished) id.
    pub fn stop_stream(&self, id: &str) -> bool {
        match lock(&self.0.streams).remove(id) {
            Some(token) => {
                token.cancel();
                true
            }
            None => false,
        }
    }

    /// Cancels every table/log/exec stream and returns how many there were. Called when the page
    /// (re)loads: the old page's channels are gone, but sending to them still "succeeds", so the
    /// streams would never notice. Port-forwards stay; the new page finds them with `list_forwards`.
    pub fn stop_all_streams(&self) -> usize {
        let streams = std::mem::take(&mut *lock(&self.0.streams));
        streams.values().for_each(CancellationToken::cancel);
        streams.len()
    }

    pub fn stream_count(&self) -> usize {
        lock(&self.0.streams).len()
    }

    pub(crate) fn execs(&self) -> MutexGuard<'_, HashMap<String, ExecHandle>> {
        lock(&self.0.execs)
    }

    pub(crate) fn forwards(&self) -> MutexGuard<'_, HashMap<String, ForwardEntry>> {
        lock(&self.0.forwards)
    }
}

/// A registered stream: its id and the token `stop_stream` cancels.
pub struct StreamHandle {
    pub id: String,
    pub cancel: CancellationToken,
    state: AppState,
}

impl Drop for StreamHandle {
    fn drop(&mut self) {
        self.cancel.cancel();
        lock(&self.state.0.streams).remove(&self.id);
    }
}

pub mod cmd {
    use super::AppState;
    use crate::ipc::Result;

    #[tauri::command]
    pub fn stop_stream(state: tauri::State<'_, AppState>, id: String) -> Result<()> {
        state.stop_stream(&id);
        Ok(())
    }
}
