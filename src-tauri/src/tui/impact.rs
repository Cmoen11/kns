//! Read-only previews through the same socket calls the desktop uses. Never output a whole
//! object, a Secret value, a draft or an environment value, even with --json.
use std::{
    collections::BTreeSet,
    sync::mpsc::Receiver,
    time::{Duration, Instant},
};

use serde::Serialize;
use serde_json::{Value, json};

#[path = "../impact_checks.rs"]
mod checks;
use checks::{References, configuration, list, s};

use super::{Fail, connect, cwd_project, flags};
use crate::{
    client::{Client, Msg, RpcError, Tag},
    edit, model,
};

pub(super) const USAGE: &str = "kns-tui whatif ns/resource/name [delete | scale N | edit FILE] [-c context] [--sample] [--json]
kns-tui promote ns/deployment-name --to context [-c source-context] [--json]

Preview only. No apply, deletion, scaling, promotion or pull request.
whatif defaults to a deletion preview. edit compares a local YAML file with the live object.
--sample opts into one cat of /proc/net/{tcp,tcp6,udp,udp6} in one running pod.
promote compares the same Deployment in two kube contexts. Catalog and GitHub are optional.
-c/--context defaults to .kns.toml or the current kube context.

  kns-tui whatif shop/svc/web --json
  kns-tui whatif shop/deploy/web scale 0
  kns-tui whatif shop/deploy/web edit web.yaml
  kns-tui promote shop/shop-orders -c test --to prod";

#[derive(Debug, PartialEq)]
enum Change {
    Delete,
    Scale(u32),
    Edit(String),
    Promote(String),
}

struct Request {
    ns: String,
    resource: String,
    name: String,
    context: Option<String>,
    change: Change,
    sample: bool,
    json: bool,
}

