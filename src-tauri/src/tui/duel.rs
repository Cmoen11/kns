//! kns-tui duel. Only the running kns opens sockets and reads the response bodies.
use std::collections::BTreeSet;

use serde_json::{Value, json};

use super::{Fail, connect, cwd_project, flags};

pub(super) const USAGE: &str = "usage:
  kns-tui duel --list [-c context] [--json]
  kns-tui duel /path --forward id|port --local port [-c context] [--ignore fields] [--save] [--json]
  kns-tui duel --suite --forward id|port --local port [-c context] [--json]

Compare two anonymous HTTP GETs through a running kns forward and 127.0.0.1.
Use only read-only test endpoints. Requests have no redirects or automatic retries.
  -c, --context     defaults to .kns.toml, then the kubeconfig's current context
  -f, --forward     active kns forward id or its listening port (see --list)
  -l, --local       port of your local app
  --ignore          comma-separated JSON keys or pointers, e.g. timestamp,/meta/id
  --save            save or update this test in :duel (includes any query string)
  --suite           repeat the cases saved in :duel for this context and target
  --json            print a machine-readable report
Exit 0 for matching successful responses, 1 for differences, masked or failed responses.";

struct Options {
    context: Option<String>,
    forward: String,
    local: u16,
    list: bool,
    save: bool,
    json: bool,
    path: Option<String>,
    ignore: String,
}

fn parse(args: &[String]) -> Result<Options, Fail> {
    let options = ["-c", "--context", "-f", "--forward", "-l", "--local", "--ignore"];
    let f = flags(args, &options);
    if let Some(k) = f.switches.iter().find(|s| !["--json", "--list", "--suite", "--save"].contains(&s.as_str())) {
        return Err(Fail::Usage(format!("unknown option {k}")));
    }
    if args.last().is_some_and(|last| options.contains(&last.as_str()))
        || f.pairs.iter().any(|(k, v)| !options.contains(&k.as_str()) || v.is_empty() || v.starts_with('-'))
        || !f.tail.is_empty()
    {
        return Err(Fail::Usage("check option names and values".into()));
    }
    let list = f.has(&["--list"]);
    let suite = f.has(&["--suite"]);
    let save = f.has(&["--save"]);
    if save && (list || suite) { return Err(Fail::Usage("--save needs a single path".into())); }
    let ignore = f.get(&["--ignore"]).unwrap_or_default();
    if ignore.encode_utf16().count() > 512 || ignore.chars().any(char::is_control) {
        return Err(Fail::Usage("--ignore takes up to 512 characters".into()));
    }
    let forward = f.get(&["-f", "--forward"]).unwrap_or_default();
    let port = f.get(&["-l", "--local"]);
    let local = port.as_deref().and_then(|s| s.parse::<u16>().ok()).unwrap_or_default();
    if list && (suite || !ignore.is_empty() || !f.rest.is_empty() || !forward.is_empty() || port.is_some()) {
        return Err(Fail::Usage("--list only takes --context and --json".into()));
    }
    if !list {
        if local == 0 || forward.is_empty() {
            return Err(Fail::Usage("use --forward <id or port> and --local <port 1-65535>".into()));
        }
        if suite {
            if !f.rest.is_empty() || !ignore.is_empty() {
                return Err(Fail::Usage("--suite uses the saved paths and ignore lists".into()));
            }
        } else if f.rest.len() != 1 || !f.rest[0].starts_with('/') || f.rest[0].starts_with("//") {
            return Err(Fail::Usage("specify one path starting with / or use --suite".into()));
        }
    }
    Ok(Options { context: f.get(&["-c", "--context"]), forward, local, list, save, json: f.has(&["--json"]), path: f.rest.first().cloned(), ignore })
}

/// Must match suiteKey in src/duel/model.ts, including named ports.
fn suite_key(f: &Value) -> String {
    let target = &f["target"];
    let kind = if target["kind"] == "workload" { json!([target["gvr"]["group"], target["gvr"]["resource"]]) } else { target["kind"].clone() };
    json!([f["context"], target["namespace"], kind, target["name"], f["remotePort"]]).to_string()
}

fn cases(stored: &Value, forward: &Value) -> Result<Vec<(String, String)>, Fail> {
    let entries = &stored["data"]["cases"][suite_key(forward)];
    let rows = entries.as_array().filter(|list| stored["schema"] == 1 && !list.is_empty() && list.len() <= 20)
        .ok_or_else(|| Fail::Error("no usable cases saved in :duel for this target".into()))?;
    rows.iter().map(|row| match (row["path"].as_str(), row["ignore"].as_str()) {
        (Some(path), Some(ignore)) if path.starts_with('/') && path.len() <= 2048 && ignore.len() <= 2048 => Ok((path.to_string(), ignore.to_string())),
        _ => Err(Fail::Error("invalid saved case".into())),
    }).collect()
}

