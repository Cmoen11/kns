//! Service details for forwards and dependencies (§2.4, §3 B-fwd).
//! Owner: B-fwd. Stub written by A1 with the final signatures; the owner implements it.
use crate::{
    ipc::{BackendError, ObjRef, ServiceInfo, Result},
    state::AppState,
};

/// Ports, targetPorts, EndpointSlice readiness, detected kind and Kafka listeners.
#[allow(unused_variables)]
pub async fn info(state: &AppState, context: &str, obj_ref: &ObjRef) -> Result<ServiceInfo> {
    Err(BackendError::not_implemented("service::info"))
}

#[allow(unused_variables)]
pub mod cmd {
    use super::AppState;
    use crate::ipc::{BackendError, ObjRef, ServiceInfo, Result};

    #[tauri::command]
    pub async fn service_info(state: tauri::State<'_, AppState>, obj_ref: ObjRef) -> Result<ServiceInfo> {
        Err(BackendError::not_implemented("service_info"))
    }
}
