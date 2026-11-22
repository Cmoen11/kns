//! Forward targets: mirror of `src/ipc/contract/fwd.ts` (docs/plan-features.md §2.4).
//! Written by A1; owner B-fwd. `ForwardQuery`/`Forward` live in `forward.rs` until B-fwd moves them.
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::ipc::{Gvr, ObjRef};

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ForwardTarget {
    Pod { namespace: String, name: String },
    Service { namespace: String, name: String },
    Workload { gvr: Gvr, namespace: String, name: String },
}

impl ForwardTarget {
    pub fn namespace(&self) -> &str {
        match self {
            Self::Pod { namespace, .. } | Self::Service { namespace, .. } | Self::Workload { namespace, .. } => namespace,
        }
    }
    pub fn name(&self) -> &str {
        match self {
            Self::Pod { name, .. } | Self::Service { name, .. } | Self::Workload { name, .. } => name,
        }
    }
    /// `pod`, `service` or `workload`.
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Pod { .. } => "pod",
            Self::Service { .. } => "service",
            Self::Workload { .. } => "workload",
        }
    }
}

/// A port number, or a named port (Service port name or container port name).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PortRef {
    Number(u16),
    Name(String),
}

impl std::fmt::Display for PortRef {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Number(n) => write!(f, "{n}"),
            Self::Name(s) => f.write_str(s),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "by", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ForwardOwner {
    User,
    Agent { client: String, idle_stop_minutes: u32 },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServicePort {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub port: u16,
    pub target_port: PortRef,
    pub protocol: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_protocol: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ServiceKind {
    Postgres,
    Mysql,
    Redis,
    Memcached,
    Kafka,
    SchemaRegistry,
    Mongodb,
    Rabbitmq,
    Http,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KafkaListener {
    pub name: String,
    pub advertised: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Endpoints {
    pub ready: u32,
    pub not_ready: u32,
    pub pods: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceInfo {
    #[serde(rename = "ref")]
    pub obj_ref: ObjRef,
    #[serde(rename = "type")]
    pub type_: String,
    pub ports: Vec<ServicePort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selector: Option<BTreeMap<String, String>>,
    pub endpoints: Endpoints,
    pub kind: ServiceKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kafka_listeners: Option<Vec<KafkaListener>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetPort {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub port: u16,
    pub protocol: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardTargetInfo {
    pub target: ForwardTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_pod: Option<String>,
    pub ports: Vec<TargetPort>,
    pub ready: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// One name the proxy routes: `http://<host>:<port>/` -> a forward.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyName {
    /// `<label>.<namespace>.localhost`
    pub host: String,
    pub forward: String,
}

/// The `*.localhost` name proxy (B2, `proxy.rs`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NameProxyStatus {
    pub on: bool,
    pub port: u16,
    pub names: Vec<ProxyName>,
}

#[cfg(test)]
pub(crate) mod fixtures {
    use super::*;

    pub fn pod() -> ForwardTarget {
        ForwardTarget::Pod { namespace: "kafka".into(), name: "kafka-0".into() }
    }
    pub fn service() -> ForwardTarget {
        ForwardTarget::Service { namespace: "kafka".into(), name: "kafka".into() }
    }
    pub fn workload() -> ForwardTarget {
        ForwardTarget::Workload { gvr: Gvr::new("apps", "v1", "deployments"), namespace: "personlig".into(), name: "collector".into() }
    }
    pub fn obj(resource: &str, namespace: &str, name: &str) -> ObjRef {
        let gvr = match resource {
            "deployments" => Gvr::new("apps", "v1", "deployments"),
            other => Gvr::new("", "v1", other),
        };
        ObjRef { context: "default".into(), gvr, namespace: Some(namespace.into()), name: name.into() }
    }
}

#[cfg(test)]
mod tests {
    use super::{fixtures::*, *};
    use crate::contract::drift::Fixtures;

    #[test]
    fn drift() {
        let mut f = Fixtures::new("fwd");
        f.add("forwardTargets", "ForwardTarget[]", &vec![pod(), service(), workload()]);
        f.add("portRefs", "PortRef[]", &vec![PortRef::Number(9094), PortRef::Name("http".into())]);
        f.add(
            "forwardOwners",
            "ForwardOwner[]",
            &vec![ForwardOwner::User, ForwardOwner::Agent { client: "claude-code".into(), idle_stop_minutes: 15 }],
        );
        f.add(
            "serviceInfo",
            "ServiceInfo",
            &ServiceInfo {
                obj_ref: obj("services", "kafka", "kafka"),
                type_: "ClusterIP".into(),
                ports: vec![
                    ServicePort { name: Some("internal".into()), port: 9092, target_port: PortRef::Number(9092), protocol: "TCP".into(), app_protocol: None },
                    ServicePort { name: Some("local".into()), port: 9094, target_port: PortRef::Name("local".into()), protocol: "TCP".into(), app_protocol: Some("kafka".into()) },
                ],
                selector: Some(BTreeMap::from([("app".into(), "kafka".into())])),
                endpoints: Endpoints { ready: 1, not_ready: 0, pods: vec!["kafka-0".into()] },
                kind: ServiceKind::Kafka,
                kafka_listeners: Some(vec![KafkaListener { name: "LOCAL".into(), advertised: "localhost:9094".into(), protocol: Some("PLAINTEXT".into()) }]),
            },
        );
        f.add(
            "forwardTargetInfo",
            "ForwardTargetInfo",
            &ForwardTargetInfo {
                target: service(),
                resolved_pod: Some("kafka-0".into()),
                ports: vec![TargetPort { name: Some("local".into()), port: 9094, protocol: "TCP".into() }],
                ready: true,
                message: None,
            },
        );
        f.add(
            "nameProxyStatus",
            "NameProxyStatus",
            &NameProxyStatus { on: true, port: 7080, names: vec![ProxyName { host: "kafka-ui.kafka.localhost".into(), forward: "f3".into() }] },
        );
        f.check();
    }

    #[test]
    fn port_ref_wire() {
        assert_eq!(serde_json::from_str::<PortRef>("8080").unwrap(), PortRef::Number(8080));
        assert_eq!(serde_json::from_str::<PortRef>("\"http\"").unwrap(), PortRef::Name("http".into()));
        assert!(serde_json::from_str::<PortRef>("70000").is_err());
    }
}
