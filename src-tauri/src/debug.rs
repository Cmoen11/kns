//! Debug containers, debug copies and exec snippets (docs/plan-features.md §3 F).
//!
//! - `debug_container`: adds an ephemeral container (`kns-debug-xxxxx`) through the
//!   `pods/ephemeralcontainers` subresource and waits until it runs. It cannot be removed again;
//!   it goes away with the pod.
//! - `debug_copy`: a sleeping copy of a pod (every label dropped, probes removed, `restartPolicy:
//!   Never`, 1 h `activeDeadlineSeconds`), labelled `kns.dev/debug=true`.
//! - `toolbox_create`: a standalone pod (`kns-toolbox-xxxxx`) from a distro image that sleeps for
//!   its lifetime, optionally installing zsh and Oh My Zsh first; also labelled `kns.dev/debug=true`
//!   so it is listed, opened and deleted like a copy.
//! - `snippet_run`: one `sh -c` exec without a TTY; the output is cleaned and redacted here, so
//!   the webview never sees a secret value a snippet like `env | sort` prints.
//!
//! Human actions only: none of this is reachable from the MCP server. Writes refuse a read-only
//! context here as well as in the UI; the UI adds the confirm tiers and the RBAC check.
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use http::Method;
use k8s_openapi::{api::core::v1::Pod, apimachinery::pkg::apis::meta::v1::Status};
use kube::api::{Api, AttachParams};
use rand::Rng;
use serde_json::{Map, json};
use tokio::io::{AsyncRead, AsyncReadExt};

use crate::{
    ctxflags,
    ipc::{
        BackendError, ClaudeMode, DebugPod, DebugPodKind, DebugRequest, Gvr, Json, ObjRef, Result, SnippetOutput, SnippetRunRequest,
        ToolboxAccess, ToolboxRequest,
    },
    redact::{MAX_LINE, Redactor, clean_untrusted},
    session::{JSON, api_path, timed, with_query},
    state::{AppState, lock},
};

pub const DEBUG_LABEL: &str = "kns.dev/debug";
pub const SOURCE_LABEL: &str = "kns.dev/source";
/// Annotations on a copy: the full source pod name (labels cap at 63) and the shell container.
pub const SOURCE_ANNOTATION: &str = "kns.dev/source-pod";
pub const CONTAINER_ANNOTATION: &str = "kns.dev/container";
pub const EPHEMERAL_PREFIX: &str = "kns-debug-";
/// The extra container a copy gets when an image is picked.
pub const COPY_CONTAINER: &str = "kns-debug";
const STRATEGIC_MERGE: &str = "application/strategic-merge-patch+json";
const WAIT_RUNNING: Duration = Duration::from_secs(60);
const POLL: Duration = Duration::from_secs(1);
pub const COPY_DEADLINE_SECONDS: i64 = 3600;
const SLEEP: [&str; 2] = ["sleep", "3600"];
pub const MAX_OUTPUT: usize = 256 * 1024;
const DEFAULT_TIMEOUT: u32 = 30;
const MAX_TIMEOUT: u32 = 120;
const MAX_COMMAND: usize = 4096;
/// Waiting reasons that will not fix themselves within the wait.
const FATAL_WAITING: &[&str] =
    &["ErrImagePull", "ImagePullBackOff", "InvalidImageName", "ErrImageNeverPull", "CreateContainerError", "CreateContainerConfigError"];

fn pods_gvr() -> Gvr {
    Gvr::new("", "v1", "pods")
}

/// Five characters of `[a-z0-9]`, like a generated name suffix.
fn suffix() -> String {
    const ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    let mut bytes = [0u8; 5];
    rand::rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| ALPHABET[*b as usize % ALPHABET.len()] as char).collect()
}

fn require_pod(obj: &ObjRef) -> Result<()> {
    if obj.gvr.group.is_empty() && obj.gvr.resource == "pods" && obj.ns().is_some() {
        Ok(())
    } else {
        Err(BackendError::invalid("debug needs a pod"))
    }
}

/// Writes refuse a read-only context (and wait for the flags to load, `ctxflags::effective`).
fn deny_read_only(state: &AppState, context: &str) -> Result<()> {
    if ctxflags::effective(state, context)?.read_only {
        return Err(BackendError::new(0, "ReadOnly", format!("{context} is read-only")));
    }
    Ok(())
}

/// A full image reference: no whitespace or control characters, at most 255 characters.
pub fn check_image(image: &str) -> Result<()> {
    let ok = !image.is_empty() && image.len() <= 255 && !image.chars().any(|c| c.is_whitespace() || c.is_control());
    if ok { Ok(()) } else { Err(BackendError::invalid("not an image reference")) }
}

fn names(pod: &Json, list: &str) -> Vec<String> {
    pod["spec"][list].as_array().map(|a| a.iter().filter_map(|c| c["name"].as_str().map(str::to_string)).collect()).unwrap_or_default()
}

fn cleaned(s: &str) -> String {
    clean_untrusted(s, 300)
}

// ───────────────────────── ephemeral containers ─────────────────────────

