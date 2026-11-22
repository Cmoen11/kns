//! Local event journal, opt-in per context (§3 C2).
//! Owner: C2. Stub written by A1 with the final signatures; the owner implements it.
#[allow(unused_variables)]
pub mod cmd {
    use crate::state::AppState;
    use crate::ipc::{BackendError, JournalStatus, Result};

    #[tauri::command]
    pub async fn journal_set(state: tauri::State<'_, AppState>, context: String, on: bool) -> Result<()> {
        Err(BackendError::not_implemented("journal_set"))
    }

    #[tauri::command]
    pub async fn journal_status(state: tauri::State<'_, AppState>) -> Result<JournalStatus> {
        Err(BackendError::not_implemented("journal_status"))
    }
}
