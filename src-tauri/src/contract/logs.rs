//! Log streams: mirror of `src/ipc/contract/logs.ts`. Moved unchanged from `ipc.rs` by A1; owner E.
use std::sync::Arc;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogTarget {
    pub namespace: String,
    pub pod: String,
    pub container: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogQuery {
    pub context: String,
    pub targets: Vec<LogTarget>,
    pub follow: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tail_lines: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_seconds: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogLine {
    pub ts: String,
    /// Shared by every line of a target.
    pub pod: Arc<str>,
    pub container: Arc<str>,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum LogEvent {
    Lines { lines: Vec<LogLine> },
    End { pod: String, container: String },
    Error { pod: String, container: String, message: String },
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::drift::Fixtures;

    #[test]
    fn drift() {
        let line = LogLine { ts: "2026-11-22T10:00:00.000000001Z".into(), pod: "web-1".into(), container: "main".into(), text: "GET / 200".into() };
        let mut f = Fixtures::new("logs");
        f.add(
            "logQuery",
            "LogQuery",
            &LogQuery {
                context: "default".into(),
                targets: vec![LogTarget { namespace: "default".into(), pod: "web-1".into(), container: "main".into() }],
                follow: true,
                tail_lines: Some(200),
                since_seconds: None,
                previous: Some(false),
            },
        );
        f.add(
            "logEvents",
            "LogEvent[]",
            &vec![
                LogEvent::Lines { lines: vec![line] },
                LogEvent::End { pod: "web-1".into(), container: "main".into() },
                LogEvent::Error { pod: "web-1".into(), container: "main".into(), message: "gone".into() },
            ],
        );
        f.check();
    }
}
