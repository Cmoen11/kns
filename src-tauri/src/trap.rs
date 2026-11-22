//! Traps and redacted incident bundles (§3 C2).
//! Owner: C2. Stub written by A1 with the final signatures; the owner implements it.
#[allow(unused_variables)]
pub mod cmd {
    use crate::state::AppState;
    use crate::ipc::{BackendError, ObjRef, Trap, TrapOpts, Result};

    #[tauri::command]
    pub async fn trap_arm(state: tauri::State<'_, AppState>, obj_ref: ObjRef, opts: TrapOpts) -> Result<Trap> {
        Err(BackendError::not_implemented("trap_arm"))
    }

    #[tauri::command]
    pub async fn trap_list(state: tauri::State<'_, AppState>) -> Result<Vec<Trap>> {
        Err(BackendError::not_implemented("trap_list"))
    }

    #[tauri::command]
    pub async fn trap_disarm(state: tauri::State<'_, AppState>, id: String) -> Result<()> {
        Err(BackendError::not_implemented("trap_disarm"))
    }

    #[tauri::command]
    pub async fn bundle_get(state: tauri::State<'_, AppState>, id: String) -> Result<String> {
        Err(BackendError::not_implemented("bundle_get"))
    }
}