fn parse(command: &str, args: &[String]) -> Result<Request, Fail> {
    let opts = ["-c", "--context", "--to"];
    let f = flags(args, &opts);
    if !f.tail.is_empty()
        || f.switches.iter().any(|s| !matches!(s.as_str(), "--json" | "--sample"))
        || f.pairs.iter().any(|(k, v)| !opts.contains(&k.as_str()) || v.is_empty() || v.starts_with('-'))
        || args.last().is_some_and(|s| opts.contains(&s.as_str()))
    {
        return Err(Fail::Usage("unknown option or missing value".into()));
    }
    let Some((target, rest)) = f.rest.split_first() else {
        return Err(Fail::Usage("missing target".into()));
    };
    let promotion = command == "promote";
    let (ns, resource, name) = match target.split('/').collect::<Vec<_>>().as_slice() {
        [n, d] if promotion => (*n, "deployments", *d),
        [n, r, d] if !promotion || matches!(*r, "deploy" | "deployment" | "deployments") => (*n, *r, *d),
        _ => return Err(Fail::Usage("expected ns/resource/name, or ns/name for promote".into())),
    };
    if [ns, resource, name]
        .iter()
        .any(|s| s.is_empty() || matches!(*s, "." | "..") || !s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.')))
    {
        return Err(Fail::Usage("invalid object reference".into()));
    }
    let sample = f.has(&["--sample"]);
    let change = match (promotion, f.get(&["--to"]), rest) {
        (true, Some(c), []) if !sample => Change::Promote(c),
        (true, _, _) => return Err(Fail::Usage("promote requires --to target-context and the Deployment name".into())),
        (false, None, []) => Change::Delete,
        (false, None, [op]) if op == "delete" => Change::Delete,
        (false, None, [op, n]) if op == "scale" => {
            Change::Scale(n.parse::<u32>().ok().filter(|x| *x <= i32::MAX as u32).ok_or_else(|| Fail::Usage("expected a non-negative replica count".into()))?)
        }
        (false, None, [op, file]) if op == "edit" => Change::Edit(file.clone()),
        _ => return Err(Fail::Usage("expected delete, scale N or edit FILE".into())),
    };
    Ok(Request { ns: ns.into(), resource: resource.into(), name: name.into(), context: f.get(&["-c", "--context"]), change, sample, json: f.has(&["--json"]) })
}

fn cleaned(text: &str) -> String {
    model::clean_log(text).chars().filter(|c| !c.is_control() && !matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')).take(800).collect()
}

#[derive(Serialize, Default)]
struct Report {
    title: String,
    findings: Vec<Finding>,
}
#[derive(Serialize)]
struct Finding {
    level: &'static str,
    check: String,
    detail: String,
}
impl Report {
    fn push(&mut self, level: &'static str, check: &str, detail: &str) {
        self.findings.push(Finding { level, check: cleaned(check), detail: cleaned(detail) });
    }
}

fn object(context: &str, ns: &str, group: &str, resource: &str, name: &str) -> Value {
    json!({"context":context, "namespace":ns, "gvr":{"group":group,"version":"v1","resource":resource},"name":name})
}
fn read(c: &Client, reference: &Value) -> Result<Value, RpcError> {
    c.call("get_json_masked", json!({"objRef":reference, "salt":rand::random::<u128>().to_string()}))
}

fn edits(path: &str, current: &Value, out: &mut Report) -> Result<Value, Fail> {
    if current["kind"] == "Secret" {
        return Err(Fail::Usage("Secret edits are excluded from previews".into()));
    }
    let text = std::fs::read_to_string(path).map_err(|e| Fail::Error(format!("cannot open manifest ({})", e.kind())))?;
    let mut docs = edit::parse_docs(&text).map_err(|_| Fail::Usage("expected valid YAML".into()))?;
    if docs.len() != 1 {
        return Err(Fail::Usage("expected one manifest".into()));
    }
    let next = docs.remove(0);
    if ["/apiVersion", "/kind", "/metadata/name", "/metadata/namespace"].iter().any(|p| next.pointer(p) != current.pointer(p)) {
        return Err(Fail::Usage("the manifest must identify the selected object, including namespace".into()));
    }
    for path in ["spec", "data", "binaryData"] {
        let a = &current[path];
        let b = &next[path];
        let keys = [a, b].into_iter().filter_map(Value::as_object).flat_map(|o| o.keys()).collect::<BTreeSet<_>>();
        for key in keys {
            if a.get(key) != b.get(key) {
                out.push("review", &format!("{path}.{key}"), "field differs in local manifest");
            }
        }
    }
    out.push("info", "Scope", "Local comparison only. Omitted fields and server defaults can differ from the result of apply.");
    Ok(next)
}

fn route_checks(map: &Value, current: &Value, change: &Change, edit: Option<&Value>, out: &mut Report) {
    let kind = s(&current["kind"]);
    let ns = &current["metadata"]["namespace"];
    let name = &current["metadata"]["name"];
    let workload = format!("{kind}/{}", s(name));
    let svc = kind == "Service";
    let mut hits = 0;
    for e in list(&map["entries"]) {
        let path = format!("{} {}", s(&e["host"]), s(&e["path"]));
        let src = &e["source"];
        if src["kind"] == kind && src["namespace"] == *ns && src["name"] == *name {
            hits += 1;
            out.push("review", &path, "route declared by this object");
        }
        for b in list(&e["backends"]) {
            if b["namespace"] != *ns || !(svc && b["service"] == *name || b["workload"] == workload) {
                continue;
            }
            let port = s(&b["port"]);
            let has_port =
                |obj: &Value| list(&obj["spec"]["ports"]).iter().any(|p| p["name"] == port || p["port"].as_u64().is_some_and(|n| n.to_string() == port));
            let lost = svc && (matches!(change, Change::Delete) || edit.is_some_and(|after| has_port(current) && !has_port(after)));
            let level = if lost && b["problem"].is_null() && b["weight"] != 0 { "risk" } else { "review" };
            let effect = if lost { "would lose this backend" } else { "check endpoints" };
            out.push(level, &path, &format!("{}:{port} · {} ready · {effect}", s(&b["service"]), b["ready"]));
            hits += 1;
        }
    }
    if hits == 0 {
        out.push("info", "Routes", "No matching backend in the HTTP and gRPC snapshot");
    }
    for note in list(&map["notes"]) {
        out.push("unknown", "Routes", s(note));
    }
}

// Take the first snapshot and release the watch even when the caller lacks list permission.
fn snapshot(c: &Client, rx: &Receiver<Msg>, query: Value, epoch: u64) -> Option<Value> {
    let tag = Tag { kind: "impact", epoch };
    let id = c.call_stream(tag.clone(), "subscribe_table", json!({"query":query})).ok()?;
    let deadline = Instant::now() + Duration::from_secs(10);
    let event = loop {
        match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(Msg::Stream { tag: t, event }) if t == tag && event["type"] == "snapshot" => break Some(event),
            Ok(Msg::Stream { tag: t, event }) if t == tag && matches!(s(&event["state"]), "error" | "forbidden") => break None,
            Err(_) | Ok(Msg::Closed) => break None,
            _ => {}
        }
    };
    if let Some(id) = id.as_str() {
        c.stop(id);
    }
    event
}

fn clients(c: &Client, rx: &Receiver<Msg>, req: &Request, context: &str, out: &mut Report) {
    let Some(pattern) = checks::address_pattern(&req.name, &req.ns) else {
        out.push("unknown", "Workload references", "Unable to check addresses");
        return;
    };
    let mut checked = 0;
    let mut listed = 0;
    for (epoch, resource) in ["deployments", "statefulsets", "daemonsets"].iter().enumerate() {
        let query = json!({"context":context,"namespace":req.ns,"gvr":{"group":"apps","version":"v1","resource":resource}});
        let Some(snapshot) = snapshot(c, rx, query, epoch as u64) else {
            out.push("unknown", resource, "Could not list references");
            continue;
        };
        for row in list(&snapshot["rows"]) {
            listed += 1;
            if listed > 40 {
                continue;
            }
            let name = s(&row["name"]);
            let Ok(obj) = read(c, &object(context, &req.ns, "apps", resource, name)) else {
                continue;
            };
            checked += 1;
            if checks::mentions_service(&obj, &pattern) {
                out.push("review", &format!("{resource}/{name}"), "Possible Service address in env or arguments");
            }
        }
    }
    out.push(
        if checked == listed { "info" } else { "unknown" },
        "Workload references",
        &format!("{checked}/{listed} listed in this namespace checked (limit 40)"),
    );
}

fn whatif(c: &Client, rx: &Receiver<Msg>, req: &Request, context: &str) -> Result<Report, Fail> {
    let resources = c.call("discover", json!({"context":context}))?;
    let known = list(&resources).iter().filter_map(model::Res::from_value).collect::<Vec<_>>();
    let res = model::lookup(&known, &req.resource).filter(|r| r.namespaced).ok_or_else(|| Fail::Usage("choose a known namespaced resource".into()))?;
    let reference = json!({"context":context,"gvr":res.gvr(),"namespace":req.ns,"name":req.name});
    let obj = read(c, &reference)?;
    let mut out = Report::default();
    let mut after = None;
    let op = match &req.change {
        Change::Scale(n) => {
            if !matches!(res.kind.as_str(), "Deployment" | "ReplicaSet" | "StatefulSet" | "ReplicationController") {
                return Err(Fail::Usage("select a scalable workload".into()));
            }
            out.push(if *n == 0 { "risk" } else { "review" }, "Desired replicas", &format!("{} → {n}", obj["spec"]["replicas"]));
            "Scale"
        }
        Change::Edit(path) => {
            after = Some(edits(path, &obj, &mut out)?);
            "Edit"
        }
        _ => "Delete",
    };
    out.title = cleaned(&format!("{op} preview · {context} · {}/{}/{}", req.ns, res.kind, req.name));
    if let Some(owner) = edit::gitops_owner(&obj) {
        out.push("review", &owner, "Reconciliation may restore the declared state");
    }
    if matches!(res.kind.as_str(), "Service" | "Deployment" | "ReplicaSet" | "StatefulSet" | "DaemonSet" | "Ingress" | "HTTPRoute" | "GRPCRoute") {
        match c.call("route_map", json!({"req":{"context":context,"namespaces":[req.ns]}})) {
            Ok(map) => route_checks(&map, &obj, &req.change, after.as_ref(), &mut out),
            Err(_) => out.push("unknown", "Routes", "Route map unavailable"),
        }
    }
    if res.is("", "services") {
        clients(c, rx, req, context, &mut out);
    }
    match c.call("relations", json!({"objRef":reference})) {
        Ok(root) => {
            for child in list(&root["children"]) {
                let relation = s(&child["relation"]);
                let level = if matches!(relation, "owner" | "owned") { "review" } else { "info" };
                out.push(level, &format!("{}/{}", s(&child["kind"]), s(&child["ref"]["name"])), &format!("{relation} · {}", s(&child["status"])));
            }
        }
        Err(_) => out.push("unknown", "Relations", "Related objects unavailable"),
    }
    if req.sample {
        let pods = c.call("pods_for", json!({"objRef":reference}))?;
        if let Some(p) = list(&pods).iter().find(|p| p["phase"] == "Running") {
            let pod = object(context, &req.ns, "", "pods", s(&p["name"]));
            let data = c.call("traffic_sample", json!({"req":{"ref":pod,"namespaces":[req.ns]}}))?;
            out.push("info", s(&p["name"]), &format!("{} socket records on one pod, including other paths", list(&data["connections"]).len()));
        } else {
            out.push("unknown", "Sockets", "No running pod");
        }
    }
    Ok(out)
}

fn rollout(out: &mut Report, context: &str, deployment: &Value) {
    let status = checks::rollout(deployment);
    let available = status.available.map(|n| n.to_string()).unwrap_or_else(|| "?".into());
    out.push(
        status.level,
        context,
        &format!("{} · {}/{} ready · {} updated · {available} available", status.reason, status.ready, status.desired, status.updated),
    );
    for item in list(&deployment["spec"]["template"]["spec"]["containers"]) {
        out.push("info", &format!("{context}/{}", s(&item["name"])), s(&item["image"]));
    }
}

fn environment<'a>(catalog: &'a Value, ctx: &Value) -> Option<&'a Value> {
    let mut found = None;
    let mut longest = 0;
    for cluster in list(&catalog["clusters"]) {
        for pattern in list(&cluster["contextMatch"]) {
            let needle = s(pattern).to_lowercase();
            if needle.len() <= longest {
                continue;
            }
            if [s(&ctx["name"]), s(&ctx["cluster"])].iter().any(|field| {
                let txt = field.to_lowercase();
                txt.match_indices(&needle).any(|(i, _)| {
                    !txt[..i].chars().next_back().is_some_and(|c| c.is_ascii_alphanumeric())
                        && !txt[i + needle.len()..].chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
                })
            }) {
                longest = needle.len();
                found = Some(cluster);
            }
        }
    }
    found
}

