//! Non-interactive request comparisons and correlated timelines. The same aggregators
//! run on parsed kubelet logs and on JSON Lines over stdin, including offline.
use std::{
    io::{self, BufRead, Read},
    time::{Duration, Instant},
};

#[path = "../request_analysis.rs"]
mod analysis;
use analysis::{contrast, text, trace};
use serde_json::{Value, json};

use super::{Fail, evidence::Session, flags};
use crate::model::clean_log;

pub(super) const USAGE: &str = "kns-tui contrast <target>... [--path /api/checkout] [--method POST]
kns-tui trace <target>... --id [field=]value [--compare secondValue]

Targets are namespace/pod or namespace/resource/name. Supply several for merged logs.
  -c, --context NAME     Kubernetes context
  --tail N               per container, 1–2000 (default 500)
  --json                 machine-readable output
  --stdin                use JSON Lines instead of targets, without contacting kns

Contrast counts HTTP 4xx/5xx and 2xx log lines. Trace defaults to traceId and orders
events by RFC3339 ts, @timestamp or timestamp. Example:
  kns-tui trace shop/deploy/api shop/deploy/orders --id orderId=829134 --json";

#[derive(Default)]
struct Options {
    context: Option<String>,
    targets: Vec<String>,
    tail: u32,
    stdin: bool,
    json: bool,
    path: String,
    method: String,
    id: Option<(String, String)>,
    compare: Option<String>,
}

fn parse(command: &str, args: &[String]) -> Result<Options, Fail> {
    let mut names = vec!["--context", "-c", "--tail"];
    names.extend(if command == "trace" { ["--id", "--compare"] } else { ["--method", "--path"] });
    let f = flags(args, &names);
    if !f.tail.is_empty() || args.iter().any(|a| a == "--") {
        return Err(Fail::Usage("unexpected --".into()));
    }
    if let Some(bad) = f.switches.iter().find(|s| !["--json", "--stdin"].contains(&s.as_str())) {
        return Err(Fail::Usage(format!("unknown option {bad}")));
    }
    if let Some((bad, _)) = f.pairs.iter().find(|(k, _)| !names.contains(&k.as_str())) {
        return Err(Fail::Usage(format!("unknown option {bad}")));
    }
    if args.last().is_some_and(|a| names.contains(&a.as_str())) || f.pairs.iter().any(|(_, v)| v.is_empty() || v.starts_with("--")) {
        return Err(Fail::Usage("option missing a value".into()));
    }
    let stdin = f.has(&["--stdin"]);
    let context = f.get(&["--context", "-c"]);
    if stdin && (!f.rest.is_empty() || context.is_some() || f.get(&["--tail"]).is_some()) {
        return Err(Fail::Usage("--stdin replaces targets, context and tail".into()));
    }
    if !stdin && f.rest.is_empty() {
        return Err(Fail::Usage("provide at least one target or --stdin".into()));
    }
    let id = if command == "trace" {
        let raw = f.get(&["--id"]).ok_or_else(|| Fail::Usage("trace needs --id [field=]value".into()))?;
        let (key, value) = raw.split_once('=').unwrap_or(("traceId", &raw));
        if key.is_empty() || value.is_empty() {
            return Err(Fail::Usage("expected --id [field=]value".into()));
        }
        Some((key.to_owned(), value.to_owned()))
    } else {
        None
    };
    let compare = f.get(&["--compare"]);
    if id.as_ref().is_some_and(|(_, value)| compare.as_ref() == Some(value)) {
        return Err(Fail::Usage("--compare needs a different ID".into()));
    }
    let tail = f
        .get(&["--tail"])
        .unwrap_or_else(|| "500".into())
        .parse()
        .ok()
        .filter(|n| (1..=2000).contains(n))
        .ok_or_else(|| Fail::Usage("--tail must be 1–2000".into()))?;
    Ok(Options {
        stdin,
        context,
        tail,
        id,
        compare,
        json: f.has(&["--json"]),
        path: f.get(&["--path"]).unwrap_or_default(),
        method: f.get(&["--method"]).unwrap_or_default().to_ascii_uppercase(),
        targets: f.rest,
    })
}

const MAX_LINES: usize = 20_000;

