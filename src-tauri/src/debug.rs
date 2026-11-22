//! Debug containers and debug copies (§3 F).
//! Owner: F. Stub written by A1 with the final signatures; the owner implements it.
#[allow(unused_variables)]
pub mod cmd {
    use crate::state::AppState;
    use crate::ipc::{BackendError, DebugPod, DebugRequest, ObjRef, Result};

    #[tauri::command]
    pub async fn debug_container(state: tauri::State<'_, AppState>, req: DebugRequest) -> Result<String> {
        Err(BackendError::not_implemented("debug_container"))
    }

    #[tauri::command]
    pub async fn debug_copy(state: tauri::State<'_, AppState>, obj_ref: ObjRef, image: Option<String>) -> Result<DebugPod> {
        Err(BackendError::not_implemented("debug_copy"))
    }

    #[tauri::command]
    pub async fn debug_pods_list(state: tauri::State<'_, AppState>, context: String) -> Result<Vec<DebugPod>> {
        Err(BackendError::not_implemented("debug_pods_list"))
    }
}