/// The ephemeral container `debug_container` adds. stdin and a TTY keep the image's default shell
/// running, so the exec that follows has a process to join.
pub fn ephemeral_container(name: &str, image: &str, target: Option<&str>) -> Json {
    let mut c = json!({
        "name": name,
        "image": image,
        "stdin": true,
        "tty": true,
        "terminationMessagePolicy": "File",
    });
    if let Some(t) = target {
        c["targetContainerName"] = json!(t);
    }
    c
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EphemeralState {
    /// started at (RFC3339, may be empty)
    Running(String),
    Waiting { reason: String, message: String },
    Terminated { reason: String, code: Option<i64> },
    /// no status yet
    Pending,
}

/// The state of ephemeral container `name` in a pod object.
pub fn ephemeral_state(pod: &Json, name: &str) -> EphemeralState {
    let Some(status) = pod["status"]["ephemeralContainerStatuses"]
        .as_array()
        .and_then(|a| a.iter().find(|s| s["name"].as_str() == Some(name)))
    else {
        return EphemeralState::Pending;
    };
    let state = &status["state"];
    let text = |v: &Json| v.as_str().unwrap_or_default().to_string();
    if state["running"].is_object() {
        EphemeralState::Running(text(&state["running"]["startedAt"]))
    } else if state["terminated"].is_object() {
        EphemeralState::Terminated { reason: text(&state["terminated"]["reason"]), code: state["terminated"]["exitCode"].as_i64() }
    } else if state["waiting"].is_object() {
        EphemeralState::Waiting { reason: text(&state["waiting"]["reason"]), message: text(&state["waiting"]["message"]) }
    } else {
        EphemeralState::Pending
    }
}

/// Ephemeral containers this run of kns added (they cannot be listed by label).
#[derive(Default)]
struct Added(Mutex<Vec<DebugPod>>);

fn added(state: &AppState) -> Arc<Added> {
    state.ext::<Added>()
}

pub async fn debug_container(state: &AppState, req: &DebugRequest) -> Result<String> {
    let obj = &req.obj_ref;
    require_pod(obj)?;
    check_image(&req.image)?;
    deny_read_only(state, &obj.context)?;
    let session = state.session(&obj.context).await?;
    let path = api_path(&obj.gvr, obj.ns(), Some(&obj.name));
    let pod = session.get(&path).await?;
    if let Some("Succeeded" | "Failed") = pod["status"]["phase"].as_str() {
        return Err(BackendError::invalid(format!("pod {} has ended; debug a copy instead", obj.name)));
    }
    let target = req.target.as_deref().filter(|t| !t.is_empty());
    if let Some(t) = target
        && !names(&pod, "containers").iter().any(|c| c == t)
    {
        return Err(BackendError::invalid(format!("pod {} has no container {}", obj.name, cleaned(t))));
    }
    let taken = names(&pod, "ephemeralContainers");
    let name = loop {
        let n = format!("{EPHEMERAL_PREFIX}{}", suffix());
        if !taken.contains(&n) {
            break n;
        }
    };
    let body = json!({ "spec": { "ephemeralContainers": [ephemeral_container(&name, &req.image, target)] } });
    session.send_json(Method::PATCH, &format!("{path}/ephemeralcontainers"), STRATEGIC_MERGE, &body).await?;

    let started = Instant::now();
    loop {
        let pod = session.get(&path).await?;
        match ephemeral_state(&pod, &name) {
            EphemeralState::Running(at) => {
                let entry = DebugPod {
                    context: obj.context.clone(),
                    namespace: obj.ns().unwrap_or_default().to_string(),
                    name: obj.name.clone(),
                    source: obj.name.clone(),
                    kind: DebugPodKind::Ephemeral,
                    container: Some(name.clone()),
                    created_at: at,
                };
                lock(&added(state).0).push(entry);
                return Ok(name);
            }
            EphemeralState::Waiting { reason, message } if FATAL_WAITING.contains(&reason.as_str()) => {
                return Err(BackendError::new(
                    0,
                    "DebugFailed",
                    format!("{name}: {reason}: {}. It stays in the pod (ephemeral containers cannot be removed).", cleaned(&message)),
                ));
            }
            EphemeralState::Terminated { reason, code } => {
                let code = code.map(|c| format!(" (exit {c})")).unwrap_or_default();
                return Err(BackendError::new(0, "DebugFailed", format!("{name} ended at once: {}{code}", cleaned(&reason))));
            }
            _ => {}
        }
        if started.elapsed() >= WAIT_RUNNING {
            return Err(BackendError::new(
                0,
                "Timeout",
                format!("{name} is not running after {}s; it stays in the pod (ephemeral containers cannot be removed)", WAIT_RUNNING.as_secs()),
            ));
        }
        tokio::time::sleep(POLL).await;
    }
}

// ───────────────────────── debug copies ─────────────────────────

/// A label value: at most 63 characters of `[A-Za-z0-9._-]`, alphanumeric at both ends.
pub fn label_value(s: &str) -> String {
    let kept: String = s.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')).take(63).collect();
    kept.trim_matches(|c: char| !c.is_ascii_alphanumeric()).to_string()
}

/// `<source>-debug-<suffix>`, at most 63 characters (a hostname).
pub fn copy_name(source: &str, suffix: &str) -> String {
    let tail = format!("-debug-{suffix}");
    let head: String = source.chars().take(63 - tail.len()).collect();
    format!("{}{tail}", head.trim_end_matches(['-', '.']))
}

/// The copy `debug_copy` creates, and the container its shell opens in. Pure.
///
/// Every label is dropped (an orphan pod that matches a ReplicaSet's selector is adopted, and the
/// ReplicaSet then deletes a pod to get back to its count), as are owner references, the node,
/// probes and ephemeral containers. The target container (or the first) sleeps instead of running
/// its command; with `image` a `kns-debug` container sharing the process namespace is added.
pub fn sanitize_copy(pod: &Json, name: &str, image: Option<&str>, target: Option<&str>) -> Result<(Json, String)> {
    let source = pod["metadata"]["name"].as_str().ok_or_else(|| BackendError::invalid("pod without a name"))?;
    let namespace = pod["metadata"]["namespace"].as_str().unwrap_or_default();
    let mut spec = match &pod["spec"] {
        Json::Object(m) => m.clone(),
        _ => return Err(BackendError::invalid("pod without a spec")),
    };
    let containers = names(pod, "containers");
    let target = match target.filter(|t| !t.is_empty()) {
        Some(t) if containers.iter().any(|c| c == t) => t.to_string(),
        Some(t) => return Err(BackendError::invalid(format!("pod {source} has no container {}", cleaned(t)))),
        None => containers.first().cloned().ok_or_else(|| BackendError::invalid("pod without containers"))?,
    };

    for key in ["nodeName", "ephemeralContainers"] {
        spec.remove(key);
    }
    spec.insert("restartPolicy".into(), json!("Never"));
    spec.insert("activeDeadlineSeconds".into(), json!(COPY_DEADLINE_SECONDS));
    for list in ["containers", "initContainers"] {
        if let Some(Json::Array(cs)) = spec.get_mut(list) {
            for c in cs.iter_mut().filter_map(Json::as_object_mut) {
                for probe in ["livenessProbe", "readinessProbe", "startupProbe"] {
                    c.remove(probe);
                }
                if list == "containers" && c.get("name").and_then(Json::as_str) == Some(target.as_str()) {
                    c.insert("command".into(), json!(SLEEP));
                    c.remove("args");
                }
            }
        }
    }
    let mut shell = target;
    if let Some(image) = image.filter(|i| !i.is_empty()) {
        check_image(image)?;
        let all: Vec<String> = containers.iter().chain(names(pod, "initContainers").iter()).cloned().collect();
        let mut extra = COPY_CONTAINER.to_string();
        let mut i = 1;
        while all.contains(&extra) {
            extra = format!("{COPY_CONTAINER}-{i}");
            i += 1;
        }
        if let Some(Json::Array(cs)) = spec.get_mut("containers") {
            cs.push(json!({ "name": extra, "image": image, "command": SLEEP, "stdin": true, "tty": true }));
        }
        spec.insert("shareProcessNamespace".into(), json!(true));
        shell = extra;
    }

    let mut labels = Map::new();
    labels.insert(DEBUG_LABEL.into(), json!("true"));
    labels.insert(SOURCE_LABEL.into(), json!(label_value(source)));
    let copy = json!({
        "apiVersion": "v1",
        "kind": "Pod",
        "metadata": {
            "name": name,
            "namespace": namespace,
            "labels": labels,
            "annotations": { SOURCE_ANNOTATION: source, CONTAINER_ANNOTATION: shell },
        },
        "spec": spec,
    });
    Ok((copy, shell))
}

fn copy_entry(context: &str, pod: &Json) -> Option<DebugPod> {
    let meta = &pod["metadata"];
    let text = |v: &Json| v.as_str().map(str::to_string);
    let toolbox = meta["labels"][TOOLBOX_LABEL].as_str() == Some("true");
    Some(DebugPod {
        context: context.to_string(),
        namespace: text(&meta["namespace"])?,
        name: text(&meta["name"])?,
        source: text(&meta["annotations"][SOURCE_ANNOTATION])
            .or_else(|| text(&meta["labels"][SOURCE_LABEL]))
            .unwrap_or_default(),
        kind: if toolbox { DebugPodKind::Toolbox } else { DebugPodKind::Copy },
        container: text(&meta["annotations"][CONTAINER_ANNOTATION]),
        created_at: text(&meta["creationTimestamp"]).unwrap_or_default(),
    })
}

pub async fn debug_copy(state: &AppState, obj: &ObjRef, image: Option<&str>, target: Option<&str>) -> Result<DebugPod> {
    require_pod(obj)?;
    deny_read_only(state, &obj.context)?;
    let session = state.session(&obj.context).await?;
    let pod = session.get(&api_path(&obj.gvr, obj.ns(), Some(&obj.name))).await?;
    let name = copy_name(&obj.name, &suffix());
    let (copy, _) = sanitize_copy(&pod, &name, image, target)?;
    let created = session.send_json(Method::POST, &api_path(&obj.gvr, obj.ns(), None), JSON, &copy).await?;
    copy_entry(&obj.context, &created).ok_or_else(|| BackendError::internal("the API server answered without the pod"))
}

pub async fn debug_pods_list(state: &AppState, context: &str) -> Result<Vec<DebugPod>> {
    let session = state.session(context).await?;
    if !ctxflags::effective(state, context).map(|f| f.read_only).unwrap_or(true) {
        sweep_cluster_bindings(&session, None).await;
    }
    let uri = with_query(&api_path(&pods_gvr(), None, None), &[("labelSelector", &format!("{DEBUG_LABEL}=true"))]);
    let mut out: Vec<DebugPod> = match session.get(&uri).await {
        Ok(list) => list["items"]
            .as_array()
            .map(|items| {
                items.iter().filter(|p| p["metadata"]["deletionTimestamp"].is_null()).filter_map(|p| copy_entry(context, p)).collect()
            })
            .unwrap_or_default(),
        // listing pods in every namespace may be forbidden; the ephemeral list still works
        Err(e) if e.code == 403 => Vec::new(),
        Err(e) => return Err(e),
    };
    let mine: Vec<DebugPod> = lock(&added(state).0).iter().filter(|p| p.context == context).cloned().collect();
    let mut gone = Vec::new();
    for p in mine {
        let path = api_path(&pods_gvr(), Some(&p.namespace), Some(&p.name));
        match session.get(&path).await {
            Ok(pod) if pod["status"]["ephemeralContainerStatuses"].as_array().is_some_and(|a| {
                a.iter().any(|s| s["name"].as_str() == p.container.as_deref() && s["state"]["terminated"].is_null())
            }) =>
            {
                out.push(p)
            }
            // the pod is gone or the container ended: forget it
            Ok(_) => gone.push(p),
            Err(e) if e.code == 404 => gone.push(p),
            Err(_) => out.push(p),
        }
    }
    if !gone.is_empty() {
        lock(&added(state).0).retain(|p| !gone.contains(p));
    }
    out.sort_by(|a, b| (&a.namespace, &a.name).cmp(&(&b.namespace, &b.name)));
    Ok(out)
}

pub async fn debug_pod_delete(state: &AppState, obj: &ObjRef) -> Result<()> {
    require_pod(obj)?;
    deny_read_only(state, &obj.context)?;
    let session = state.session(&obj.context).await?;
    let path = api_path(&obj.gvr, obj.ns(), Some(&obj.name));
    let pod = session.get(&path).await?;
    if pod["metadata"]["labels"][DEBUG_LABEL].as_str() != Some("true") {
        return Err(BackendError::invalid(format!("{} is not a kns debug copy (no {DEBUG_LABEL}=true label)", obj.name)));
    }
    session.send(Method::DELETE, &path, Some(JSON), None).await?;
    if pod["metadata"]["labels"][TOOLBOX_LABEL].as_str() == Some("true")
        && let Some(ns) = obj.ns()
    {
        sweep_cluster_bindings(&session, Some((ns, &obj.name))).await;
    }
    Ok(())
}

// ───────────────────────── toolbox pods ─────────────────────────

pub const TOOLBOX_LABEL: &str = "kns.dev/toolbox";
pub const TOOLBOX_PREFIX: &str = "kns-toolbox-";
pub const TOOLBOX_CONTAINER: &str = "toolbox";
/// Where the setup writes its log, the ready mark and the shell launcher (an emptyDir).
pub const TOOLBOX_DIR: &str = "/kns";
pub const MAX_TOOLBOX_MINUTES: u32 = 24 * 60;
/// A distro image may still be pulling: longer than an ephemeral container's wait.
const WAIT_TOOLBOX: Duration = Duration::from_secs(180);

/// The container's command when something is to be installed: writes the shell launcher, installs
/// zsh (with Oh My Zsh, two plugins and the `kns` theme), the common tools, kubectl and Claude Code
/// (with its settings and a CLAUDE.md about the pod), marks the setup done and sleeps.
/// Arguments: seconds, zsh, tools, claude, kubectl (each 0/1); the rest comes from `KNS_*` env.
pub const TOOLBOX_SETUP: &str = include_str!("toolbox-setup.sh");

/// A DNS label (namespace) or subdomain (node name).
fn dns_name(s: &str, max: usize, dots: bool) -> bool {
    !s.is_empty()
        && s.len() <= max
        && s.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || (dots && c == '.'))
        && s.starts_with(|c: char| c.is_ascii_alphanumeric())
        && s.ends_with(|c: char| c.is_ascii_alphanumeric())
}

