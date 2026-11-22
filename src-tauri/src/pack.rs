//! Context packs: compact, redacted, fenced (§3 G).
//! Owner: G. Stub written by A1 with the final signatures; the owner implements it.
#[allow(unused_variables)]
pub mod cmd {
    use crate::state::AppState;
    use crate::ipc::{BackendError, Pack, PackRequest, Result};

    #[tauri::command]
    pub async fn context_pack(state: tauri::State<'_, AppState>, req: PackRequest) -> Result<Pack> {
        Err(BackendError::not_implemented("context_pack"))
    }

    #[tauri::command]
    pub async fn pack_save(state: tauri::State<'_, AppState>, pack_id: String) -> Result<Option<String>> {
        Err(BackendError::not_implemented("pack_save"))
    }
}