fn gitops(c: &Client, system: &Value, name: &str, sides: [(&Value, &Value); 2], out: &mut Report) -> Option<()> {
    let components = list(&system["components"]);
    let ops = components.iter().find(|c| c["gitops"]["imageFile"].is_string())?;
    let app = name.strip_prefix(s(&ops["gitops"]["appPrefix"]))?;
    let images = c.call("github_env_images", json!({"repo":ops["repo"],"imageFile":ops["gitops"]["imageFile"]})).ok()?;
    if images["truncated"] == true {
        out.push("unknown", "GitOps", "Partial image file list");
    }
    let mut versions = Vec::new();
    for (cluster, live) in sides {
        let env = cluster["environment"].as_str()?;
        let img = list(&images["images"]).iter().find(|i| i["app"] == app && i["env"] == env)?;
        let tag = img["tag"].as_str()?;
        let observed = s(&live["metadata"]["labels"][s(&cluster["labels"]["version"])]);
        let drift = !observed.is_empty() && observed.trim_start_matches('v') != tag.trim_start_matches('v');
        out.push(
            if drift { "review" } else { "info" },
            env,
            &format!("GitOps {tag}{}", if drift { format!(" differs from live {observed}") } else { String::new() }),
        );
        versions.push(tag);
    }
    let (head, base) = (versions[0], versions[1]);
    if head == base {
        return Some(());
    }
    let repo = components.iter().find(|x| x["gitops"].is_null() && (x["name"] == name || list(&x["workloads"]).iter().any(|v| v == name)))?["repo"].as_str()?;
    let diff = c.call("github_compare", json!({"repo":repo,"base":base,"head":head})).ok()?;
    let prs = list(&diff["commits"]).iter().filter_map(|k| k["pr"].as_u64()).collect::<BTreeSet<_>>();
    out.push(
        if diff["status"] == "ahead" { "info" } else { "review" },
        repo,
        &format!("{base} → {head} · {} · {} commits · linked PRs {prs:?}", s(&diff["status"]), diff["totalCommits"]),
    );
    for commit in list(&diff["commits"]) {
        let title = s(&commit["title"]).to_lowercase();
        if ["migrat", "schema", "flyway", "liquibase"].iter().any(|k| title.contains(k)) {
            out.push("review", "Possible migration in commit title", s(&commit["sha"]));
        }
    }
    Some(())
}