pub const TOOLBOX_POD_LABEL: &str = "kns.dev/toolbox-pod";
/// Where the API key Secret is mounted in the pod, and its file there.
pub const TOOLBOX_KEY_DIR: &str = "/run/kns-secrets";
pub const TOOLBOX_KEY_FILE: &str = "/run/kns-secrets/anthropic-api-key";
pub const TOOLBOX_NS_LABEL: &str = "kns.dev/toolbox-namespace";
const MERGE_PATCH: &str = "application/merge-patch+json";

fn access_name(a: ToolboxAccess) -> &'static str {
    match a {
        ToolboxAccess::None => "none",
        ToolboxAccess::ReadNamespace => "readNamespace",
        ToolboxAccess::ReadCluster => "readCluster",
        ToolboxAccess::WriteNamespace => "writeNamespace",
    }
}

fn mode_name(m: ClaudeMode) -> &'static str {
    match m {
        ClaudeMode::Default => "default",
        ClaudeMode::AcceptEdits => "acceptEdits",
        ClaudeMode::BypassPermissions => "bypassPermissions",
    }
}

/// Checks a request before anything is created. Pure.
pub fn check_toolbox(req: &ToolboxRequest) -> Result<()> {
    check_image(&req.image)?;
    if !dns_name(&req.namespace, 63, false) {
        return Err(BackendError::invalid("not a namespace name"));
    }
    if req.minutes == 0 || req.minutes > MAX_TOOLBOX_MINUTES {
        return Err(BackendError::invalid(format!("lifetime: 1 to {MAX_TOOLBOX_MINUTES} minutes")));
    }
    if let Some(n) = req.node.as_deref().map(str::trim).filter(|n| !n.is_empty())
        && !dns_name(n, 253, true)
    {
        return Err(BackendError::invalid("not a node name"));
    }
    if req.api_key && !req.claude {
        return Err(BackendError::invalid("the API key is for Claude Code: turn Claude Code on"));
    }
    if req.claude && req.claude_mode == ClaudeMode::BypassPermissions && req.access == ToolboxAccess::WriteNamespace {
        return Err(BackendError::invalid("Claude Code without permission prompts only with no or read access to the cluster"));
    }
    Ok(())
}

