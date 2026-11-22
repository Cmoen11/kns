//! Relations tree: owners, traffic, uses (§3 C3).
//! Owner: C3. Stub written by A1 with the final signatures; the owner implements it.
#[allow(unused_variables)]
pub mod cmd {
    use crate::state::AppState;
    use crate::ipc::{BackendError, ObjRef, RelationNode, Result};

    #[tauri::command]
    pub async fn relations(state: tauri::State<'_, AppState>, obj_ref: ObjRef) -> Result<RelationNode> {
        Err(BackendError::not_implemented("relations"))
    }
}