fn read_stdin(mut input: impl BufRead) -> Result<Vec<Value>, Fail> {
    let mut rows = Vec::new();
    let mut text = String::new();
    let mut bytes = 0;
    loop {
        text.clear();
        let n = input.by_ref().take(65_537).read_line(&mut text).map_err(|e| Fail::Error(e.to_string()))?;
        if n == 0 {
            break;
        }
        bytes += n;
        if n > 65_536 || bytes > 16 * 1024 * 1024 || rows.len() == MAX_LINES {
            return Err(Fail::Error("Input exceeds 64 KiB per line, 16 MiB or 20,000 events. Narrow the sample.".into()));
        }
        if text.trim().is_empty() {
            continue;
        }
        let v = serde_json::from_str::<Value>(&text)
            .ok()
            .filter(Value::is_object)
            .ok_or_else(|| Fail::Error(format!("Expected a JSON object at record {}", rows.len() + 1)))?;
        rows.push(v);
    }
    Ok(rows)
}

fn input(o: &Options) -> Result<(String, Vec<Value>), Fail> {
    if o.stdin {
        return read_stdin(io::stdin().lock()).map(|rows| ("stdin".to_owned(), rows));
    }
    let s = Session::start(o.context.clone(), &o.targets)?;
    s.logs(o.tail, false)?;
    let mut rows = Vec::new();
    let mut bytes = 0;
    let start = Instant::now();
    while let Some(batch) = s.next_logs(Duration::from_secs(1))? {
        if start.elapsed() > Duration::from_secs(30) {
            return Err(Fail::Error("Timed out reading container logs. Try a smaller --tail.".into()));
        }
        for mut row in batch {
            bytes += text(&row, "text").len();
            if rows.len() == MAX_LINES || bytes > 32 * 1024 * 1024 {
                return Err(Fail::Error("Log sample exceeds 32 MiB or 20,000 events. Use a smaller --tail.".into()));
            }
            if let Some(pod) = s.pods.iter().find(|p| p["namespace"] == row["namespace"] && p["name"] == row["pod"]) {
                row["node"] = pod["node"].clone();
            }
            rows.push(row);
        }
    }
    Ok((s.context, rows))
}

fn print_report(r: &Value) {
    let out = |line: String| println!("{}", clean_log(&line));
    out(format!("{} · {} lines sampled", text(r, "context"), r["lines"]));
    if let Some(diffs) = r["differences"].as_array() {
        out(format!(
            "{} {} · {} failed (4xx/5xx) · {} successful (2xx) · {} redirects excluded",
            text(r, "method"),
            text(r, "path"),
            r["failed"],
            r["successful"],
            r["redirects"]
        ));
        if r["failed"] == 0 || r["successful"] == 0 {
            println!("Both groups need matching lines.");
        }
        for d in diffs {
            out(format!(
                "+{:5.1} pp  {}/{} failed · {}/{} successful   {}={}",
                d["gapPp"].as_f64().unwrap(),
                d["failed"],
                r["failed"],
                d["successful"],
                r["successful"],
                text(d, "field"),
                text(d, "value")
            ));
        }
        if r["capped"] == true {
            println!("Some fields exceeded the category limit.");
        }
        if r["differenceCount"].as_u64().unwrap_or_default() > 25 {
            println!("Showing the 25 largest gaps.");
        }
    } else {
        for (which, key) in [("id", "events"), ("compare", "comparisonEvents")] {
            if r[which].is_null() {
                continue;
            }
            let list = r[key].as_array().unwrap();
            out(format!("{}={} · {} events", text(r, "field"), text(r, which), list.len()));
            for (i, e) in list.iter().enumerate() {
                out(format!(
                    "  {:3} {} +{} ms  {}  {} {} {} {} {}",
                    i + 1,
                    text(e, "ts"),
                    e["offsetMs"],
                    text(e, "service"),
                    text(e, "operation"),
                    text(e, "method"),
                    text(e, "path"),
                    e["status"].as_u64().map(|s| s.to_string()).unwrap_or_default(),
                    text(e, "level")
                ));
            }
        }
        if let Some(n) = r["firstDifference"].as_u64() {
            println!("First observed difference at event {n}");
        }
        if r["missingTimestamp"] != 0 {
            println!("{} matches lacked an RFC3339 timestamp.", r["missingTimestamp"]);
        }
    }
}

