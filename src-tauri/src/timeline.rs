//! What happened to an object, in order (§3 C2).
//! Owner: C2. Stub written by A1 with the final signatures; the owner implements it.
#[allow(unused_variables)]
pub mod cmd {
    use crate::state::AppState;
    use crate::ipc::{BackendError, ObjRef, TimelineRow, Result};

    #[tauri::command]
    pub async fn timeline(state: tauri::State<'_, AppState>, obj_ref: ObjRef, since_minutes: u32) -> Result<Vec<TimelineRow>> {
        Err(BackendError::not_implemented("timeline"))
    }
}
