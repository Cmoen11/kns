//! Request analysis shared by kns-tui and MCP. The caller owns authorization,
//! redaction and sample limits. No Kubernetes access or I/O lives here.
use jiff::Timestamp;
use regex::Regex;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    sync::LazyLock,
};

pub(super) fn text<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}
pub(super) fn norm(s: &str) -> String {
    s.replace(['-', '_', '.'], "").to_ascii_lowercase()
}

/// Keep all pairs, including duplicate logfmt names. Plain JSON input can use scalar fields.
fn fields(v: &Value) -> Vec<(String, String)> {
    if let Some(pairs) = v["fields"].as_array() {
        return pairs.iter().filter_map(|p| Some((p.get(0)?.as_str()?.to_owned(), p.get(1)?.as_str()?.to_owned()))).collect();
    }
    v.as_object()
        .into_iter()
        .flatten()
        .filter_map(|(k, v)| {
            if !(v.is_string() || v.is_number() || v.is_boolean()) {
                return None;
            }
            Some((k.clone(), v.as_str().map(str::to_owned).unwrap_or_else(|| v.to_string())))
        })
        .collect()
}

const METHOD: &[&str] = &["method", "httpmethod", "httprequestmethod", "requestmethod"];
const PATH: &[&str] = &["path", "route", "httproute", "httppath", "httptarget", "urlpath", "requestpath", "requesturi", "uri"];
const STATUS: &[&str] = &["status", "statuscode", "httpstatus", "httpstatuscode", "httpresponsestatuscode", "responsestatus", "responsestatuscode"];
static ACCESS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(/[^\s"]*)(?:\s+HTTP/[.\d]+)?["']?\s+(\d{3})\b"#).unwrap());
static PRIVATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("passw|passwd|credential|secret|token|signature|authorization|authkey|cookie|apikey|privatekey|session|email|headers?|body").unwrap()
});
static NOISE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("^(?:namespace|pod|container|node|text|time|timestamp|@timestamp|ts|msg|message|duration.*|elapsed.*|latency.*|dur|level|error|stack.*|exception.*|id|traceid|correlationid|requestid|xrequestid|orderid|transactionid|spanid|parentid)$").unwrap()
});

pub(super) fn is_request_key(key: &str) -> bool {
    [METHOD, PATH, STATUS].iter().any(|keys| keys.contains(&key))
}

fn find<'a>(pairs: &'a [(String, String)], keys: &[&str]) -> &'a str {
    pairs.iter().find(|(k, v)| !v.is_empty() && keys.contains(&norm(k).as_str())).map(|p| p.1.as_str()).unwrap_or_default()
}

fn request(row: &Value, fields: &[(String, String)]) -> (String, String, u16) {
    let mut path = find(fields, PATH);
    let mut method = find(fields, METHOD);
    let mut code = find(fields, STATUS);
    if (code.is_empty() || path.is_empty())
        && let Some(c) = ACCESS.captures(text(row, "text"))
    {
        if method.is_empty() {
            method = c.get(1).unwrap().as_str();
        }
        if path.is_empty() {
            path = c.get(2).unwrap().as_str();
        }
        if code.is_empty() {
            code = c.get(3).unwrap().as_str();
        }
    }
    (method.to_ascii_uppercase(), path.split(['?', '#']).next().unwrap_or_default().to_owned(), code.parse().unwrap_or_default())
}