pub(super) fn run(command: &str, args: &[String]) -> Result<(), Fail> {
    let o = parse(command, args)?;
    let (context, rows) = input(&o)?;
    let mut report = if let Some((key, id)) = &o.id { trace(&rows, key, id, o.compare.as_deref()) } else { contrast(&rows, &o.path, &o.method) };
    report["context"] = json!(context);
    report["lines"] = json!(rows.len());
    if o.json {
        println!("{report}");
    } else {
        print_report(&report);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arguments_require_explicit_scope_and_id() {
        let args = ["shop/deploy/api", "shop/orders", "--id", "orderId=abc", "--compare=z", "-c", "ctx/with-slash", "--json"].map(str::to_owned);
        let Ok(o) = parse("trace", &args) else { panic!("failed to parse") };
        assert_eq!(o.id, Some(("orderId".into(), "abc".into())));
        assert_eq!(o.compare.as_deref(), Some("z"));
        assert_eq!(o.targets, ["shop/deploy/api", "shop/orders"]);
        assert_eq!(o.context.as_deref(), Some("ctx/with-slash"));
        assert!(o.json);
        for args in [
            "--stdin",
            "--stdin --id key=",
            "--stdin --id a --compare a",
            "--id abc",
            "shop/api --stdin --id abc",
            "--stdin --id a --tail 0",
            "--stdin --id abc --unknown",
        ] {
            assert!(parse("trace", &args.split_whitespace().map(str::to_owned).collect::<Vec<_>>()).is_err());
        }
    }

    #[test]
    fn scoped_contrast_counts_repeated_pairs_once_and_excludes_redirects_and_passwords() {
        let lines = [
            json!({"namespace":"shop","pod":"a","fields":[["status","500"], ["method","POST"], ["path","/pay"], ["payment","bank"], ["payment","bank"], ["password","hidden"]]}),
            json!({"namespace":"shop","pod":"b","status":200, "method":"POST","path":"/pay?x=1", "payment":"bank"}),
            json!({"namespace":"shop","pod":"c","status":500,"method":"GET","path":"/pay"}),
            json!({"text":"POST /pay HTTP/1.1\" 302 11"}),
            json!({"text":"POST /pay 204 2ms"}),
            json!({"statusCode":500,"method":"POST","path":"/other"}),
        ];
        let r = contrast(&lines, "/pay", "POST");
        assert_eq!(r["failed"], 1);
        assert_eq!(r["successful"], 2);
        assert_eq!(r["redirects"], 1);
        assert_eq!(r["differences"][0]["value"], "shop/a");
        assert_eq!(r["differences"][1]["gapPp"], 50.0);
        assert!(!r.to_string().contains("hidden"));
    }

    #[test]
    fn trace_handles_both_formats_and_compares_observed_events_in_order() {
        let lines = [
            json!({"ts":"2025-12-01T12:00:01Z","pod":"payment","fields":[["trace_id","a"],["status","500"]]}),
            json!({"timestamp":"2025-12-01T12:00:00Z","service":"web","traceId":"a"}),
            json!({"ts":"2025-12-01T12:00:03Z","pod":"payment","traceId":"b","status":200}),
            json!({"@timestamp":"2025-12-01T12:00:02Z","service":"web","traceId":"b"}),
            json!({"ts":"bad","traceId":"a"}),
            json!({"ts":"2025-12-01T12:00:00Z","traceId":"another"}),
        ];
        let r = trace(&lines, "traceId", "a", Some("b"));
        assert_eq!(r["events"].as_array().unwrap().len(), 2);
        assert_eq!(r["events"][0]["service"], "web");
        assert_eq!(r["events"][1]["offsetMs"], 1000);
        assert_eq!(r["firstDifference"], 2);
        assert_eq!(r["missingTimestamp"], 1);
    }

    #[test]
    fn stdin_rejects_malformed_and_oversized_records() {
        let lines = read_stdin(b"{\"status\":200}\n\n{\"status\":500}".as_slice()).ok().unwrap();
        assert_eq!(lines.len(), 2);
        assert!(read_stdin(b"null".as_slice()).is_err());
        assert!(read_stdin(b"{".as_slice()).is_err());
        assert!(read_stdin(" ".repeat(65_537).as_bytes()).is_err());
    }
}
