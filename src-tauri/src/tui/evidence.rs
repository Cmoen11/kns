//! Shared CLI log selection. Tag each pod's stream separately so two namespaces may have
//! identically named pods, and close every stream with the owning socket on exit.
use super::{Fail, connect, cwd_project};
use crate::{
    client::{Client, Msg, Tag},
    model,
};
use serde_json::{Value, json};
use std::{
    cell::Cell,
    sync::mpsc::{Receiver, RecvTimeoutError},
    time::{Duration, Instant},
};

pub(super) struct Session {
    pub client: Client,
    pub context: String,
    pub refs: Vec<Value>,
    pub pods: Vec<Value>,
    receiver: Receiver<Msg>,
    pending: Cell<usize>,
}

fn parse(spec: &str) -> Result<(&str, &str, &str), Fail> {
    let parts = spec.split('/').collect::<Vec<_>>();
    match parts.as_slice() {
        [ns, name] if !ns.is_empty() && !name.is_empty() => Ok((ns, "pods", name)),
        [ns, resource, name] if !ns.is_empty() && !name.is_empty() && !resource.is_empty() => {
            Ok((ns, resource, name))
        }
        _ => Err(Fail::Usage(format!(
            "expected namespace/pod or namespace/resource/name, got {spec}"
        ))),
    }
}

impl Session {
    pub fn start(context: Option<String>, targets: &[String]) -> Result<Self, Fail> {
        if targets.is_empty() || targets.len() > 8 {
            return Err(Fail::Usage("choose 1–8 targets".into()));
        }
        let specs = targets
            .iter()
            .map(|s| parse(s))
            .collect::<Result<Vec<_>, _>>()?;
        let (client, receiver) = connect()?;
        let context = match context.or_else(|| cwd_project().context) {
            Some(c) => c,
            None => client.call("list_contexts", json!({}))?["current"]
                .as_str()
                .ok_or_else(|| Fail::Usage("choose a context with -c".into()))?
                .to_owned(),
        };
        client.call("connect", json!({"context":context}))?;
        let resources = client
            .call("discover", json!({"context":context}))?
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(model::Res::from_value)
            .collect::<Vec<_>>();
        let mut refs = Vec::new();
        let mut pods = Vec::new();
        for (namespace, kind, name) in specs {
            let resource = model::lookup(&resources, kind)
                .ok_or_else(|| Fail::Usage(format!("unknown resource {kind}")))?;
            if !resource.namespaced {
                return Err(Fail::Usage("choose a namespaced resource".to_string()));
            }
            let obj = json!({"context":context, "namespace":namespace, "name":name, "gvr":resource.gvr()});
            if matches!(
                resource.resource.as_str(),
                "pods"
                    | "services"
                    | "deployments"
                    | "statefulsets"
                    | "daemonsets"
                    | "replicasets"
                    | "jobs"
            ) {
                let list = client.call("pods_for", json!({"objRef":obj}))?;
                for p in list.as_array().into_iter().flatten() {
                    if !pods
                        .iter()
                        .any(|q: &Value| q["name"] == p["name"] && q["namespace"] == p["namespace"])
                    {
                        pods.push(p.clone());
                    }
                }
            }
            refs.push(obj);
        }
        if pods.len() > 8 {
            eprintln!("kns-tui: sampling logs from 8 of {} pods", pods.len());
            pods.truncate(8);
        }
        Ok(Self {
            client,
            context,
            refs,
            pods,
            receiver,
            pending: Cell::new(0),
        })
    }

    pub fn logs(&self, tail: u32, follow: bool) -> Result<(), Fail> {
        if self.pending.get() != 0 {
            return Err(Fail::Error("logs already open".into()));
        }
        for (i, p) in self.pods.iter().enumerate() {
            let targets = p["containers"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|c| {
                    json!({
                        "namespace":p["namespace"], "pod":p["name"], "container":c
                    })
                })
                .collect::<Vec<_>>();
            if targets.is_empty() {
                continue;
            }
            self.pending.set(self.pending.get() + targets.len());
            self.client.send(Tag { kind:"evidence", epoch:i as u64 }, "stream_logs",
                json!({"query":{"context":self.context,"targets":targets,"tailLines":tail,"follow":follow,"parse":true}}));
        }
        if self.pending.get() == 0 {
            return Err(Fail::Error("no pod containers to read".into()));
        }
        Ok(())
    }

    pub fn next_logs(&self, timeout: Duration) -> Result<Option<Vec<Value>>, Fail> {
        let deadline = Instant::now() + timeout;
        while self.pending.get() > 0 {
            match self
                .receiver
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            {
                Ok(Msg::Stream { tag, event }) if tag.kind == "evidence" => match event["type"]
                    .as_str()
                {
                    Some("lines") => {
                        let mut lines = event["lines"].as_array().cloned().unwrap_or_default();
                        for line in &mut lines {
                            line["namespace"] = self.pods[tag.epoch as usize]["namespace"].clone();
                        }
                        return Ok(Some(lines));
                    }
                    Some("end") => self.pending.set(self.pending.get() - 1),
                    Some("error") => {
                        return Err(Fail::Error(format!(
                            "log stream for {}: {}",
                            event["pod"], event["message"]
                        )));
                    }
                    _ => (),
                },
                Ok(Msg::Reply { result: Err(e), .. }) => return Err(e.into()),
                Err(RecvTimeoutError::Timeout) => return Ok(Some(Vec::new())),
                Ok(Msg::Closed) | Err(RecvTimeoutError::Disconnected) => {
                    return Err(Fail::Down("kns disconnected".into()));
                }
                _ => (),
            }
        }
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_only_unambiguous_targets() {
        assert_eq!(parse("shop/orders").unwrap(), ("shop", "pods", "orders"));
        assert_eq!(
            parse("shop/deploy/orders").unwrap(),
            ("shop", "deploy", "orders")
        );
        assert!(parse("prod/shop/deploy/orders").is_err());
        assert!(parse("shop//oops").is_err());
    }
}
