//! `*.localhost` name proxy for forwards (§3 B2). Off by default; `rust/proxy.json`.
//! Owner: B2. Stub written by A1 with the final signatures; the owner implements it.
#[allow(unused_variables)]
pub mod cmd {
    use crate::state::AppState;
    use crate::ipc::{BackendError, NameProxyStatus, Result};

    #[tauri::command]
    pub async fn name_proxy_status(state: tauri::State<'_, AppState>) -> Result<NameProxyStatus> {
        Err(BackendError::not_implemented("name_proxy_status"))
    }

    #[tauri::command]
    pub async fn name_proxy_set(state: tauri::State<'_, AppState>, on: bool, port: Option<u16>) -> Result<NameProxyStatus> {
        Err(BackendError::not_implemented("name_proxy_set"))
    }
}
