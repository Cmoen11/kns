//! Foreground capture, plus a strictly offline reader for the same .kns files as the window.
use super::{
    Fail,
    evidence::Session,
    flags,
    incident_file::{Entry, Incident, LIMIT, Panel},
};
use crate::model::clean_log;
use jiff::Timestamp;
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    fs::{File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::OpenOptionsExt,
    time::{Duration, Instant},
};

pub(super) const USAGE: &str = "kns-tui incident <target>... [-c context] [-o file.kns] [--json]
kns-tui breakpoint <target>... [--match 'status=500 path=/api/checkout']
    [--window 30] [--timeout 3600] [--connections] [-c context] [-o file.kns] [--json]
kns-tui incident open file.kns [--find text] [--at RFC3339] [--play | --json]

Targets are namespace/pod or namespace/resource/name. Collect up to eight targets.
A breakpoint waits for one new log line matching every space-separated term.
Use key=value, text=substring or level>=warn. Window is seconds on each side (1–60).
--connections explicitly runs cat in the matching pod for one socket sample.
Ctrl+C stops waiting. -o creates a new file. Review it before sharing.
Open is offline. --at shows events through that time, --play steps through the timeline.";

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn ts(v: &Value) -> u64 {
    text(v)
        .parse::<Timestamp>()
        .ok()
        .and_then(|t| t.as_millisecond().try_into().ok())
        .unwrap_or_default()
}
fn now() -> u64 {
    Timestamp::now().as_millisecond() as u64
}

fn decode(raw: &[u8]) -> Result<Incident, Fail> {
    if raw.len() <= LIMIT
        && let Ok(data) = serde_json::from_slice::<Incident>(raw)
        && data.valid()
    {
        return Ok(data);
    }
    Err(Fail::Error("invalid or oversized .kns incident".into()))
}

fn output(mut data: Incident, json_out: bool, find: &str, at: u64, play: bool) {
    let needle = find.to_lowercase();
    for p in &mut data.panels {
        p.rows.retain(|r| {
            r.at <= at
                && (needle.is_empty()
                    || r.body.to_lowercase().contains(&needle)
                    || r.source.to_lowercase().contains(&needle))
        });
    }
    if json_out {
        println!("{}", serde_json::to_string(&data).unwrap());
        return;
    }
    println!(
        "{} · {} · {} masked",
        clean_log(&data.context),
        clean_log(&data.title),
        data.redactions
    );
    let mut events = vec![];
    for panel in &data.panels {
        let heading = clean_log(&panel.title);
        println!(
            "\n{heading} · {} · {} entries",
            clean_log(&panel.filter),
            panel.rows.len()
        );
        for r in &panel.rows {
            if r.at == 0 {
                println!("  {}", clean_log(&r.source));
                for l in r.body.lines() {
                    println!("  {}", clean_log(l));
                }
            } else {
                events.push((r.at, &panel.title, r));
            }
        }
    }
    events.sort_by_key(|r| r.0);
    for (at, title, r) in events {
        let instant = Timestamp::from_millisecond(at as i64)
            .map(|t| t.to_string())
            .unwrap_or_default();
        println!(
            "{} {instant}  {}  {}  {}",
            if at == data.at { "▶" } else { " " },
            clean_log(title),
            clean_log(&r.source),
            clean_log(&r.body)
        );
        if play {
            std::thread::sleep(Duration::from_millis(250));
        }
    }
}