#[derive(Default)]
struct Diff<'a> {
    skip: BTreeSet<&'a str>,
    ignored: usize,
    count: usize,
    changes: Vec<Value>,
}

fn preview(v: Option<&Value>) -> String {
    let text = v.map(ToString::to_string).unwrap_or_else(|| "— missing —".into());
    if text.chars().count() > 512 { format!("{}…", text.chars().take(512).collect::<String>()) } else { text }
}

impl Diff<'_> {
    fn visit(&mut self, a: Option<&Value>, b: Option<&Value>, path: &str) {
        if path.starts_with('/') && self.skip.contains(path) {
            self.ignored += 1;
            return;
        }
        match (a, b) {
            (Some(Value::Object(left)), Some(Value::Object(right))) => {
                for key in left.keys().chain(right.keys()).collect::<BTreeSet<_>>() {
                    if !key.starts_with('/') && self.skip.contains(key.as_str()) {
                        self.ignored += 1;
                    } else {
                        let child = format!("{}/{}", path, key.replace('~', "~0").replace('/', "~1"));
                        self.visit(left.get(key), right.get(key), &child);
                    }
                }
            }
            (Some(Value::Array(left)), Some(Value::Array(right))) => {
                for i in 0..left.len().max(right.len()) {
                    self.visit(left.get(i), right.get(i), &format!("{path}/{i}"));
                }
            }
            _ if a != b => {
                self.count += 1;
                if self.count <= 100 {
                    let field = if path.is_empty() { "Body" } else { path };
                    self.changes.push(json!({"field":field, "cluster":preview(a), "local":preview(b)}));
                }
            }
            _ => {}
        }
    }
}

fn report(path: &str, ignore: &str, mut samples: Value) -> Value {
    let mut diff = Diff { skip: ignore.split(',').map(str::trim).filter(|v| !v.is_empty()).collect(), ..Default::default() };
    let cluster = samples["cluster"]["body"].take();
    let local = samples["local"]["body"].take();
    let a = &samples["cluster"];
    let b = &samples["local"];
    let outcome = if let (Some(left), Some(right), Some(status), Some(_)) = (cluster.as_str(), local.as_str(), a["status"].as_u64(), b["status"].as_u64()) {
        diff.visit(a.get("status"), b.get("status"), "HTTP status");
        match (serde_json::from_str(left), serde_json::from_str(right)) {
            (Ok(left), Ok(right)) => diff.visit(Some(&left), Some(&right), ""),
            _ => diff.visit(Some(&cluster), Some(&local), ""),
        }
        if diff.count > 0 {
            "Different"
        } else if !(200..300).contains(&status) {
            "HTTP error"
        } else if a["redactions"] != 0 || b["redactions"] != 0 {
            "Partial"
        } else {
            "Match"
        }
    } else {
        "Unavailable"
    };
    for side in ["cluster", "local"] {
        if let Some(obj) = samples[side].as_object_mut() { obj.remove("body"); }
    }
    json!({"path":path, "outcome":outcome, "differences":diff.count, "ignored":diff.ignored, "changes":diff.changes,
        "cluster":samples["cluster"], "local":samples["local"]})
}

fn show(row: &Value) {
    println!("GET {}  {}  ({} differences, {} ignored)", row["path"], row["outcome"].as_str().unwrap_or("?"), row["differences"], row["ignored"]);
    for side in ["cluster", "local"] {
        let s = &row[side];
        if let Some(error) = s["error"].as_str() {
            println!("  {side:8} {error:?}");
        } else {
            println!("  {side:8} HTTP {}  {} ms  {} B  {} redacted", s["status"], s["elapsedMs"], s["bytes"], s["redactions"]);
        }
    }
    for change in row["changes"].as_array().into_iter().flatten() {
        println!("  {}  {} → {}", change["field"], change["cluster"].as_str().unwrap_or("?"), change["local"].as_str().unwrap_or("?"));
    }
    if row["differences"].as_u64().is_some_and(|n| n > 100) { println!("  Showing the first 100 changes."); }
}

