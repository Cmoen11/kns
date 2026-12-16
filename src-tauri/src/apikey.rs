//! The Anthropic API key Claude Code uses in toolbox pods (`:toolbox`), set in Settings → Toolbox.
//!
//! Kept in the OS keychain: the Keychain on macOS, the Credential Manager on Windows. Other
//! platforms (Linux dev builds) get keyring's in-memory store, which forgets the key when kns
//! quits. The webview can store, clear and ask whether a key is stored; it never reads one back.
//! Only `debug::toolbox_create` reads it, to put it in a Secret for a pod the user asked for.
use crate::ipc::{BackendError, Result};

const SERVICE: &str = "kns";
const ACCOUNT: &str = "anthropic-api-key";

/// An Anthropic API key: `sk-ant-…`, printable ASCII without spaces, 20 to 512 characters. The
/// error never repeats the value.
pub fn check_key(key: &str) -> Result<()> {
    let ok = key.starts_with("sk-ant-") && (20..=512).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_graphic());
    if ok { Ok(()) } else { Err(BackendError::invalid("not an Anthropic API key (sk-ant-…)")) }
}

fn entry() -> Result<keyring::Entry> {
    keyring::Entry::new(SERVICE, ACCOUNT).map_err(|e| BackendError::new(0, "Keychain", format!("keychain: {e}")))
}

fn keychain(e: keyring::Error) -> BackendError {
    BackendError::new(0, "Keychain", format!("keychain: {e}"))
}

/// The stored key, if any. Rust-only.
pub(crate) fn get() -> Result<Option<String>> {
    match entry()?.get_password() {
        Ok(k) => Ok(Some(k)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(keychain(e)),
    }
}

pub fn status() -> Result<bool> {
    Ok(get()?.is_some())
}

pub fn set(key: &str) -> Result<()> {
    let key = key.trim();
    check_key(key)?;
    entry()?.set_password(key).map_err(keychain)
}

pub fn clear() -> Result<()> {
    match entry()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(keychain(e)),
    }
}

/// Webview only: not in the client socket (rpc) and not exposed to agents (MCP).
pub mod cmd {
    use crate::ipc::{BackendError, Result};

    async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
        // the keychain may ask the OS (and on macOS the user) first
        tokio::task::spawn_blocking(f).await.map_err(|e| BackendError::internal(e.to_string()))?
    }

    /// Whether a key is stored; the key itself never leaves Rust.
    #[tauri::command]
    pub async fn toolbox_api_key_status() -> Result<bool> {
        blocking(super::status).await
    }

    #[tauri::command]
    pub async fn toolbox_api_key_set(key: String) -> Result<()> {
        blocking(move || super::set(&key)).await
    }

    #[tauri::command]
    pub async fn toolbox_api_key_clear() -> Result<()> {
        blocking(super::clear).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_are_checked_without_echo() {
        assert!(check_key(&format!("sk-ant-api03-{}", "a".repeat(40))).is_ok());
        for bad in ["", "sk-ant-short", "sk-proj-0123456789abcdefghij", &format!("sk-ant-{} x", "a".repeat(30)), &format!("sk-ant-{}\n", "a".repeat(30))] {
            let e = check_key(bad).expect_err(bad);
            assert!(!e.message.contains("sk-ant-a"), "the error repeats the value: {}", e.message);
        }
    }
}
