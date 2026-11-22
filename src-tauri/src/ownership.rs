//! Field ownership from managedFields and revisions (§3 D).
//! Owner: D. Stub written by A1 with the final signatures; the owner implements it.
#[allow(unused_variables)]
pub mod cmd {
    use crate::state::AppState;
    use crate::ipc::{BackendError, FieldOwner, ObjRef, Revision, Result};

    #[tauri::command]
    pub async fn field_owners(state: tauri::State<'_, AppState>, obj_ref: ObjRef) -> Result<Vec<FieldOwner>> {
        Err(BackendError::not_implemented("field_owners"))
    }

    #[tauri::command]
    pub async fn revisions(state: tauri::State<'_, AppState>, obj_ref: ObjRef) -> Result<Vec<Revision>> {
        Err(BackendError::not_implemented("revisions"))
    }
}
