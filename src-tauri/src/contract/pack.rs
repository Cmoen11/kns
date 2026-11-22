//! Context packs and the redaction report: mirror of `src/ipc/contract/pack.ts`.
//! Owner G; `RedactionReport`/`RedactionPreview` are A1's (`redact.rs`).
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::ipc::ObjRef;

/// How many values the Redactor masked, per rule id.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactionReport {
    pub count: u32,
    pub by_rule: BTreeMap<String, u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactionPreview {
    pub text: String,
    pub redactions: RedactionReport,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PackSection {
    Diagnose,
    Object,
    Events,
    Logs,
    Owners,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackLogs {
    pub tail: u32,
    pub previous: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackRequest {
    pub refs: Vec<ObjRef>,
    pub logs: PackLogs,
    pub sections: Vec<PackSection>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackSectionInfo {
    pub id: String,
    pub title: String,
    pub bytes: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pack {
    pub id: String,
    pub markdown: String,
    pub bytes: u32,
    pub approx_tokens: u32,
    pub sections: Vec<PackSectionInfo>,
    pub redactions: RedactionReport,
}

#[cfg(test)]
pub(crate) mod fixtures {
    use super::*;

    pub fn report() -> RedactionReport {
        RedactionReport { count: 3, by_rule: BTreeMap::from([("key".into(), 2), ("url".into(), 1)]) }
    }
}

#[cfg(test)]
mod tests {
    use super::{fixtures::report, *};
    use crate::contract::{drift::Fixtures, fwd::fixtures::obj};

    #[test]
    fn drift() {
        let mut f = Fixtures::new("pack");
        f.add("redactionReport", "RedactionReport", &report());
        f.add("redactionPreview", "RedactionPreview", &RedactionPreview { text: "DB_PASSWORD: •••".into(), redactions: report() });
        f.add(
            "packRequest",
            "PackRequest",
            &PackRequest {
                refs: vec![obj("pods", "default", "web-1")],
                logs: PackLogs { tail: 200, previous: true },
                sections: vec![PackSection::Diagnose, PackSection::Object, PackSection::Events, PackSection::Logs, PackSection::Owners],
            },
        );
        f.add(
            "pack",
            "Pack",
            &Pack {
                id: "pk1".into(),
                markdown: "# pod/web-1\n".into(),
                bytes: 12,
                approx_tokens: 3,
                sections: vec![PackSectionInfo { id: "object".into(), title: "pod/web-1".into(), bytes: 12 }],
                redactions: report(),
            },
        );
        f.check();
    }
}