/// The ServiceAccount and bindings a toolbox with cluster access gets, as (gvr, namespace, object).
/// Namespaced ones are made dependents of the pod after it exists; the ClusterRoleBinding cannot
/// be (a cluster-scoped object has no namespaced owner), so kns deletes it. Pure.
///
/// Reading is the built-in `view` ClusterRole: every namespaced object but Secrets (and RBAC).
/// Writing adds a Role for the usual workload objects, never Secrets or RBAC; a pod it creates can
/// still mount a Secret of the namespace, which the docs and the CLAUDE.md say.
pub fn toolbox_rbac(name: &str, ns: &str, access: ToolboxAccess) -> Vec<(Gvr, Option<String>, Json)> {
    if access == ToolboxAccess::None {
        return Vec::new();
    }
    let labels = json!({
        TOOLBOX_LABEL: "true",
        TOOLBOX_POD_LABEL: name,
        TOOLBOX_NS_LABEL: ns,
        "app.kubernetes.io/managed-by": "kns",
    });
    let meta = |n: &str, namespaced: bool| {
        let mut m = json!({ "name": n, "labels": labels });
        if namespaced {
            m["namespace"] = json!(ns);
        }
        m
    };
    let subject = json!([{ "kind": "ServiceAccount", "name": name, "namespace": ns }]);
    let role_ref = |kind: &str, role: &str| json!({ "apiGroup": "rbac.authorization.k8s.io", "kind": kind, "name": role });
    let rbac = |resource: &str| Gvr::new("rbac.authorization.k8s.io", "v1", resource);
    let mut out = vec![(
        Gvr::new("", "v1", "serviceaccounts"),
        Some(ns.to_string()),
        json!({ "apiVersion": "v1", "kind": "ServiceAccount", "metadata": meta(name, true), "automountServiceAccountToken": true }),
    )];
    if access == ToolboxAccess::ReadCluster {
        let crb = format!("{name}-{ns}");
        let crb: String = crb.chars().take(253).collect();
        out.push((
            rbac("clusterrolebindings"),
            None,
            json!({ "apiVersion": "rbac.authorization.k8s.io/v1", "kind": "ClusterRoleBinding", "metadata": meta(&crb, false), "roleRef": role_ref("ClusterRole", "view"), "subjects": subject }),
        ));
        return out;
    }
    out.push((
        rbac("rolebindings"),
        Some(ns.to_string()),
        json!({ "apiVersion": "rbac.authorization.k8s.io/v1", "kind": "RoleBinding", "metadata": meta(&format!("{name}-view"), true), "roleRef": role_ref("ClusterRole", "view"), "subjects": subject }),
    ));
    if access == ToolboxAccess::WriteNamespace {
        let all = json!(["get", "list", "watch", "create", "update", "patch", "delete", "deletecollection"]);
        let rules = json!([
            { "apiGroups": [""], "resources": ["pods", "services", "endpoints", "configmaps", "persistentvolumeclaims", "events"], "verbs": all },
            { "apiGroups": [""], "resources": ["pods/log"], "verbs": ["get", "list", "watch"] },
            { "apiGroups": [""], "resources": ["pods/exec", "pods/portforward", "pods/attach"], "verbs": ["get", "create"] },
            { "apiGroups": ["apps"], "resources": ["deployments", "statefulsets", "daemonsets", "replicasets", "deployments/scale", "statefulsets/scale", "replicasets/scale"], "verbs": all },
            { "apiGroups": ["batch"], "resources": ["jobs", "cronjobs"], "verbs": all },
            { "apiGroups": ["networking.k8s.io"], "resources": ["ingresses", "networkpolicies"], "verbs": all },
            { "apiGroups": ["autoscaling"], "resources": ["horizontalpodautoscalers"], "verbs": all },
            { "apiGroups": ["policy"], "resources": ["poddisruptionbudgets"], "verbs": all },
        ]);
        let role = format!("{name}-write");
        out.push((
            rbac("roles"),
            Some(ns.to_string()),
            json!({ "apiVersion": "rbac.authorization.k8s.io/v1", "kind": "Role", "metadata": meta(&role, true), "rules": rules }),
        ));
        out.push((
            rbac("rolebindings"),
            Some(ns.to_string()),
            json!({ "apiVersion": "rbac.authorization.k8s.io/v1", "kind": "RoleBinding", "metadata": meta(&role, true), "roleRef": role_ref("Role", &role), "subjects": subject }),
        ));
    }
    out
}

/// The Secret holding the API key for a toolbox (`<pod>-anthropic`), made a dependent of the pod
/// once it exists. Pure; the key is never logged or put in an error.
pub fn toolbox_key_secret(name: &str, ns: &str, key: &str) -> Json {
    json!({
        "apiVersion": "v1",
        "kind": "Secret",
        "type": "Opaque",
        "metadata": {
            "name": format!("{name}-anthropic"),
            "namespace": ns,
            "labels": { TOOLBOX_LABEL: "true", TOOLBOX_POD_LABEL: name, "app.kubernetes.io/managed-by": "kns" },
        },
        "stringData": { "anthropic-api-key": key },
    })
}

/// The setup script with Unix line endings, whatever the checkout did to it (a Windows checkout
/// may have made them CRLF, which `sh` in the pod would choke on).
fn setup_script() -> String {
    TOOLBOX_SETUP.replace('\r', "")
}

/// The pod `toolbox_create` creates. Pure.
///
/// No Service links, no privilege escalation, the runtime's seccomp profile; a service account
/// token only with cluster access (its own ServiceAccount, see `toolbox_rbac`). It runs as the
/// image's user (root in most distro images, so a package manager works). `restartPolicy: Never`
/// and `activeDeadlineSeconds` end it after its lifetime at the latest. `expires` (RFC3339) and
/// the context name are for the CLAUDE.md.
pub fn toolbox_pod(name: &str, req: &ToolboxRequest, expires: &str) -> Result<Json> {
    check_toolbox(req)?;
    let node = req.node.as_deref().map(str::trim).filter(|n| !n.is_empty());
    let seconds = u64::from(req.minutes) * 60;
    let api = req.access != ToolboxAccess::None;
    let setup = req.zsh || req.tools || req.claude || api;
    let flag = |on: bool| if on { "1" } else { "0" };
    let command = if setup {
        json!(["sh", "-c", setup_script(), "kns-toolbox", seconds.to_string(), flag(req.zsh), flag(req.tools), flag(req.claude), flag(api)])
    } else {
        json!(["sleep", seconds.to_string()])
    };
    let mut container = json!({
        "name": TOOLBOX_CONTAINER,
        "image": req.image,
        "command": command,
        "stdin": true,
        "tty": true,
        "env": [
            { "name": "KNS_TOOLBOX", "value": "1" },
            { "name": "KNS_NAMESPACE", "valueFrom": { "fieldRef": { "fieldPath": "metadata.namespace" } } },
            { "name": "KNS_POD", "valueFrom": { "fieldRef": { "fieldPath": "metadata.name" } } },
            { "name": "KNS_CONTEXT", "value": cleaned(&req.context) },
            { "name": "KNS_IMAGE", "value": req.image },
            { "name": "KNS_EXPIRES", "value": expires },
            { "name": "KNS_ACCESS", "value": access_name(req.access) },
            { "name": "KNS_CLAUDE_MODE", "value": mode_name(req.claude_mode) },
        ],
        "resources": {
            "requests": { "cpu": "50m", "memory": "128Mi" },
            // a package manager resolving a few dozen packages (dnf) needs room
            "limits": { "memory": "2Gi" },
        },
        "securityContext": { "allowPrivilegeEscalation": false },
    });
    if req.claude && req.claude_mode == ClaudeMode::BypassPermissions
        && let Some(env) = container["env"].as_array_mut()
    {
        // Claude Code refuses to skip permission prompts as root outside a sandbox; this pod is one
        env.push(json!({ "name": "IS_SANDBOX", "value": "1" }));
    }
    if setup {
        container["volumeMounts"] = json!([{ "name": "kns", "mountPath": TOOLBOX_DIR }]);
    }
    let key = req.claude && req.api_key;
    if key {
        // a file, not an env var: Claude Code reads it through apiKeyHelper, and the sandbox and a
        // Read deny keep commands and tools from reading it
        if let Some(mounts) = container["volumeMounts"].as_array_mut() {
            mounts.push(json!({ "name": "anthropic", "mountPath": TOOLBOX_KEY_DIR, "readOnly": true }));
        }
        if let Some(env) = container["env"].as_array_mut() {
            env.push(json!({ "name": "KNS_API_KEY_FILE", "value": TOOLBOX_KEY_FILE }));
        }
    }
    let mut spec = json!({
        "containers": [container],
        "restartPolicy": "Never",
        "activeDeadlineSeconds": seconds,
        "automountServiceAccountToken": api,
        "enableServiceLinks": false,
        "terminationGracePeriodSeconds": 1,
        "securityContext": { "seccompProfile": { "type": "RuntimeDefault" } },
    });
    if setup {
        spec["volumes"] = json!([{ "name": "kns", "emptyDir": {} }]);
    }
    if key && let Some(vols) = spec["volumes"].as_array_mut() {
        vols.push(json!({ "name": "anthropic", "secret": { "secretName": format!("{name}-anthropic"), "defaultMode": 0o400 } }));
    }
    if let Some(n) = node {
        spec["nodeName"] = json!(n);
    }
    if api {
        spec["serviceAccountName"] = json!(name);
    }
    Ok(json!({
        "apiVersion": "v1",
        "kind": "Pod",
        "metadata": {
            "name": name,
            "namespace": req.namespace,
            "labels": {
                DEBUG_LABEL: "true",
                TOOLBOX_LABEL: "true",
                "app.kubernetes.io/managed-by": "kns",
            },
            "annotations": { SOURCE_ANNOTATION: req.image, CONTAINER_ANNOTATION: TOOLBOX_CONTAINER },
        },
        "spec": spec,
    }))
}

