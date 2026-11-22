//! Pod metric history for sparklines, kept in Rust (§3 C2).
//! Owner: C2. Stub written by A1 with the final signatures; the owner implements it.
#[allow(unused_variables)]
pub mod cmd {
    use crate::state::AppState;
    use crate::ipc::{BackendError, PodSeries, Result};

    #[tauri::command]
    pub async fn pod_metrics_history(state: tauri::State<'_, AppState>, context: String, namespace: Option<String>) -> Result<Vec<PodSeries>> {
        Err(BackendError::not_implemented("pod_metrics_history"))
    }
}
