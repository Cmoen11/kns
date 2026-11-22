//! `:why`: deterministic findings with evidence (§3 C1). Rules are pure functions over fixtures.
//! Owner: C1 (C3 extends). Stub written by A1 with the final signatures; the owner implements it.
use crate::{
    ipc::{BackendError, Diagnosis, ObjRef, Result},
    state::AppState,
};

/// Findings for a pod, workload or Service; every text passes the Redactor and `clean_untrusted`.
#[allow(unused_variables)]
pub async fn diagnose(state: &AppState, context: &str, obj_ref: &ObjRef) -> Result<Diagnosis> {
    Err(BackendError::not_implemented("diagnose::diagnose"))
}

#[allow(unused_variables)]
pub mod cmd {
    use super::AppState;
    use crate::ipc::{BackendError, Diagnosis, ObjRef, Result};

    #[tauri::command]
    pub async fn diagnose(state: tauri::State<'_, AppState>, obj_ref: ObjRef) -> Result<Diagnosis> {
        Err(BackendError::not_implemented("diagnose"))
    }
}