fn promote(c: &Client, req: &Request, context: &str, to: &str, contexts: &Value) -> Result<Report, Fail> {
    if to == context {
        return Err(Fail::Usage("choose distinct candidate and target contexts".into()));
    }
    let mut out = Report { title: cleaned(&format!("Promotion check · {}/{} · {context} → {to}", req.ns, req.name)), ..Report::default() };
    let deployment = |ctx| object(ctx, &req.ns, "apps", "deployments", &req.name);
    let candidate = read(c, &deployment(context))?;
    rollout(&mut out, context, &candidate);
    let target = match read(c, &deployment(to)) {
        Ok(t) => t,
        Err(e) if e.code == 404 => {
            out.push("risk", to, "Deployment missing in target");
            return Ok(out);
        }
        Err(e) => return Err(e.into()),
    };
    rollout(&mut out, to, &target);
    let mut refs = References::new();
    let src = configuration(&candidate, true, &mut refs);
    let dst = configuration(&target, false, &mut refs);
    for missing in src.difference(&dst) {
        out.push("review", missing, "Explicit candidate env key missing in target");
    }
    let catalog = c.call("catalog_load", json!({})).unwrap_or_default();
    let resolve = |name: &str| list(&contexts["contexts"]).iter().find(|x| x["name"] == name).and_then(|ctx| environment(&catalog, ctx));
    let mut git = None;
    if let Some(system) = list(&catalog["systems"]).iter().find(|x| x["namespace"] == req.ns) {
        for secret in list(&system["expectedSecrets"]) {
            refs.entry(("secrets", s(secret).into())).or_default().insert(String::new(), true);
        }
        if let (Some(a), Some(b)) = (resolve(context), resolve(to)) {
            git = gitops(c, system, &req.name, [(a, &candidate), (b, &target)], &mut out);
        }
    }
    if git.is_none() {
        out.push("unknown", "GitOps", "Check catalog, environment mapping, tags and GitHub access");
    }
    if refs.len() > 20 {
        out.push("unknown", "Configuration", "Only the first 20 referenced objects are checked");
    }
    for ((kind, name), keys) in refs.into_iter().take(20) {
        let label = format!("{kind}/{name}");
        match read(c, &object(to, &req.ns, "", kind, &name)) {
            Ok(obj) => {
                let mut ok = true;
                for (key, required) in keys {
                    if !key.is_empty() && obj["data"].get(&key).is_none() && obj["binaryData"].get(&key).is_none() {
                        ok = false;
                        out.push(if required { "risk" } else { "review" }, &label, &format!("Missing key {key}"));
                    }
                }
                if ok {
                    out.push("ok", &label, "Object and requested keys present");
                }
            }
            Err(e) if e.code == 404 => out.push(if keys.values().any(|k| *k) { "risk" } else { "review" }, &label, "Missing in target"),
            Err(_) => out.push("unknown", &label, "Cannot read target object"),
        }
    }
    if let Ok(pods) = c.call("pods_for", json!({"objRef":deployment(context)})) {
        let mut restarts = 0;
        let mut checked = 0;
        for pod in list(&pods).iter().take(12) {
            if let Ok(detail) = read(c, &object(context, &req.ns, "", "pods", s(&pod["name"]))) {
                let statuses = &detail["status"];
                if list(&statuses["containerStatuses"]).is_empty() {
                    continue;
                }
                checked += 1;
                restarts += list(&statuses["containerStatuses"])
                    .iter()
                    .chain(list(&statuses["initContainerStatuses"]))
                    .filter_map(|s| s["restartCount"].as_u64())
                    .sum::<u64>();
            }
        }
        out.push(
            if restarts > 0 {
                "review"
            } else if checked == 0 || checked < list(&pods).len() {
                "unknown"
            } else {
                "ok"
            },
            "Current candidate pods",
            &format!("{restarts} observed restarts across {checked}/{} pods (up to 12)", list(&pods).len()),
        );
    } else {
        out.push("unknown", "Current candidate pods", "Cannot list pods");
    }
    Ok(out)
}

