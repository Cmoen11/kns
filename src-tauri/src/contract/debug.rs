//! Debug containers, copies and exec snippets: mirror of `src/ipc/contract/debug.ts`. Owner F.
use serde::{Deserialize, Serialize};

use super::pack::RedactionReport;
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
    Toolbox,
}

/// What a toolbox pod may do with the Kubernetes API (a ServiceAccount kns creates for it).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ToolboxAccess {
    /// no token in the pod
    #[default]
    None,
    /// the built-in `view` ClusterRole in the pod's namespace (no Secrets)
    ReadNamespace,
    /// `view` in every namespace (a ClusterRoleBinding kns deletes itself)
    ReadCluster,
    /// `view` plus writes to workloads, pods, Services, ConfigMaps … in the namespace (no Secrets)
    WriteNamespace,
}

/// Claude Code's `permissions.defaultMode` in the toolbox.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClaudeMode {
    #[default]
    Default,
    AcceptEdits,
    BypassPermissions,
}

/// A standalone shell pod from a distro image (`:toolbox`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolboxRequest {
    pub context: String,
    pub namespace: String,
    pub image: String,
    /// lifetime; the pod sleeps this long and is ended by `activeDeadlineSeconds`
    pub minutes: u32,
    /// install zsh and Oh My Zsh when the pod starts (needs root and egress)
    pub zsh: bool,
    /// install the common tools (curl, dig, ping, nc, tcpdump, jq, psql, ...)
    #[serde(default)]
    pub tools: bool,
    /// install Claude Code (it logs in inside the pod) with a CLAUDE.md about the pod
    #[serde(default)]
    pub claude: bool,
    #[serde(default)]
    pub claude_mode: ClaudeMode,
    /// give Claude Code the API key stored in Settings → Toolbox (a Secret in the namespace)
    #[serde(default)]
    pub api_key: bool,
    #[serde(default)]
    pub access: ToolboxAccess,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnippetRunRequest {
    #[serde(rename = "ref")]
    pub obj_ref: ObjRef,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub container: Option<String>,
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnippetOutput {
    pub output: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub truncated: bool,
    pub millis: u64,
    pub redactions: RedactionReport,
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
                DebugPod {
                    context: "default".into(),
                    namespace: "default".into(),
                    name: "kns-toolbox-ab1c2".into(),
                    source: "ubuntu:24.04".into(),
                    kind: DebugPodKind::Toolbox,
                    container: Some("toolbox".into()),
                    created_at: "2026-11-22T10:00:00Z".into(),
                },
            ],
        );
        f.add(
            "toolboxRequest",
            "ToolboxRequest",
            &ToolboxRequest {
                context: "default".into(),
                namespace: "default".into(),
                image: "ubuntu:24.04".into(),
                minutes: 60,
                zsh: true,
                tools: true,
                claude: true,
                claude_mode: ClaudeMode::AcceptEdits,
                api_key: false,
                access: ToolboxAccess::ReadNamespace,
                node: None,
            },
        );
        f.add(
            "snippetRunRequest",
            "SnippetRunRequest",
            &SnippetRunRequest {
                obj_ref: obj("pods", "default", "web-1"),
                container: Some("main".into()),
                command: "env | sort".into(),
                timeout_seconds: Some(30),
            },
        );
        f.add(
            "snippetOutputs",
            "SnippetOutput[]",
            &vec![
                SnippetOutput {
                    output: "HOME=/root\nPASSWORD=•••\n".into(),
                    exit_code: Some(0),
                    message: None,
                    truncated: false,
                    millis: 412,
                    redactions: RedactionReport { count: 1, by_rule: [("key".to_string(), 1)].into_iter().collect() },
                },
                SnippetOutput {
                    output: String::new(),
                    exit_code: None,
                    message: Some("timed out after 30s".into()),
                    truncated: true,
                    millis: 30000,
                    redactions: RedactionReport::default(),
                },
            ],
        );
        f.check();
    }
}