fn level_rank(s: &str) -> Option<usize> {
    ["trace", "debug", "info", "warn", "error", "fatal"]
        .iter()
        .position(|v| v.eq_ignore_ascii_case(s))
}
fn condition(input: &str) -> Result<impl Fn(&Value) -> bool + '_, Fail> {
    let terms = input.split_whitespace().collect::<Vec<_>>();
    if terms.is_empty()
        || terms.len() > 8
        || input.len() > 500
        || terms.iter().any(|t| {
            if let Some(level) = t.strip_prefix("level>=") {
                return level_rank(level).is_none();
            }
            t.split_once('=')
                .is_none_or(|(k, v)| k.is_empty() || v.is_empty() || k.contains(['<', '>', '!']))
        })
    {
        return Err(Fail::Usage(
            "expected 1–8 terms like status=500 or level>=warn".into(),
        ));
    }
    Ok(move |line: &Value| {
        terms.iter().all(|t| {
            let (k, v) = t.split_once('=').unwrap();
            match k {
                "level>" => {
                    level_rank(text(&line["level"])).is_some_and(|l| l >= level_rank(v).unwrap())
                }
                "level" => text(&line["level"]).eq_ignore_ascii_case(v),
                "text" => text(&line["text"]).contains(v),
                _ => {
                    line["fields"].as_array().into_iter().flatten().any(|pair| {
                        text(&pair[0]) == k.trim_start_matches('.') && text(&pair[1]) == v
                    })
                }
            }
        })
    })
}

fn unavailable(title: &str) -> Panel {
    Panel {
        title: title.into(),
        filter: "Unavailable".into(),
        rows: vec![Entry {
            at: 0,
            source: "Coverage".into(),
            body: "Check permissions and data availability.".into(),
        }],
    }
}

fn sockets(s: &Session, line: &Value) -> Panel {
    let req = json!({"ref":{"context":s.context,"gvr":{"group":"","version":"v1","resource":"pods"},"namespace":line["namespace"],"name":line["pod"]}});
    let Ok(v) = s.client.call("traffic_sample", json!({"req":req})) else {
        return unavailable("Connections");
    };
    let rows = v["connections"]
        .as_array()
        .into_iter()
        .flatten()
        .take(100)
        .map(|conn| Entry {
            at: ts(&v["at"]),
            source: text(&conn["peer"]["name"]).into(),
            body: conn.to_string(),
        })
        .collect();
    Panel {
        title: "Connections".into(),
        filter: "One socket sample".into(),
        rows,
    }
}

fn watch(
    s: &Session,
    input: &str,
    seconds: u64,
    timeout: u64,
    connections: bool,
) -> Result<(u64, Vec<Panel>), Fail> {
    let test = condition(input)?;
    let armed = now();
    s.logs(120, true)?;
    eprintln!("Armed for {timeout}s. Press Ctrl+C to stop.");
    let mut deadline = Instant::now() + Duration::from_secs(timeout);
    let mut hit = None;
    let mut before = VecDeque::new();
    let mut after = Vec::new();
    let mut panels = Vec::new();
    while Instant::now() < deadline {
        let Some(batch) = s.next_logs(
            deadline
                .saturating_duration_since(Instant::now())
                .min(Duration::from_secs(1)),
        )?
        else {
            break;
        };
        for l in batch {
            let at = ts(&l["ts"]);
            if at < armed.saturating_sub(seconds * 1000) {
                continue;
            }
            let row = Entry {
                at,
                source: format!(
                    "{}/{}/{}",
                    text(&l["namespace"]),
                    text(&l["pod"]),
                    text(&l["container"])
                ),
                body: text(&l["text"]).chars().take(2000).collect(),
            };
            if let Some(trigger) = hit {
                if at <= trigger + seconds * 1000 && after.len() < 601 {
                    after.push(row);
                }
            } else if at >= armed && test(&l) {
                hit = Some(at);
                deadline = Instant::now() + Duration::from_secs(seconds);
                eprintln!("Matched. Collecting {seconds}s of follow-up.");
                after.push(row);
                if connections {
                    panels.push(sockets(s, &l));
                }
            } else {
                if before.len() >= 600 {
                    before.pop_front();
                }
                before.push_back(row);
            }
        }
    }
    let at = hit.ok_or_else(|| Fail::Error("no match before timeout or end of stream".into()))?;
    let mut rows = before
        .into_iter()
        .chain(after)
        .filter(|r| r.at.abs_diff(at) <= seconds * 1000)
        .collect::<Vec<_>>();
    rows.sort_by_key(|r| r.at);
    panels.insert(
        0,
        Panel {
            title: "Log window".into(),
            filter: format!("{input} · ±{seconds}s · up to 600 lines per side"),
            rows,
        },
    );
    Ok((at, panels))
}