pub(super) fn run(command: &str, args: &[String]) -> Result<(), Fail> {
    let req = parse(command, args)?;
    let (client, rx) = connect()?;
    let contexts = client.call("list_contexts", json!({}))?;
    let context = req
        .context
        .clone()
        .or_else(|| cwd_project().context)
        .or_else(|| contexts["current"].as_str().map(str::to_string))
        .ok_or_else(|| Fail::Usage("choose a context with -c".into()))?;
    let report = match &req.change {
        Change::Promote(to) => promote(&client, &req, &context, to, &contexts)?,
        _ => whatif(&client, &rx, &req, &context)?,
    };
    if req.json {
        println!("{}", serde_json::to_string(&report).map_err(|e| Fail::Error(e.to_string()))?);
    } else {
        println!("{} · read only", report.title);
        for f in report.findings {
            println!("{:<8} {} · {}", f.level, f.check, f.detail);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn args(text: &str) -> Vec<String> {
        text.split_whitespace().map(str::to_owned).collect()
    }

    #[test]
    fn validate_before_connecting() {
        let req = parse("whatif", &args("shop/deploy/web scale 0 -c aws/test --json")).unwrap();
        assert_eq!(req.change, Change::Scale(0));
        assert_eq!(req.context.as_deref(), Some("aws/test"));
        assert!(req.json && !req.sample);
        assert_eq!(parse("promote", &args("shop/shop-orders --to prod")).unwrap().change, Change::Promote("prod".into()));
        for invalid in ["", "a/b", "a/../x", "a/b/c scale -1", "a/b/c scale 4294967295", "a/b/c edit", "a/b/c --apply", "a/b/c --to=prod", "a/b/c -c"] {
            assert!(parse("whatif", &args(invalid)).is_err(), "{invalid}");
        }
        assert!(parse("promote", &args("shop/web")).is_err());
        assert!(parse("promote", &args("shop/svc/web --to prod")).is_err());
    }

    #[test]
    fn route_reports_respect_namespace_and_ports() {
        let obj = json!({"kind":"Service","metadata":{"namespace":"shop","name":"web"},"spec":{"ports":[{"port":80},{"port":443}]}});
        let map = json!({"entries":[{"host":"shop.test","path":"/","backends":[
            {"namespace":"shop","service":"web","port":"80","ready":2},
            {"namespace":"other","service":"web","port":"80","ready":2},
            {"namespace":"shop","service":"web","port":"443","ready":1}
        ]}],"notes":["Incomplete map"]});
        let mut out = Report::default();
        route_checks(&map, &obj, &Change::Edit("a".into()), Some(&json!({"spec":{"ports":[{"port":443}]}})), &mut out);
        assert_eq!(out.findings.len(), 3);
        assert_eq!(out.findings[0].level, "risk");
        assert_eq!(out.findings[1].level, "review");
        assert_eq!(out.findings[2].level, "unknown");
    }

    #[test]
    fn required_references_win_and_values_are_not_retained() {
        let t = json!({"spec":{"template":{"spec":{"containers":[{
            "name":"worker","env":[{"name":"LITERAL","value":"private-value"},{"name":"TOKEN","valueFrom":{"secretKeyRef":{"name":"auth","key":"token"}}}]
        }],"volumes":[{"projected":{"sources":[{"configMap":{"name":"rules","items":[{"key":"limits"}],"optional":true}}]}}]}}}});
        let mut refs = References::new();
        let keys = configuration(&t, true, &mut refs);
        assert!(!refs[&("secrets", "auth".to_string())]["token"]);
        configuration(&t, false, &mut refs);
        assert!(refs[&("secrets", "auth".to_string())]["token"]);
        assert!(!refs[&("configmaps", "rules".to_string())]["limits"]);
        assert!(!format!("{refs:?} {keys:?}").contains("private-value"));
    }

    #[test]
    fn unknown_rollout_does_not_pass() {
        let mut out = Report::default();
        rollout(&mut out, "test", &json!({}));
        rollout(
            &mut out,
            "target",
            &json!({"metadata":{"generation":3},"spec":{"replicas":1},"status":{"observedGeneration":3,"replicas":1,"readyReplicas":1,"updatedReplicas":1,"availableReplicas":1}}),
        );
        assert_eq!(out.findings[0].level, "unknown");
        assert_eq!(out.findings[1].level, "ok");
    }

    #[test]
    fn catalog_uses_longest_whole_word() {
        let catalog = json!({"clusters":[
            {"environment":"short","contextMatch":["test"]},
            {"environment":"exact","contextMatch":["eks-test"]}
        ]});
        assert_eq!(environment(&catalog, &json!({"cluster":"abc/eks-test"})).unwrap()["environment"], "exact");
        assert!(environment(&catalog, &json!({"name":"eks-tester"})).is_none());
    }
}
