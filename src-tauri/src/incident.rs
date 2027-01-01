//! Portable offline evidence. Importing a file can supply only display text and timestamps.
//! No paths, live object references, workspace state or actions are accepted from the file.
use crate::incident_file::{Incident, LIMIT};
use crate::ipc::{BackendError, Result};
use crate::redact::{Redactor, clean_untrusted};
use tauri_plugin_dialog::DialogExt;
use tokio::io::AsyncReadExt;

fn invalid() -> BackendError {
    BackendError::invalid(
        "Expected a version 1 kns incident (up to 8 MiB, 32 panels and 6000 entries)",
    )
}

fn mask(mut data: Incident) -> Result<Incident> {
    if !data.valid() || serde_json::to_vec(&data)?.len() > LIMIT {
        return Err(invalid());
    }
    let mut r = Redactor::new();
    let mut clean = |s: &mut String| {
        *s = r.text(&clean_untrusted(s, 262144));
    };
    clean(&mut data.title);
    clean(&mut data.context);
    for panel in &mut data.panels {
        clean(&mut panel.title);
        clean(&mut panel.filter);
        for entry in &mut panel.rows {
            clean(&mut entry.source);
            clean(&mut entry.body);
        }
    }
    data.redactions = data.redactions.saturating_add(r.report().count);
    if !data.valid() || serde_json::to_vec(&data)?.len() > LIMIT {
        return Err(invalid());
    }
    Ok(data)
}

#[tauri::command]
pub async fn incident_mask(data: Incident) -> Result<Incident> {
    tokio::task::spawn_blocking(move || mask(data))
        .await
        .map_err(|_| BackendError::internal("incident redaction failed"))?
}

async fn choose(app: tauri::AppHandle, save: bool) -> Result<Option<std::path::PathBuf>> {
    let dialog = app.dialog().file().add_filter("kns incident", &["kns"]);
    let (tx, rx) = tokio::sync::oneshot::channel();
    let done = move |p: Option<tauri_plugin_dialog::FilePath>| {
        let _ = tx.send(p.and_then(|path| path.into_path().ok()));
    };
    if save {
        dialog.set_file_name("incident.kns").save_file(done);
    } else {
        dialog.pick_file(done);
    }
    let path = rx
        .await
        .map_err(|_| BackendError::internal("file dialog closed"))?;
    if let Some(p) = &path
        && !p
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("kns"))
    {
        return Err(BackendError::invalid(
            "Choose a file with the .kns extension",
        ));
    }
    Ok(path)
}

#[tauri::command]
pub async fn incident_open(app: tauri::AppHandle) -> Result<Option<Incident>> {
    let Some(path) = choose(app, false).await? else {
        return Ok(None);
    };
    let mut bytes = Vec::new();
    tokio::fs::File::open(path)
        .await?
        .take(LIMIT as u64 + 1)
        .read_to_end(&mut bytes)
        .await?;
    if bytes.len() > LIMIT {
        return Err(invalid());
    }
    let data = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    incident_mask(data).await.map(Some)
}

#[tauri::command]
pub async fn incident_save(app: tauri::AppHandle, data: Incident) -> Result<bool> {
    let bytes = serde_json::to_vec(&incident_mask(data).await?)?;
    let Some(path) = choose(app, true).await? else {
        return Ok(false);
    };
    tokio::fs::write(path, bytes).await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn drift() {
        let mut f = crate::contract::drift::Fixtures::new("incident");
        let data: Incident = mask(serde_json::from_value(sample()).unwrap()).unwrap();
        f.add("capture", "Incident", &data);
        f.check();
    }

    fn sample() -> serde_json::Value {
        json!({"version":1, "title":"checkout", "context":"test", "at":1000, "redactions":0,
            "panels":[{"title":"logs", "filter":"token=mysecret", "rows":[{"at":991,"source":"web","body":"oops password=do-not-export"}]}]})
    }

    #[test]
    fn fields_are_masked_before_export_and_stay_readable() {
        let data = mask(serde_json::from_value(sample()).unwrap()).unwrap();
        assert!(data.redactions >= 2);
        let text = serde_json::to_string(&data).unwrap();
        assert!(!text.contains("do-not-export") && !text.contains("mysecret"));
        let restored = mask(serde_json::from_str(&text).unwrap()).unwrap();
        assert_eq!(restored.panels[0].rows[0].at, 991);
    }

    #[test]
    fn only_bounded_evidence_can_be_loaded() {
        let mut obj = sample();
        obj["version"] = json!(2);
        assert!(mask(serde_json::from_value(obj).unwrap()).is_err());
        let mut obj = sample();
        obj["panels"][0]["action"] = json!("res.delete");
        assert!(serde_json::from_value::<Incident>(obj).is_err());
        let mut obj = sample();
        obj["panels"][0]["rows"][0]["body"] = json!("x".repeat(262145));
        assert!(mask(serde_json::from_value(obj).unwrap()).is_err());
    }
}