/// Why a toolbox pod will not run, or None while it may still start.
fn toolbox_failure(pod: &Json) -> Option<String> {
    let status = &pod["status"];
    if let Some(phase @ ("Failed" | "Succeeded")) = status["phase"].as_str() {
        let reason = status["reason"].as_str().or(status["message"].as_str()).unwrap_or_default();
        return Some(format!("the pod ended ({phase}{}{})", if reason.is_empty() { "" } else { ": " }, cleaned(reason)));
    }
    let waiting = status["containerStatuses"].as_array()?.iter().find_map(|c| c["state"]["waiting"].as_object())?;
    let reason = waiting.get("reason").and_then(Json::as_str).unwrap_or_default();
    FATAL_WAITING.contains(&reason).then(|| {
        let message = waiting.get("message").and_then(Json::as_str).unwrap_or_default();
        format!("{reason}: {}", cleaned(message))
    })
}

/// Why the pod is still pending (unschedulable and the like), for the timeout message.
fn pending_reason(pod: &Json) -> String {
    pod["status"]["conditions"]
        .as_array()
        .and_then(|cs| cs.iter().find(|c| c["status"].as_str() == Some("False") && c["message"].is_string()))
        .and_then(|c| c["message"].as_str())
        .map(|m| format!(": {}", cleaned(m)))
        .unwrap_or_default()
}

/// Deletes what `toolbox_rbac` made for a pod (best effort: on a failed start).
async fn delete_rbac(session: &crate::session::Session, made: &[(Gvr, Option<String>, String)]) {
    for (gvr, ns, n) in made.iter().rev() {
        let _ = session.send(Method::DELETE, &api_path(gvr, ns.as_deref(), Some(n)), Some(JSON), None).await;
    }
}

/// ClusterRoleBindings of toolboxes whose pod is gone or has ended (cluster-scoped, so the
/// garbage collector does not take them with the pod). Best effort: listing may be forbidden.
async fn sweep_cluster_bindings(session: &crate::session::Session, only_pod: Option<(&str, &str)>) {
    let gvr = Gvr::new("rbac.authorization.k8s.io", "v1", "clusterrolebindings");
    let selector = match only_pod {
        Some((ns, pod)) => format!("{TOOLBOX_LABEL}=true,{TOOLBOX_POD_LABEL}={pod},{TOOLBOX_NS_LABEL}={ns}"),
        None => format!("{TOOLBOX_LABEL}=true"),
    };
    let Ok(list) = session.get(&with_query(&api_path(&gvr, None, None), &[("labelSelector", &selector)])).await else { return };
    for crb in list["items"].as_array().into_iter().flatten() {
        let (Some(name), Some(pod), Some(ns)) = (
            crb["metadata"]["name"].as_str(),
            crb["metadata"]["labels"][TOOLBOX_POD_LABEL].as_str(),
            crb["metadata"]["labels"][TOOLBOX_NS_LABEL].as_str(),
        ) else {
            continue;
        };
        let stale = only_pod.is_some()
            || match session.get(&api_path(&pods_gvr(), Some(ns), Some(pod))).await {
                Ok(p) => matches!(p["status"]["phase"].as_str(), Some("Succeeded" | "Failed")) || !p["metadata"]["deletionTimestamp"].is_null(),
                Err(e) => e.code == 404,
            };
        if stale {
            let _ = session.send(Method::DELETE, &api_path(&gvr, None, Some(name)), Some(JSON), None).await;
        }
    }
}

pub async fn toolbox_create(state: &AppState, req: &ToolboxRequest) -> Result<DebugPod> {
    deny_read_only(state, &req.context)?;
    check_toolbox(req)?;
    if matches!(req.access, ToolboxAccess::ReadCluster | ToolboxAccess::WriteNamespace) && ctxflags::effective(state, &req.context)?.protected {
        return Err(BackendError::new(0, "Protected", format!("{} is protected: a toolbox there may only read its namespace", req.context)));
    }
    let name = format!("{TOOLBOX_PREFIX}{}", suffix());
    let expires = jiff::Timestamp::now()
        .checked_add(jiff::SignedDuration::from_secs(i64::from(req.minutes) * 60))
        .map(|t| t.strftime("%Y-%m-%d %H:%M UTC").to_string())
        .unwrap_or_default();
    let pod = toolbox_pod(&name, req, &expires)?;
    let session = state.session(&req.context).await?;

    // the ServiceAccount (and the key's Secret) must exist before the pod that names them
    let mut made: Vec<(Gvr, Option<String>, String)> = Vec::new();
    if req.claude && req.api_key {
        let key = crate::apikey::get()?.ok_or_else(|| BackendError::invalid("no API key stored: add one in Settings → Toolbox"))?;
        let secret = toolbox_key_secret(&name, &req.namespace, &key);
        let sgvr = Gvr::new("", "v1", "secrets");
        session
            .send_json(Method::POST, &api_path(&sgvr, Some(&req.namespace), None), JSON, &secret)
            .await
            .map_err(|e| BackendError::new(e.code, "ToolboxFailed", format!("the API key Secret: {}", e.message)))?;
        made.push((sgvr, Some(req.namespace.clone()), format!("{name}-anthropic")));
    }
    for (gvr, ns, obj) in toolbox_rbac(&name, &req.namespace, req.access) {
        let n = obj["metadata"]["name"].as_str().unwrap_or_default().to_string();
        if let Err(e) = session.send_json(Method::POST, &api_path(&gvr, ns.as_deref(), None), JSON, &obj).await {
            delete_rbac(&session, &made).await;
            return Err(BackendError::new(e.code, "ToolboxFailed", format!("{} {n}: {}", gvr.resource, e.message)));
        }
        made.push((gvr, ns, n));
    }
    let gvr = pods_gvr();
    let created = match session.send_json(Method::POST, &api_path(&gvr, Some(&req.namespace), None), JSON, &pod).await {
        Ok(p) => p,
        Err(e) => {
            delete_rbac(&session, &made).await;
            return Err(e);
        }
    };
    // the namespaced RBAC objects go with the pod
    if let Some(uid) = created["metadata"]["uid"].as_str() {
        let owner = json!({ "metadata": { "ownerReferences": [{ "apiVersion": "v1", "kind": "Pod", "name": name, "uid": uid }] } });
        for (g, ns, n) in made.iter().filter(|(_, ns, _)| ns.is_some()) {
            let _ = session.send_json(Method::PATCH, &api_path(g, ns.as_deref(), Some(n)), MERGE_PATCH, &owner).await;
        }
    }
    let path = api_path(&gvr, Some(&req.namespace), Some(&name));
    let fail = |message: String| async {
        // a pod that cannot run is of no use: do not leave it behind
        let _ = session.send(Method::DELETE, &path, Some(JSON), None).await;
        delete_rbac(&session, &made).await;
        Err(BackendError::new(0, "ToolboxFailed", message))
    };
    let started = Instant::now();
    loop {
        let pod = session.get(&path).await?;
        if pod["status"]["phase"].as_str() == Some("Running") {
            return copy_entry(&req.context, &pod).ok_or_else(|| BackendError::internal("the API server answered without the pod"));
        }
        if let Some(why) = toolbox_failure(&pod) {
            return fail(format!("{name}: {why}. The pod was deleted.")).await;
        }
        if started.elapsed() >= WAIT_TOOLBOX {
            return fail(format!("{name} is not running after {}s{}. The pod was deleted.", WAIT_TOOLBOX.as_secs(), pending_reason(&pod))).await;
        }
        tokio::time::sleep(POLL).await;
    }
}

