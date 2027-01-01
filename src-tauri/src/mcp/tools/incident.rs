//! Build an inert .kns payload for an agent. The agent supplies only object references,
//! never workspace identifiers, filesystem paths or pane contents.
use jiff::Timestamp;
use rmcp::schemars;
use serde::Deserialize;
use serde_json::json;

use super::{Reply, access, from_backend, read, text};
use crate::{
    incident_file::{Entry, Incident, Panel},
    ipc::{PackLogs, PackRequest, PackSection, TimelineRow},
    mcp::{McpError, describe::RefArg, policy::Need, scope::Scope},
    pack,
    redact::{Redactor, clean_untrusted},
    state::AppState,
};

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CaptureArgs {
    /// One to four namespaced objects from a single connected context. Give each an explicit namespace.
    pub refs: Vec<RefArg>,
    /// Minutes of timeline history to include, 1–1440 (default 60).
    pub since_minutes: Option<u32>,
    /// Recent log lines per sampled container, 1–50 (default 20).
    pub tail: Option<u32>,
}

fn timeline_entries(
    mut rows: Vec<TimelineRow>,
    scope: &Scope,
    r: &mut Redactor,
) -> (Vec<Entry>, usize, usize) {
    let filtered = scope.retain(&mut rows, |row| row.obj_ref.as_ref()?.namespace.as_deref());
    rows.sort_by_key(|row| row.at.parse::<Timestamp>().ok());
    let mut entries = Vec::new();
    let mut skipped = 0;
    let mut bytes = 0;
    for row in rows.into_iter().rev() {
        let Ok(ts) = row.at.parse::<Timestamp>() else {
            skipped += 1;
            continue;
        };
        let entry = Entry {
            at: ts.as_millisecond().max(0) as u64,
            source: format!("{:?}", row.source),
            body: text(r, &row.what),
        };
        bytes += serde_json::to_vec(&entry)
            .expect("incident entry serializes")
            .len();
        if bytes <= 16 * 1024 && entries.len() < 100 {
            entries.push(entry);
        } else {
            skipped += 1;
        }
    }
    entries.reverse();
    (entries, filtered, skipped)
}

pub(crate) async fn capture(
    state: &AppState,
    p: CaptureArgs,
    r: &mut Redactor,
) -> Result<Reply, McpError> {
    if !(1..=4).contains(&p.refs.len()) {
        return Err(McpError::new("Invalid", "capture_incident takes 1–4 refs"));
    }
    let mut args = p.refs;
    let context = super::investigation::authorize(state, &mut args)?;
    let scope = access(state, Some(&context), Need::Read)?.scope;
    let mut refs = Vec::new();
    for a in &args {
        let (_, obj, resource) = read::target(state, a, r).await?;
        if !resource.namespaced {
            return Err(McpError::new(
                "Invalid",
                "capture_incident takes namespaced objects",
            ));
        }
        refs.push(obj);
    }
    let since = p.since_minutes.unwrap_or(60).clamp(1, 1440);
    let mut panels = Vec::new();
    let (mut filtered, mut omitted) = (0, 0);
    let mut unavailable = Vec::new();
    for o in &refs {
        let label = format!(
            "{}/{}/{}",
            o.namespace.as_deref().unwrap_or("-"),
            o.gvr.resource,
            o.name
        );
        match crate::timeline::timeline(state, o, since).await {
            Ok(rows) => {
                let (rows, hidden, skipped) = timeline_entries(rows, &scope, r);
                filtered += hidden;
                omitted += skipped;
                panels.push(Panel {
                    title: text(r, &format!("Timeline · {label}")),
                    filter: format!("{since} min"),
                    rows,
                });
            }
            Err(e) => {
                unavailable.push(json!({"target": text(r, &label), "error": from_backend(e, r)}))
            }
        }
    }
    let req = PackRequest {
        refs,
        logs: PackLogs {
            tail: p.tail.unwrap_or(20).clamp(1, 50),
            previous: false,
        },
        sections: vec![PackSection::Diagnose, PackSection::Logs],
    };
    let pack = pack::build_with(state, &req, pack::Limits::AGENT, r, |findings| {
        read::hide_foreign_findings(&scope, findings);
    })
    .await
    .map_err(|e| from_backend(e, r))?;
    // Require the same scope at delivery as at collection.
    if access(state, Some(&context), Need::Read)?.scope != scope {
        return Err(McpError::new(
            "PolicyDenied",
            "namespace access changed during capture",
        ));
    }
    let at = Timestamp::now().as_millisecond() as u64;
    for section in pack.sections {
        let title = text(r, &section.title);
        let rows = section
            .body
            .lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| Entry {
                at,
                source: "Snapshot".into(),
                body: text(r, line),
            })
            .collect();
        panels.push(Panel {
            title,
            rows,
            filter: String::new(),
        });
    }
    let incident = Incident {
        version: 1,
        title: format!("Incident · {}", text(r, &args[0].name)),
        context: r.text(&clean_untrusted(&context, 1024)),
        at,
        redactions: r.count,
        panels,
    };
    if !incident.valid() {
        return Err(
            McpError::new("TooLarge", "capture exceeds the incident file limits")
                .hint("use fewer refs or a smaller tail"),
        );
    }
    Ok(Reply::new(
        json!({"incident": incident, "filtered": filtered, "omittedTimelineRows": omitted, "unavailableTimelines": unavailable}),
        &["incident.panels", "unavailableTimelines"],
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::{Gvr, ObjRef, TimelineSource};

    #[test]
    fn incident_is_scoped_ordered_and_bounded() {
        let make = |ns: &str, second: u8| TimelineRow {
            at: format!("2026-01-01T10:00:{second:02}Z"),
            obj_ref: Some(ObjRef {
                context: "test".into(),
                gvr: Gvr::new("", "v1", "pods"),
                namespace: Some(ns.into()),
                name: "api".into(),
            }),
            source: TimelineSource::Event,
            what: format!("{ns} \x1b[31m password=testing123"),
            severity: None,
        };
        let mut rows = vec![make("other", 3), make("shop", 5)];
        rows.extend((0..100).map(|_| make("shop", 1)));
        let mut r = Redactor::new();
        let (entries, hidden, skipped) =
            timeline_entries(rows, &Scope::new(Some(vec!["shop".into()])), &mut r);
        assert_eq!((hidden, skipped, entries.len()), (1, 1, 100));
        assert!(entries[0].at < entries.last().unwrap().at);
        assert!(entries.iter().all(|e| !e.body.contains("other")
            && !e.body.contains("testing123")
            && !e.body.contains('\x1b')));
    }
}
