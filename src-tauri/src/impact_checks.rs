//! Pure checks shared by kns-tui and the agent tools. Neither caller needs to retain
//! environment values, arguments or an entire manifest in its report.
use std::collections::{BTreeMap, BTreeSet};

use serde::Serialize;
use serde_json::Value;

pub(super) fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
pub(super) fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

pub(super) fn address_pattern(name: &str, namespace: &str) -> Option<regex::Regex> {
    let host = format!(r"(?i)(?:^|://|[,;=\s@]){}(?:\.{}(?:\.svc(?:\.[a-z0-9.-]+)?)?)?(?:[:/?#,;\s]|$)", regex::escape(name), regex::escape(namespace));
    regex::Regex::new(&host).ok()
}

pub(super) fn mentions_service(obj: &Value, pattern: &regex::Regex) -> bool {
    let spec = &obj["spec"]["template"]["spec"];
    list(&spec["containers"]).iter().chain(list(&spec["initContainers"])).any(|container| {
        list(&container["env"]).iter().any(|e| pattern.is_match(s(&e["value"])))
            || list(&container["args"]).iter().chain(list(&container["command"])).any(|arg| pattern.is_match(s(arg)))
    })
}

// Promotion never copies values across contexts. Only names of declared keys and bindings
// are compared. Missing source-only dependencies may intentionally differ in the target.
pub(super) type References = BTreeMap<(&'static str, String), BTreeMap<String, bool>>;

pub(super) fn configuration(candidate: &Value, candidate_only: bool, refs: &mut References) -> BTreeSet<String> {
    let mut env = BTreeSet::new();
    let mut collect = |resource: &'static str, item: &Value| {
        let Some(name) = item["name"].as_str().or_else(|| item["secretName"].as_str()) else {
            return;
        };
        let required = !candidate_only && item["optional"] != true;
        let keys = refs.entry((resource, name.to_string())).or_default();
        for k in std::iter::once(s(&item["key"])).chain(list(&item["items"]).iter().map(|i| s(&i["key"]))) {
            *keys.entry(k.into()).or_default() |= required;
        }
    };
    let spec = &candidate["spec"]["template"]["spec"];
    for container in list(&spec["containers"]).iter().chain(list(&spec["initContainers"])) {
        for e in list(&container["env"]) {
            env.insert(format!("{}/{}", s(&container["name"]), s(&e["name"])));
            collect("secrets", &e["valueFrom"]["secretKeyRef"]);
            collect("configmaps", &e["valueFrom"]["configMapKeyRef"]);
        }
        for e in list(&container["envFrom"]) {
            collect("secrets", &e["secretRef"]);
            collect("configmaps", &e["configMapRef"]);
        }
    }
    for volume in list(&spec["volumes"]) {
        for source in std::iter::once(volume).chain(list(&volume["projected"]["sources"])) {
            collect("secrets", &source["secret"]);
            collect("configmaps", &source["configMap"]);
        }
    }
    for pull in list(&spec["imagePullSecrets"]) {
        collect("secrets", pull);
    }
    env
}

#[derive(Serialize)]
pub(super) struct Rollout {
    pub level: &'static str,
    pub reason: &'static str,
    pub desired: u64,
    pub ready: u64,
    pub updated: u64,
    pub available: Option<u64>,
}

pub(super) fn rollout(deployment: &Value) -> Rollout {
    let state = &deployment["status"];
    let want = deployment["spec"]["replicas"].as_u64().unwrap_or(1);
    let ready = state["readyReplicas"].as_u64().unwrap_or(0);
    let updated = state["updatedReplicas"].as_u64().unwrap_or(0);
    let observed = state["observedGeneration"].as_u64();
    let generation = deployment["metadata"]["generation"].as_u64();
    let complete = ready == want && updated == want && state["replicas"] == want && state["availableReplicas"] == want;
    let stuck = list(&state["conditions"])
        .iter()
        .any(|c| c["type"] == "Progressing" && c["status"] == "False" || c["type"] == "ReplicaFailure" && c["status"] == "True");
    let (level, reason) = if stuck {
        ("risk", "Failure condition")
    } else if observed.is_none() || generation.is_none() {
        ("unknown", "Generation unknown")
    } else if deployment["spec"]["paused"] == true {
        ("review", "Rollout paused")
    } else if observed != generation {
        ("review", "Generation not current")
    } else if want == 0 {
        ("review", "Scaled to zero")
    } else if complete {
        ("ok", "Rollout complete")
    } else {
        ("review", "Rollout incomplete")
    };
    Rollout { level, reason, desired: want, ready, updated, available: state["availableReplicas"].as_u64() }
}