fn enrich(s: &Session, mut panels: Vec<Panel>, at: u64) -> Result<Incident, Fail> {
    let mut sections = vec!["diagnose", "events", "object"];
    if panels.is_empty() {
        sections.push("logs");
    }
    let req = json!({"refs":s.refs,"sections":sections,"logs":{"tail":60,"previous":false}});
    let mut redactions = 0;
    if let Ok(pack) = s.client.call("context_pack", json!({"req":req})) {
        redactions = pack["redactions"]["count"].as_u64().unwrap_or_default() as u32;
        let rows = pack["sections"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|part| Entry {
                at: 0,
                source: text(&part["title"]).into(),
                body: text(&part["body"]).chars().take(64000).collect(),
            })
            .collect();
        panels.push(Panel {
            title: "Resource snapshot".into(),
            filter: "At capture".into(),
            rows,
        });
    } else {
        panels.push(unavailable("Resource snapshot"));
    }
    for r in &s.refs {
        let title = format!("Timeline · {}", text(&r["name"]));
        if let Ok(v) = s
            .client
            .call("timeline", json!({"objRef":r,"sinceMinutes":60}))
        {
            let mut rows = v
                .as_array()
                .into_iter()
                .flatten()
                .map(|v| Entry {
                    at: ts(&v["at"]),
                    source: text(&v["source"]).into(),
                    body: text(&v["what"]).chars().take(4096).collect(),
                })
                .collect::<Vec<_>>();
            rows.sort_by_key(|row| row.at);
            rows.drain(..rows.len().saturating_sub(150));
            panels.push(Panel {
                title,
                filter: "Last hour".into(),
                rows,
            });
        } else {
            panels.push(unavailable(&title));
        }
    }
    let mut rows = Vec::new();
    let namespaces = s
        .pods
        .iter()
        .map(|p| text(&p["namespace"]))
        .collect::<std::collections::BTreeSet<_>>();
    for ns in namespaces {
        let query = json!({"context":s.context,"namespace":ns});
        let pod = |v: &Value| {
            s.pods
                .iter()
                .any(|p| text(&p["namespace"]) == ns && p["name"] == v["name"])
        };
        let row = |v: &Value, name: &str, at: u64| Entry {
            at,
            source: format!("{ns}/{name}"),
            body: format!("{}m CPU · {} bytes", v["cpuMilli"], v["memBytes"]),
        };
        if let Ok(all) = s.client.call("pod_metrics_history", query.clone()) {
            for p in all.as_array().into_iter().flatten().filter(|v| pod(v)) {
                for m in p["samples"].as_array().into_iter().flatten().rev().take(30) {
                    rows.push(row(
                        m,
                        text(&p["name"]),
                        m["at"].as_u64().unwrap_or_default(),
                    ));
                }
            }
        }
        if let Ok(all) = s.client.call("pod_metrics", query) {
            for p in all.as_array().into_iter().flatten().filter(|v| pod(v)) {
                rows.push(row(p, text(&p["name"]), now()));
            }
        }
    }
    rows.sort_by_key(|r| r.at);
    panels.push(if rows.is_empty() {
        unavailable("Pod metrics")
    } else {
        Panel {
            title: "Pod metrics".into(),
            filter: "Available samples".into(),
            rows,
        }
    });
    let title = format!(
        "{} · {}",
        if sections.contains(&"logs") {
            "Snapshot"
        } else {
            "Breakpoint"
        },
        text(&s.refs[0]["name"])
    );
    let data = Incident {
        version: 1,
        title,
        context: s.context.clone(),
        at,
        redactions,
        panels,
    };
    if serde_json::to_vec(&data)
        .map_err(|e| Fail::Error(e.to_string()))?
        .len()
        > LIMIT
    {
        return Err(Fail::Error(
            "snapshot exceeds 8 MiB, choose fewer targets".into(),
        ));
    }
    let masked = s.client.call("incident_mask", json!({"data":data}))?;
    decode(masked.to_string().as_bytes())
}

