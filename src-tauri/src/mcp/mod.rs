//! The kns MCP server (docs/plan-features.md §5). Owner H1 (`server.rs`, `auth.rs`, `policy.rs`,
//! `scope.rs`, `audit.rs`, `tools/`, `describe.rs`, `instructions.rs`); H2 and H3 extend it.
//! A1 created the module with the final command signatures: the server is off and cannot be
//! turned on until H1 lands.
use crate::{ipc::McpPolicy, state::AppState};

/// Default listener port (`127.0.0.1:7099`, `rust/mcp.json`).
pub const DEFAULT_PORT: u16 = 7099;

/// The effective policy of a context: `min(stored policy, flags)` (§5.4). `None` = unknown, which
/// every caller treats as "not propose". H1 replaces this with `policy.rs`.
pub fn effective_policy(state: &AppState, context: &str) -> Option<McpPolicy> {
    let _ = (state, context);
    None
}

#[allow(unused_variables)]
pub mod cmd {
    use serde::Serialize;

    use super::DEFAULT_PORT;
    use crate::{
        ipc::{AuditRow, BackendError, McpPolicy, McpStatus, Result},
        state::AppState,
    };

    /// `mcp_client_add` answer: the setup command went to the clipboard; the token is shown nowhere.
    #[derive(Debug, Clone, Serialize)]
    pub struct ClientAdded {
        pub copied: bool,
    }

    /// Off, on the default port, no clients and no tools until H1 builds the server.
    #[tauri::command]
    pub async fn mcp_status(state: tauri::State<'_, AppState>) -> Result<McpStatus> {
        Ok(McpStatus { on: false, port: DEFAULT_PORT, clients: vec![], tools: vec![] })
    }

    #[tauri::command]
    pub async fn mcp_set_enabled(state: tauri::State<'_, AppState>, on: bool) -> Result<McpStatus> {
        Err(BackendError::not_implemented("the MCP server"))
    }

    #[tauri::command]
    pub async fn mcp_set_port(state: tauri::State<'_, AppState>, port: u16) -> Result<McpStatus> {
        Err(BackendError::not_implemented("mcp_set_port"))
    }

    #[tauri::command]
    pub async fn mcp_client_add(state: tauri::State<'_, AppState>, name: String) -> Result<ClientAdded> {
        Err(BackendError::not_implemented("mcp_client_add"))
    }

    #[tauri::command]
    pub async fn mcp_client_revoke(state: tauri::State<'_, AppState>, name: String) -> Result<()> {
        Err(BackendError::not_implemented("mcp_client_revoke"))
    }

    #[tauri::command]
    pub async fn mcp_policy_set(
        state: tauri::State<'_, AppState>,
        context: String,
        policy: McpPolicy,
        namespaces: Option<Vec<String>>,
    ) -> Result<()> {
        Err(BackendError::not_implemented("mcp_policy_set"))
    }

    /// No audit log before the server exists.
    #[tauri::command]
    pub async fn mcp_audit_tail(state: tauri::State<'_, AppState>, limit: u32) -> Result<Vec<AuditRow>> {
        Ok(vec![])
    }
}
