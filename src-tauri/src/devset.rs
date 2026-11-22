//! Dev sets: validation, ownership, hash, approval, up/down (§2.5). Rust is the single writer of `rust/devsets.json`.
//! Owner: B-dev. Stub written by A1 with the final signatures; the owner implements it.
use crate::{
    ipc::{BackendError, DevSet, DevSetDraft, DevSetOrigin, DevSetSaved, Forward, ObjRef, Result},
    state::AppState,
};
use crate::proposals::GateTicket;

/// Options of [`draft_from_workload`].
#[derive(Debug, Clone, Default)]
pub struct DraftOpts {
    pub name: String,
    /// dependency service names to include; `None` = all
    pub include: Option<Vec<String>>,
}

/// Saved sets, optionally of one context.
#[allow(unused_variables)]
pub async fn list(state: &AppState, context: Option<&str>) -> Result<Vec<DevSet>> {
    Err(BackendError::not_implemented("devset::list"))
}

/// One set; `Ok(None)` when it does not exist.
#[allow(unused_variables)]
pub async fn get(state: &AppState, id: &str) -> Result<Option<DevSet>> {
    Err(BackendError::not_implemented("devset::get"))
}

/// Validates and stores a set (humans and agents; agent rules per §2.5). Expires open proposals about it
/// (`proposals::expire_dev_set`) and emits `devSets`.
#[allow(unused_variables)]
pub async fn save(state: &AppState, draft: DevSetDraft, origin: DevSetOrigin) -> Result<DevSetSaved> {
    Err(BackendError::not_implemented("devset::save"))
}

/// Builds an unsaved set from a workload's dependencies (the `E` -> `s` path and H2's tool).
#[allow(unused_variables)]
pub async fn draft_from_workload(state: &AppState, context: &str, obj_ref: &ObjRef, opts: DraftOpts) -> Result<DevSetSaved> {
    Err(BackendError::not_implemented("devset::draft_from_workload"))
}

/// Starts the set's forwards in order; refuses (`NeedsApproval`) unless `hash` is current; owner
/// from the ticket when executing a proposal.
#[allow(unused_variables)]
pub async fn up(state: &AppState, id: &str, hash: &str, ticket: Option<&GateTicket>) -> Result<Vec<Forward>> {
    Err(BackendError::not_implemented("devset::up"))
}

/// Stops the set's forwards.
#[allow(unused_variables)]
pub async fn down(state: &AppState, id: &str) -> Result<()> {
    Err(BackendError::not_implemented("devset::down"))
}

#[allow(unused_variables)]
pub mod cmd {
    use super::AppState;
    use crate::ipc::{BackendError, DevSet, DevSetDraft, DevSetSaved, Forward, Result};

    #[tauri::command]
    pub async fn dev_sets_list(state: tauri::State<'_, AppState>, context: Option<String>) -> Result<Vec<DevSet>> {
        Err(BackendError::not_implemented("dev_sets_list"))
    }

    #[tauri::command]
    pub async fn dev_set_save(state: tauri::State<'_, AppState>, set: DevSetDraft, proposal_id: Option<String>) -> Result<DevSetSaved> {
        Err(BackendError::not_implemented("dev_set_save"))
    }

    #[tauri::command]
    pub async fn dev_set_delete(state: tauri::State<'_, AppState>, id: String, proposal_id: Option<String>) -> Result<()> {
        Err(BackendError::not_implemented("dev_set_delete"))
    }

    #[tauri::command]
    pub async fn dev_set_up(state: tauri::State<'_, AppState>, id: String, hash: String, proposal_id: Option<String>) -> Result<Vec<Forward>> {
        Err(BackendError::not_implemented("dev_set_up"))
    }

    #[tauri::command]
    pub async fn dev_set_down(state: tauri::State<'_, AppState>, id: String) -> Result<()> {
        Err(BackendError::not_implemented("dev_set_down"))
    }
}
