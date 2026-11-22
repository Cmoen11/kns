//! `:reach`: static chain and active probe (§3 C3).
//! Owner: C3. Stub written by A1 with the final signatures; the owner implements it.
#[allow(unused_variables)]
pub mod cmd {
    use crate::state::AppState;
    use crate::ipc::{BackendError, ObjRef, PortRef, ReachCheck, ReachProbeResult, Result};

    #[tauri::command]
    pub async fn reach(state: tauri::State<'_, AppState>, from: ObjRef, to: ObjRef, port: Option<PortRef>) -> Result<ReachCheck> {
        Err(BackendError::not_implemented("reach"))
    }

    #[tauri::command]
    pub async fn reach_probe(state: tauri::State<'_, AppState>, from: ObjRef, to: ObjRef, port: PortRef) -> Result<ReachProbeResult> {
        Err(BackendError::not_implemented("reach_probe"))
    }
}
