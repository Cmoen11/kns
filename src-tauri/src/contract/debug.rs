//! Debug containers and copies: mirror of `src/ipc/contract/debug.ts`. Owner F (provisional, A1).
use serde::{Deserialize, Serialize};

use crate::ipc::ObjRef;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DebugRequest {
    #[serde(rename = "ref")]
    pub obj_ref: ObjRef,
    pub image: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DebugPodKind {
    Ephemeral,
    Copy,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DebugPod {
    pub context: String,
    pub namespace: String,
    pub name: String,
    pub source: String,
    pub kind: DebugPodKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub container: Option<String>,
    pub created_at: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::{drift::Fixtures, fwd::fixtures::obj};

    #[test]
    fn drift() {
        let mut f = Fixtures::new("debug");
        f.add(
            "debugRequest",
            "DebugRequest",
            &DebugRequest { obj_ref: obj("pods", "default", "web-1"), image: "busybox:1.37".into(), target: Some("main".into()) },
        );
        f.add(
            "debugPods",
            "DebugPod[]",
            &vec![
                DebugPod {
                    context: "default".into(),
                    namespace: "default".into(),
                    name: "web-1".into(),
                    source: "web-1".into(),
                    kind: DebugPodKind::Ephemeral,
                    container: Some("kns-debug-abcde".into()),
                    created_at: "2026-11-22T10:00:00Z".into(),
                },
                DebugPod {
                    context: "default".into(),
                    namespace: "default".into(),
                    name: "crashy-debug-x1".into(),
                    source: "crashy".into(),
                    kind: DebugPodKind::Copy,
                    container: None,
                    created_at: "2026-11-22T10:00:00Z".into(),
                },
            ],
        );
        f.check();
    }
}