// ───────────────────────── snippets ─────────────────────────

/// Reads from an open stream into `out` until EOF, at most `cap` bytes in total across streams.
async fn drain<R: AsyncRead + Unpin>(stream: &mut Option<R>, buf: &mut [u8]) -> Option<usize> {
    let reader = stream.as_mut()?;
    match reader.read(buf).await {
        Ok(n) if n > 0 => Some(n),
        _ => {
            *stream = None;
            Some(0)
        }
    }
}

/// Exit code from the exec status: `Success` is 0, a failure carries it in `details.causes`.
pub fn exit_code(status: &Status) -> (Option<i32>, Option<String>) {
    if status.status.as_deref() == Some("Success") {
        return (Some(0), None);
    }
    let code = status
        .details
        .as_ref()
        .and_then(|d| d.causes.as_ref())
        .and_then(|causes| causes.iter().find(|c| c.reason.as_deref() == Some("ExitCode")))
        .and_then(|c| c.message.as_deref()?.trim().parse().ok());
    let message = if code.is_none() { status.message.clone().filter(|m| !m.is_empty()) } else { None };
    (code, message)
}

/// Cleans and redacts raw snippet output.
pub fn redact_output(raw: &[u8]) -> (String, crate::ipc::RedactionReport) {
    let mut r = Redactor::new();
    let text = r.text(&clean_untrusted(&String::from_utf8_lossy(raw), MAX_LINE));
    (text, r.report())
}

pub async fn snippet_run(state: &AppState, req: &SnippetRunRequest) -> Result<SnippetOutput> {
    let obj = &req.obj_ref;
    require_pod(obj)?;
    if req.command.trim().is_empty() || req.command.len() > MAX_COMMAND {
        return Err(BackendError::invalid("snippet command is empty or too long"));
    }
    let limit = Duration::from_secs(u64::from(req.timeout_seconds.unwrap_or(DEFAULT_TIMEOUT).clamp(1, MAX_TIMEOUT)));
    let session = state.session(&obj.context).await?;
    let pods: Api<Pod> = Api::namespaced(session.client.clone(), obj.ns().unwrap_or_default());
    let params = AttachParams {
        container: req.container.clone().filter(|c| !c.is_empty()),
        stdin: false,
        stdout: true,
        stderr: true,
        tty: false,
        ..Default::default()
    };
    let started = Instant::now();
    let command = vec!["sh".to_string(), "-c".to_string(), req.command.clone()];
    let mut process = timed(pods.exec(&obj.name, command, &params)).await?;
    let (mut stdout, mut stderr) = (process.stdout(), process.stderr());
    let status = process.take_status();

    let mut raw: Vec<u8> = Vec::new();
    let mut truncated = false;
    let read = async {
        let (mut a, mut b) = (vec![0u8; 16 * 1024], vec![0u8; 16 * 1024]);
        while stdout.is_some() || stderr.is_some() {
            let n = tokio::select! {
                Some(n) = drain(&mut stdout, &mut a) => (n, true),
                Some(n) = drain(&mut stderr, &mut b) => (n, false),
                else => break,
            };
            let chunk = if n.1 { &a[..n.0] } else { &b[..n.0] };
            let room = MAX_OUTPUT.saturating_sub(raw.len());
            raw.extend_from_slice(&chunk[..chunk.len().min(room)]);
            if chunk.len() > room {
                truncated = true;
                break;
            }
        }
    };
    let timed_out = tokio::time::timeout(limit, read).await.is_err();
    let (mut code, mut message) = (None, None);
    if timed_out {
        truncated = true;
        message = Some(format!("timed out after {}s", limit.as_secs()));
    } else if !truncated && let Some(s) = status {
        match tokio::time::timeout(Duration::from_secs(5), s).await {
            Ok(Some(s)) => (code, message) = exit_code(&s),
            _ => message = Some("no exit status (connection closed)".into()),
        }
    } else if truncated {
        message = Some(format!("output cut at {} KiB", MAX_OUTPUT / 1024));
    }
    drop(process);
    let (output, redactions) = redact_output(&raw);
    Ok(SnippetOutput {
        output,
        exit_code: code,
        message: message.map(|m| cleaned(&m)),
        truncated,
        millis: started.elapsed().as_millis() as u64,
        redactions,
    })
}

pub mod cmd {
    use crate::ipc::{DebugPod, DebugRequest, ObjRef, Result, SnippetOutput, SnippetRunRequest, ToolboxRequest};
    use crate::state::AppState;

    #[tauri::command]
    pub async fn debug_container(state: tauri::State<'_, AppState>, req: DebugRequest) -> Result<String> {
        super::debug_container(&state, &req).await
    }

    #[tauri::command]
    pub async fn debug_copy(
        state: tauri::State<'_, AppState>,
        obj_ref: ObjRef,
        image: Option<String>,
        target: Option<String>,
    ) -> Result<DebugPod> {
        super::debug_copy(&state, &obj_ref, image.as_deref(), target.as_deref()).await
    }

    /// A toolbox pod from a distro image; returns once it runs.
    #[tauri::command]
    pub async fn toolbox_create(state: tauri::State<'_, AppState>, req: ToolboxRequest) -> Result<DebugPod> {
        super::toolbox_create(&state, &req).await
    }

    #[tauri::command]
    pub async fn debug_pods_list(state: tauri::State<'_, AppState>, context: String) -> Result<Vec<DebugPod>> {
        super::debug_pods_list(&state, &context).await
    }

    /// Deletes a kns debug copy (only pods labelled `kns.dev/debug=true`).
    #[tauri::command]
    pub async fn debug_pod_delete(state: tauri::State<'_, AppState>, obj_ref: ObjRef) -> Result<()> {
        super::debug_pod_delete(&state, &obj_ref).await
    }

