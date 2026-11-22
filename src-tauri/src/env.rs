//! Workload env: resolution with masked secrets, reveal, export (§3 B-dev, §1 amendment).
//! Owner: B-dev. Stub written by A1 with the final signatures; the owner implements it.
use crate::{
    ipc::{BackendError, EnvReport, ObjRef, Result},
    state::AppState,
};

/// The env of a workload's container with secret values masked (MCP `get_workload_dependencies`).
#[allow(unused_variables)]
pub async fn resolve_masked(state: &AppState, context: &str, obj_ref: &ObjRef, container: Option<&str>) -> Result<EnvReport> {
    Err(BackendError::not_implemented("env::resolve_masked"))
}

#[allow(unused_variables)]
pub mod cmd {
    use super::AppState;
    use crate::ipc::{BackendError, EnvExportRequest, EnvExportResult, EnvReport, ObjRef, Result};

    #[tauri::command]
    pub async fn env_resolve(state: tauri::State<'_, AppState>, obj_ref: ObjRef, container: Option<String>) -> Result<EnvReport> {
        Err(BackendError::not_implemented("env_resolve"))
    }

    #[tauri::command]
    pub async fn env_reveal(state: tauri::State<'_, AppState>, obj_ref: ObjRef, container: String, key: String) -> Result<String> {
        Err(BackendError::not_implemented("env_reveal"))
    }

    #[tauri::command]
    pub async fn env_export(state: tauri::State<'_, AppState>, req: EnvExportRequest) -> Result<EnvExportResult> {
        Err(BackendError::not_implemented("env_export"))
    }
}