pub(super) fn run(args: &[String]) -> Result<(), Fail> {
    let opt = parse(args)?;
    let (client, _rx) = connect()?;
    let context = match opt.context.or_else(|| cwd_project().context) {
        Some(c) => c,
        None => client.call("list_contexts", json!({}))?["current"].as_str()
            .ok_or_else(|| Fail::Error("no current context. Use --context".into()))?.to_string(),
    };
    let forwards = client.call("list_forwards", json!({}))?;
    let candidates: Vec<_> = forwards.as_array().into_iter().flatten().filter(|f| f["context"] == context).collect();
    if opt.list {
        if opt.json {
            println!("{}", json!({"context":context, "forwards":candidates}));
        } else if candidates.is_empty() {
            println!("No forwards in {context:?}. Start one in kns with F.");
        } else {
            for f in candidates {
                println!("{}  {}:{}  {}/{}/{}:{}  {}", f["id"], f["address"], f["localPort"], f["target"]["namespace"], f["target"]["kind"],
                    f["target"]["name"], f["remotePort"], f["status"]);
            }
        }
        return Ok(());
    }
    let port = opt.forward.parse::<u64>().ok();
    let matches: Vec<_> = candidates.into_iter().filter(|f| f["status"] == "active"
        && (f["id"] == opt.forward || port.is_some_and(|p| f["localPort"] == p))).collect();
    let [target] = matches.as_slice() else {
        return Err(Fail::Error(format!("select one active forward in {context:?} by id. See duel --list")));
    };
    let tests = match opt.path {
        Some(path) => vec![(path, opt.ignore)],
        None => cases(&client.call("load_state", json!({"key":"duel"}))?, target)?,
    };
    let mut reports = vec![];
    for (path, ignore) in tests {
        let req = json!({"context":context, "forwardId":target["id"], "localPort":opt.local, "path":path});
        let result = report(&path, &ignore, client.call("duel_get", json!({"req":req}))?);
        if opt.save {
            client.call("duel_save", json!({"req":req, "ignore":ignore}))?;
            if !opt.json { println!("Saved case in :duel"); }
        }
        if !opt.json { show(&result); }
        reports.push(result);
    }
    let failed = reports.iter().filter(|row| row["outcome"] != "Match").count();
    if opt.json {
        println!("{}", json!({"context":context, "forwardId":target["id"], "localPort":opt.local, "cases":reports, "failed":failed, "saved":opt.save}));
    }
    if failed != 0 { return Err(Fail::Error(format!("{failed} of {} comparisons need review", reports.len()))); }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_args_only() {
        let args = |s: &str| parse(&s.split_whitespace().map(str::to_owned).collect::<Vec<_>>());
        let o = args("/health -f f12 -l 8080 -c dev --ignore=timestamp --json").unwrap();
        assert_eq!(o.context.as_deref(), Some("dev"));
        assert!(o.json);
        assert!(args("/status -l 8080 -f f12 --save").unwrap().save);
        assert!(args("--suite --forward 31001 --local 8080").is_ok());
        for bad in ["/test", "//host -l 8080 -f f1", "/test -l 0 -f f1", "/test -l 8080 -f f1 --suite", "--list /test", "--list --typo", "--suite --save -l 8080 -f f12"] {
            assert!(matches!(args(bad), Err(Fail::Usage(_))), "{bad}");
        }
    }

    #[test]
    fn suite_matches_desktop_scope() {
        let f = json!({"context":"dev","target":{"namespace":"shop","kind":"service","name":"orders"},"remotePort":80});
        let key = r#"["dev","shop","service","orders",80]"#;
        assert_eq!(suite_key(&f), key);
        let stored = json!({"schema":1,"data":{"cases":{(key):[{"path":"/test","ignore":"timestamp"}]}}});
        assert_eq!(cases(&stored, &f).unwrap(), vec![("/test".into(), "timestamp".into())]);
    }

    #[test]
    fn status_cannot_be_ignored() {
        let samples = json!({"cluster":{"body":"ok","status":200,"redactions":0},"local":{"body":"ok","status":500,"redactions":0}});
        assert_eq!(report("/", "HTTP status", samples)["outcome"], "Different");
    }

    #[test]
    fn compares_fields_and_excludes_the_raw_bodies() {
        let samples = json!({
            "cluster":{"body":r#"{"id":1,"meta":{"age":4},"a/b":2}"#,"status":200,"redactions":0},
            "local":{"body":r#"{"id":2,"meta":{"age":3},"a/b":3}"#,"status":200,"redactions":0}
        });
        let result = report("/", "id, /meta/age", samples.clone());
        assert_eq!(result["differences"], 1);
        assert_eq!(result["changes"][0]["field"], "/a~1b");
        assert!(result["cluster"].get("body").is_none());
        assert_eq!(report("/", "id, /meta/age, /a~1b", samples)["outcome"], "Match");
        assert_eq!(report("/", "", json!({"cluster":{"error":"failure"},"local":{"error":"offline"}}))["outcome"], "Unavailable");
    }
}