    /// Runs one snippet as a single exec; the output is cleaned and redacted here.
    #[tauri::command]
    pub async fn snippet_run(state: tauri::State<'_, AppState>, req: SnippetRunRequest) -> Result<SnippetOutput> {
        super::snippet_run(&state, &req).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(name: &str) -> Json {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/debug").join(name);
        serde_json::from_str(&std::fs::read_to_string(&path).expect("fixture")).expect("json")
    }

    #[test]
    fn copy_matches_the_fixture() {
        let pod = fixture("crashy.pod.json");
        let (copy, shell) = sanitize_copy(&pod, "crashy-7d9f-debug-ab1c2", None, None).expect("copy");
        assert_eq!(shell, "app");
        assert_eq!(copy, fixture("crashy.copy.expected.json"));
    }

    #[test]
    fn copy_drops_every_label_owner_node_and_probe() {
        let pod = fixture("crashy.pod.json");
        let (copy, _) = sanitize_copy(&pod, "x-debug-aaaaa", None, None).expect("copy");
        let text = copy.to_string();
        for gone in ["ownerReferences", "pod-template-hash", "livenessProbe", "readinessProbe", "startupProbe", "nodeName", "resourceVersion", "uid", "\"status\"", "ephemeralContainers", "crash-loop"] {
            assert!(!text.contains(gone), "{gone} survived: {text}");
        }
        assert_eq!(copy["metadata"]["labels"], json!({ DEBUG_LABEL: "true", SOURCE_LABEL: "crashy-7d9f" }));
        assert_eq!(copy["spec"]["restartPolicy"], "Never");
        assert_eq!(copy["spec"]["activeDeadlineSeconds"], COPY_DEADLINE_SECONDS);
        assert_eq!(copy["spec"]["containers"][0]["command"], json!(SLEEP));
        // the sidecar keeps its own command
        assert_eq!(copy["spec"]["containers"][1]["command"], json!(["/proxy"]));
    }

    #[test]
    fn copy_with_image_adds_a_sharing_debug_container() {
        let pod = fixture("crashy.pod.json");
        let (copy, shell) = sanitize_copy(&pod, "x-debug-aaaaa", Some("busybox:1.37.0"), Some("sidecar")).expect("copy");
        assert_eq!(shell, COPY_CONTAINER);
        assert_eq!(copy["spec"]["shareProcessNamespace"], true);
        let cs = copy["spec"]["containers"].as_array().unwrap();
        assert_eq!(cs.len(), 3);
        assert_eq!(cs[2]["image"], "busybox:1.37.0");
        assert_eq!(cs[1]["command"], json!(SLEEP), "the target sleeps");
        assert!(cs[1].get("args").is_none());
        assert_eq!(copy["metadata"]["annotations"][CONTAINER_ANNOTATION], COPY_CONTAINER);
    }

    #[test]
    fn copy_refuses_unknown_target_and_bad_image() {
        let pod = fixture("crashy.pod.json");
        assert!(sanitize_copy(&pod, "x", None, Some("nope")).is_err());
        assert!(sanitize_copy(&pod, "x", Some("busy box"), None).is_err());
        assert!(sanitize_copy(&json!({ "metadata": { "name": "a" } }), "x", None, None).is_err());
    }

    #[test]
    fn names_fit_in_63() {
        let long = "a".repeat(80);
        let n = copy_name(&long, "abcde");
        assert!(n.len() <= 63 && n.ends_with("-debug-abcde"), "{n}");
        assert_eq!(copy_name("web-1", "abcde"), "web-1-debug-abcde");
        assert_eq!(label_value(&format!("{}-x", "b".repeat(70))).len(), 63);
        assert_eq!(label_value("-a.b-"), "a.b");
        assert_eq!(suffix().len(), 5);
    }

    fn toolbox_req(zsh: bool) -> ToolboxRequest {
        ToolboxRequest {
            context: "c".into(),
            namespace: "team-a".into(),
            image: "ubuntu:24.04".into(),
            minutes: 60,
            zsh,
            tools: zsh,
            claude: false,
            claude_mode: ClaudeMode::Default,
            api_key: false,
            access: ToolboxAccess::None,
            node: None,
        }
    }

    #[test]
    fn toolbox_pod_is_listed_and_contained() {
        let pod = toolbox_pod("kns-toolbox-abcde", &toolbox_req(false), "2026-12-16 10:00 UTC").expect("pod");
        assert_eq!(pod["metadata"]["labels"][DEBUG_LABEL], "true");
        assert_eq!(pod["metadata"]["labels"][TOOLBOX_LABEL], "true");
        assert_eq!(pod["metadata"]["namespace"], "team-a");
        let spec = &pod["spec"];
        assert_eq!(spec["activeDeadlineSeconds"], 3600);
        assert_eq!(spec["restartPolicy"], "Never");
        assert_eq!(spec["automountServiceAccountToken"], false);
        assert_eq!(spec["enableServiceLinks"], false);
        assert!(spec.get("nodeName").is_none() && spec.get("volumes").is_none());
        let c = &spec["containers"][0];
        assert_eq!(c["command"], json!(["sleep", "3600"]));
        assert_eq!(c["securityContext"]["allowPrivilegeEscalation"], false);
        let entry = copy_entry("c", &pod).expect("entry");
        assert_eq!(entry.kind, DebugPodKind::Toolbox);
        assert_eq!(entry.container.as_deref(), Some(TOOLBOX_CONTAINER));
        assert_eq!(entry.source, "ubuntu:24.04");
    }

    #[test]
    fn toolbox_with_zsh_runs_the_setup() {
        let mut req = toolbox_req(true);
        req.node = Some("node-1.example".into());
        req.minutes = 240;
        let pod = toolbox_pod("kns-toolbox-abcde", &req, "x").expect("pod");
        let c = &pod["spec"]["containers"][0];
        assert_eq!(c["command"], json!(["sh", "-c", setup_script(), "kns-toolbox", "14400", "1", "1", "0", "0"]));
        assert_eq!(c["env"][1]["valueFrom"]["fieldRef"]["fieldPath"], "metadata.namespace");
        assert_eq!(c["volumeMounts"][0]["mountPath"], TOOLBOX_DIR);
        assert_eq!(pod["spec"]["volumes"][0]["emptyDir"], json!({}));
        assert_eq!(pod["spec"]["nodeName"], "node-1.example");
        // LF only, also from a Windows checkout that made the file CRLF
        let script = setup_script();
        assert!(!script.contains('\r'));
        assert!(script.contains("touch /kns/ready") && script.ends_with("exec sleep \"$1\"\n"), "{}", &script[script.len() - 40..]);
        // tools without zsh still run the setup
        req.zsh = false;
        let pod = toolbox_pod("kns-toolbox-abcde", &req, "x").expect("pod");
        assert_eq!(pod["spec"]["containers"][0]["command"][6], "1");
        assert_eq!(pod["spec"]["containers"][0]["command"][5], "0");
    }

    #[test]
    fn toolbox_refuses_bad_input() {
        let bad = |f: fn(&mut ToolboxRequest)| {
            let mut r = toolbox_req(false);
            f(&mut r);
            toolbox_pod("x", &r, "x").is_err()
        };
        assert!(bad(|r| r.image = "a b".into()));
        assert!(bad(|r| r.namespace = "Team".into()));
        assert!(bad(|r| r.namespace = "-a".into()));
        assert!(bad(|r| r.minutes = 0));
        assert!(bad(|r| r.minutes = MAX_TOOLBOX_MINUTES + 1));
        assert!(bad(|r| r.node = Some("no de".into())));
        assert!(bad(|r| {
            r.claude = true;
            r.claude_mode = ClaudeMode::BypassPermissions;
            r.access = ToolboxAccess::WriteNamespace;
        }));
        assert!(!bad(|r| r.node = Some("  ".into())));
    }

    #[test]
    fn toolbox_with_claude_and_access() {
        let mut req = toolbox_req(false);
        req.claude = true;
        req.claude_mode = ClaudeMode::BypassPermissions;
        req.access = ToolboxAccess::ReadNamespace;
        let pod = toolbox_pod("kns-toolbox-abcde", &req, "2026-12-16 10:00 UTC").expect("pod");
        let spec = &pod["spec"];
        assert_eq!(spec["serviceAccountName"], "kns-toolbox-abcde");
        assert_eq!(spec["automountServiceAccountToken"], true);
        let c = &spec["containers"][0];
        assert_eq!(c["command"].as_array().unwrap()[5..], [json!("0"), json!("0"), json!("1"), json!("1")]);
        let env = c["env"].as_array().unwrap();
        let var = |n: &str| env.iter().find(|e| e["name"] == n).map(|e| e["value"].clone());
        assert_eq!(var("KNS_ACCESS"), Some(json!("readNamespace")));
        assert_eq!(var("KNS_CLAUDE_MODE"), Some(json!("bypassPermissions")));
        assert_eq!(var("KNS_EXPIRES"), Some(json!("2026-12-16 10:00 UTC")));
        assert_eq!(var("IS_SANDBOX"), Some(json!("1")));
        // no access: no token, no account
        req.access = ToolboxAccess::None;
        let pod = toolbox_pod("kns-toolbox-abcde", &req, "x").expect("pod");
        assert_eq!(pod["spec"]["automountServiceAccountToken"], false);
        assert!(pod["spec"].get("serviceAccountName").is_none());
    }

    #[test]
    fn toolbox_api_key_is_a_mounted_secret() {
        let mut req = toolbox_req(true);
        req.api_key = true;
        assert!(toolbox_pod("kns-toolbox-abcde", &req, "x").is_err(), "the key needs Claude Code");
        req.claude = true;
        let pod = toolbox_pod("kns-toolbox-abcde", &req, "x").expect("pod");
        let c = &pod["spec"]["containers"][0];
        assert!(c["env"].to_string().contains(TOOLBOX_KEY_FILE));
        assert!(!c["env"].to_string().contains("ANTHROPIC_API_KEY"), "the key is not an env var");
        assert_eq!(c["volumeMounts"][1], json!({ "name": "anthropic", "mountPath": TOOLBOX_KEY_DIR, "readOnly": true }));
        assert_eq!(pod["spec"]["volumes"][1]["secret"]["secretName"], "kns-toolbox-abcde-anthropic");
        let secret = toolbox_key_secret("kns-toolbox-abcde", "shop", "sk-ant-test");
        assert_eq!(secret["stringData"]["anthropic-api-key"], "sk-ant-test");
        assert_eq!(secret["metadata"]["labels"][TOOLBOX_POD_LABEL], "kns-toolbox-abcde");
        // without the key: no mount
        req.api_key = false;
        let pod = toolbox_pod("kns-toolbox-abcde", &req, "x").expect("pod");
        assert!(!pod.to_string().contains("anthropic"));
    }

    #[test]
    fn toolbox_rbac_per_access() {
        let kinds = |a| toolbox_rbac("kns-toolbox-abcde", "shop", a).iter().map(|(_, _, o)| o["kind"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert!(kinds(ToolboxAccess::None).is_empty());
        assert_eq!(kinds(ToolboxAccess::ReadNamespace), ["ServiceAccount", "RoleBinding"]);
        assert_eq!(kinds(ToolboxAccess::ReadCluster), ["ServiceAccount", "ClusterRoleBinding"]);
        assert_eq!(kinds(ToolboxAccess::WriteNamespace), ["ServiceAccount", "RoleBinding", "Role", "RoleBinding"]);
        let read = toolbox_rbac("kns-toolbox-abcde", "shop", ToolboxAccess::ReadCluster);
        let crb = &read[1].2;
        assert_eq!(crb["roleRef"]["name"], "view");
        assert_eq!(crb["metadata"]["name"], "kns-toolbox-abcde-shop");
        assert_eq!(crb["metadata"]["labels"][TOOLBOX_POD_LABEL], "kns-toolbox-abcde");
        assert_eq!(crb["subjects"][0]["namespace"], "shop");
        assert!(read[1].1.is_none(), "cluster-scoped");
        let write = toolbox_rbac("kns-toolbox-abcde", "shop", ToolboxAccess::WriteNamespace);
        let rules = write[2].2["rules"].to_string();
        assert!(!rules.contains("secrets") && !rules.contains("rbac") && !rules.contains("serviceaccounts"), "{rules}");
        assert_eq!(write[3].2["roleRef"]["kind"], "Role");
    }

    #[test]
    fn toolbox_failures() {
        assert_eq!(toolbox_failure(&json!({ "status": { "phase": "Pending" } })), None);
        let pull = json!({ "status": { "phase": "Pending", "containerStatuses": [{ "state": { "waiting": { "reason": "ImagePullBackOff", "message": "not found" } } }] } });
        assert_eq!(toolbox_failure(&pull).as_deref(), Some("ImagePullBackOff: not found"));
        let creating = json!({ "status": { "containerStatuses": [{ "state": { "waiting": { "reason": "ContainerCreating" } } }] } });
        assert_eq!(toolbox_failure(&creating), None);
        assert!(toolbox_failure(&json!({ "status": { "phase": "Failed", "reason": "DeadlineExceeded" } })).unwrap().contains("DeadlineExceeded"));
        let unsched = json!({ "status": { "conditions": [{ "type": "PodScheduled", "status": "False", "message": "0/3 nodes are available" }] } });
        assert_eq!(pending_reason(&unsched), ": 0/3 nodes are available");
    }

    #[test]
    fn ephemeral_container_shape() {
        let c = ephemeral_container("kns-debug-abcde", "nicolaka/netshoot:v0.13", Some("main"));
        assert_eq!(
            c,
            json!({ "name": "kns-debug-abcde", "image": "nicolaka/netshoot:v0.13", "stdin": true, "tty": true, "terminationMessagePolicy": "File", "targetContainerName": "main" })
        );
        assert!(ephemeral_container("n", "i", None).get("targetContainerName").is_none());
    }

    #[test]
    fn ephemeral_states() {
        let pod = |state: Json| json!({ "status": { "ephemeralContainerStatuses": [{ "name": "kns-debug-a", "state": state }] } });
        assert_eq!(ephemeral_state(&json!({}), "kns-debug-a"), EphemeralState::Pending);
        assert_eq!(
            ephemeral_state(&pod(json!({ "running": { "startedAt": "2026-11-22T10:00:00Z" } })), "kns-debug-a"),
            EphemeralState::Running("2026-11-22T10:00:00Z".into())
        );
        assert_eq!(
            ephemeral_state(&pod(json!({ "waiting": { "reason": "ImagePullBackOff", "message": "nope" } })), "kns-debug-a"),
            EphemeralState::Waiting { reason: "ImagePullBackOff".into(), message: "nope".into() }
        );
        assert_eq!(
            ephemeral_state(&pod(json!({ "terminated": { "reason": "Error", "exitCode": 1 } })), "kns-debug-a"),
            EphemeralState::Terminated { reason: "Error".into(), code: Some(1) }
        );
        assert_eq!(ephemeral_state(&pod(json!({ "running": {} })), "other"), EphemeralState::Pending);
    }

    #[test]
    fn images() {
        assert!(check_image("busybox:1.37.0").is_ok());
        assert!(check_image("ghcr.io/a/b@sha256:abc").is_ok());
        for bad in ["", "a b", "a\nb", &"x".repeat(256)] {
            assert!(check_image(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn snippet_output_is_redacted() {
        let raw = b"HOME=/root\nDB_PASSWORD=hunter2-s3cr3t\nDATABASE_URL=postgres://app:pw-s3cr3t@db.kns-spike.svc:5432/app\nAPI_TOKEN=tok-s3cr3t\n\x1b[31mred\x1b[0m\n";
        let (text, report) = redact_output(raw);
        for secret in ["hunter2-s3cr3t", "pw-s3cr3t", "tok-s3cr3t", "\x1b"] {
            assert!(!text.contains(secret), "{secret} leaked: {text}");
        }
        assert!(text.contains("HOME=/root"));
        assert!(text.contains("red"));
        assert!(report.count >= 3, "{report:?}");
    }

    #[test]
    fn exit_codes() {
        let ok = Status { status: Some("Success".into()), ..Default::default() };
        assert_eq!(exit_code(&ok), (Some(0), None));
        let failed: Status = serde_json::from_value(json!({
            "status": "Failure", "message": "command terminated with non-zero exit code",
            "details": { "causes": [{ "reason": "ExitCode", "message": "127" }] }
        }))
        .unwrap();
        assert_eq!(exit_code(&failed), (Some(127), None));
        let no_code: Status = serde_json::from_value(json!({ "status": "Failure", "message": "exec failed" })).unwrap();
        assert_eq!(exit_code(&no_code), (None, Some("exec failed".into())));
    }
}