pub(super) fn contrast(rows: &[Value], path_filter: &str, method_filter: &str) -> Value {
    let (mut bad, mut good, mut other) = (0u32, 0u32, 0u32);
    let mut counts: BTreeMap<String, BTreeMap<String, [u32; 2]>> = BTreeMap::new();
    let mut capped = false;
    for row in rows {
        let pairs = fields(row);
        let (method, path, status) = request(row, &pairs);
        if (!method_filter.is_empty() && method != method_filter) || (!path_filter.is_empty() && path != path_filter) {
            continue;
        }
        let i = match status {
            400..=599 => {
                bad += 1;
                0
            }
            200..=299 => {
                good += 1;
                1
            }
            300..=399 => {
                other += 1;
                continue;
            }
            _ => continue,
        };
        let mut attrs = HashSet::new();
        if !text(row, "pod").is_empty() {
            attrs.insert(("Pod".to_owned(), format!("{}/{}", text(row, "namespace"), text(row, "pod"))));
        }
        for (key, label) in [("container", "Container"), ("node", "Node")] {
            if !text(row, key).is_empty() {
                attrs.insert((label.into(), text(row, key).to_owned()));
            }
        }
        for (k, v) in pairs {
            let key = norm(&k);
            if k.len() > 64 || v.is_empty() || v.len() > 128 || NOISE.is_match(&key) || PRIVATE.is_match(&key) || is_request_key(&key) {
                continue;
            }
            attrs.insert((format!(".{k}"), v));
        }
        for (field, value) in attrs {
            if counts.len() >= 96 && !counts.contains_key(&field) {
                capped = true;
                continue;
            }
            let values = counts.entry(field).or_default();
            if values.len() > 128 {
                capped = true;
                continue;
            }
            values.entry(value).or_default()[i] += 1;
        }
    }
    let mut differences = Vec::new();
    if bad > 0 && good > 0 {
        for (field, values) in counts {
            if values.len() > 128 {
                capped = true;
                continue;
            }
            for (value, [b, g]) in values {
                let gap = (b as f64 / bad as f64 - g as f64 / good as f64) * 100.0;
                if gap > 0.0 {
                    differences.push(json!({"field":field, "value":value, "failed":b, "successful":g, "gapPp":gap}));
                }
            }
        }
    }
    differences.sort_by(|a, b| b["gapPp"].as_f64().unwrap().total_cmp(&a["gapPp"].as_f64().unwrap()));
    let total = differences.len();
    differences.truncate(25);
    json!({"method":method_filter,"path":path_filter,"failed":bad,"successful":good,"redirects":other,
           "differences":differences,"differenceCount":total,"capped":capped})
}

pub(super) fn trace(rows: &[Value], field: &str, id: &str, compare: Option<&str>) -> Value {
    let key = norm(field);
    let mut events = [vec![], vec![]];
    let mut missing = 0;
    for row in rows {
        let fields = fields(row);
        let ids: Vec<_> = fields.iter().filter(|(k, _)| norm(k) == key).map(|p| p.1.as_str()).collect();
        let Some(side) = (if ids.contains(&id) {
            Some(0)
        } else if compare.is_some_and(|other| ids.contains(&other)) {
            Some(1)
        } else {
            None
        }) else {
            continue;
        };
        let Some(ts) = ["ts", "@timestamp", "timestamp", "time"].into_iter().find_map(|k| text(row, k).parse::<Timestamp>().ok()) else {
            missing += 1;
            continue;
        };
        let (method, path, status) = request(row, &fields);
        let service = find(&fields, &["service", "servicename", "app", "application"]);
        let message = find(&fields, &["operation", "operationname", "event", "spanname", "action"]);
        let event = json!({
            "ts": ts.to_string(), "namespace": row["namespace"], "pod": row["pod"], "container":row["container"],
            "service": if service.is_empty() {text(row, "pod")} else {service},
            "operation": if message.is_empty() {row["msg"].as_str().unwrap_or(text(row, "message"))} else {message},
            "level":row["level"], "method":method,"path":path, "status": (status > 0).then_some(status),
        });
        events[side].push((ts, event));
    }
    let [a, b] = events.map(|mut list| {
        list.sort_by_key(|e| e.0);
        let first = list.first().map_or(0, |x| x.0.as_millisecond());
        list.into_iter()
            .map(|(ts, mut event)| {
                event["offsetMs"] = json!(ts.as_millisecond() - first);
                event
            })
            .collect::<Vec<_>>()
    });
    let diff = if a.is_empty() || b.is_empty() {
        None
    } else {
        (0..a.len().max(b.len()))
            .find(|&i| {
                i >= a.len() || i >= b.len() || ["service", "operation", "level", "method", "path", "status"].iter().any(|k| a[i][*k] != b[i][*k])
            })
            .map(|i| i + 1)
    };
    json!({"field":field, "id":id, "compare":compare, "events":a,"comparisonEvents":b,"firstDifference":diff,"missingTimestamp":missing})
}
