//! Field ownership and revisions: mirror of `src/ipc/contract/diff.ts`. Owner D (provisional, A1).
use serde::{Deserialize, Serialize};

use crate::ipc::ObjRef;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ManagerClass {
    Flux,
    Kns,
    Kubectl,
    Controller,
    Other,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldOwner {
    pub path: String,
    pub manager: String,
    pub manager_class: ManagerClass,
    pub operation: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subresource: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Revision {
    pub id: String,
    pub revision: i64,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(rename = "ref")]
    pub obj_ref: ObjRef,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::{drift::Fixtures, fwd::fixtures::obj};

    #[test]
    fn drift() {
        let mut f = Fixtures::new("diff");
        f.add(
            "fieldOwners",
            "FieldOwner[]",
            &[ManagerClass::Flux, ManagerClass::Kns, ManagerClass::Kubectl, ManagerClass::Controller, ManagerClass::Other]
                .into_iter()
                .map(|manager_class| FieldOwner {
                    path: "/spec/replicas".into(),
                    manager: "kubectl-scale".into(),
                    manager_class,
                    operation: "Update".into(),
                    subresource: Some("scale".into()),
                    time: Some("2026-11-22T10:00:00Z".into()),
                })
                .collect::<Vec<_>>(),
        );
        f.add(
            "revisions",
            "Revision[]",
            &vec![Revision {
                id: "rs-1".into(),
                revision: 3,
                created_at: "2026-11-22T10:00:00Z".into(),
                image: Some("ghcr.io/example/api:1.4.2".into()),
                obj_ref: obj("replicasets", "default", "api-6d4f"),
            }],
        );
        f.check();
    }
}