fn number(s: Option<String>, default: u64, limit: u64) -> Result<u64, Fail> {
    s.map_or(Ok(default), |v| {
        v.parse()
            .ok()
            .filter(|n| (1..=limit).contains(n))
            .ok_or_else(|| Fail::Usage(format!("expected seconds in 1–{limit}")))
    })
}
pub(super) fn run(command: &str, args: &[String]) -> Result<(), Fail> {
    let open = command == "incident" && args.first().is_some_and(|v| v == "open");
    let watch_logs = command == "breakpoint";
    let mut opts = if open {
        vec!["--find", "--at"]
    } else {
        vec!["-c", "--context", "-o", "--out"]
    };
    if watch_logs {
        opts.extend(["--match", "--window", "--timeout"]);
    }
    let f = flags(args, &opts);
    if !f.tail.is_empty()
        || f.pairs.iter().any(|(k, _)| !opts.contains(&k.as_str()))
        || f.switches.iter().any(|x| {
            !(x == "--json" || open && x == "--play" || watch_logs && x == "--connections")
        })
        || args.last().is_some_and(|v| opts.contains(&v.as_str()))
    {
        return Err(Fail::Usage("unknown or incomplete option".into()));
    }
    let json_out = f.has(&["--json"]);
    if open {
        let play = f.has(&["--play"]);
        if f.rest.len() != 2 || play && json_out {
            return Err(Fail::Usage(
                "expected one file and at most one of --json or --play".into(),
            ));
        }
        let mut buf = vec![];
        File::open(&f.rest[1])
            .and_then(|file| file.take(LIMIT as u64 + 1).read_to_end(&mut buf))
            .map_err(|e| Fail::Error(e.to_string()))?;
        let cutoff = match f.get(&["--at"]) {
            Some(t) => t
                .parse::<Timestamp>()
                .ok()
                .and_then(|t| t.as_millisecond().try_into().ok())
                .ok_or_else(|| Fail::Usage("expected RFC3339 time".into()))?,
            None => u64::MAX,
        };
        output(
            decode(&buf)?,
            json_out,
            &f.get(&["--find"]).unwrap_or_default(),
            cutoff,
            play,
        );
        return Ok(());
    }
    let input = f.get(&["--match"]).unwrap_or_else(|| "status=500".into());
    let _ = condition(&input)?;
    let seconds = number(f.get(&["--window"]), 30, 60)?;
    let timeout = number(f.get(&["--timeout"]), 3600, 86400)?;
    let file = f.get(&["-o", "--out"]);
    if let Some(path) = &file
        && (!path.ends_with(".kns") || std::path::Path::new(path).exists())
    {
        return Err(Fail::Usage("choose a new .kns file".into()));
    }
    let session = Session::start(f.get(&["-c", "--context"]), &f.rest)?;
    let (at, panels) = if watch_logs {
        watch(
            &session,
            &input,
            seconds,
            timeout,
            f.has(&["--connections"]),
        )?
    } else {
        (now(), Vec::new())
    };
    let data = enrich(&session, panels, at)?;
    if let Some(path) = file {
        let bytes = serde_json::to_vec(&data).map_err(|e| Fail::Error(e.to_string()))?;
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
            .and_then(|mut f| f.write_all(&bytes))
            .map_err(|e| Fail::Error(e.to_string()))?;
        eprintln!("Saved {path}. Masking is best effort. Review before sharing.");
        if !json_out {
            return Ok(());
        }
    }
    output(data, json_out, "", u64::MAX, false);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn matches_all_terms_on_the_same_entry() {
        let check = condition("status=500 level>=warn text=timeout").unwrap();
        let mut v = json!({"fields":[["status","500"]],"level":"error","text":"payment timeout"});
        assert!(check(&v));
        v["level"] = json!("info");
        assert!(!check(&v));
        assert!(condition("status=").is_err());
        assert!(condition("level>=abc").is_err());
    }
    #[test]
    fn validates_offline_file_before_rendering() {
        let mut data = json!({"version":1,"title":"app","at":100,"redactions":0,"context":"test","panels":[{"title":"log","filter":"","rows":[]}]});
        assert!(decode(data.to_string().as_bytes()).is_ok());
        data["panels"][0]["open"] = json!("unsafe");
        assert!(decode(data.to_string().as_bytes()).is_err());
        assert!(decode(&vec![0; LIMIT + 1]).is_err());
    }
}
