//! Pure: finds the in-cluster Service addresses inside an env value and rewrites them to local
//! forwards (§3 B-dev). No commands. Owner: B-dev.
//!
//! Recognised spellings of a Service `name` in namespace `ns` (with or without `:port`):
//! `name` (same namespace as the workload), `name.ns`, `name.ns.svc`, `name.ns.svc.cluster.local`,
//! and a StatefulSet pod's `pod.name.ns.svc[.cluster.local]`. Inside URLs (userinfo, path and query
//! kept), JDBC URLs, DSNs (`host=… port=…`) and comma lists (Kafka bootstrap servers). A bare name
//! counts only where a host is expected: after `://`, `@`, `host=`, with a port, or as the whole
//! value / a list item of a key that names an address (`*HOST*`, `*URL`, `*BOOTSTRAP*` ...), so an
//! app name like `OTEL_SERVICE_NAME=web` never matches.
use std::sync::LazyLock;

use regex::Regex;

use crate::ipc::Hit;

/// A Service the value may name, with its ports.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SvcAddr {
    pub name: String,
    pub namespace: String,
    pub ports: Vec<u16>,
}

/// Where a rewrite points: the matched Service port goes to `localhost:<local_port>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub service: String,
    pub namespace: String,
    pub port: u16,
    pub local_port: u16,
}

/// One address found in a value; spans are byte offsets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    pub service: String,
    pub namespace: String,
    pub port: u16,
    /// host (and `:port` when explicit)
    pub span: (usize, usize),
    /// the host alone
    pub host: (usize, usize),
    pub explicit_port: bool,
    /// the number of a DSN `port=N` this address took its port from
    pub dsn_port: Option<(usize, usize)>,
}

static HOST: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[A-Za-z0-9][A-Za-z0-9.-]*(?::(\d{1,5}))?").expect("host regex"));
static DSN_PORT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\bport\s*=\s*(\d{1,5})").expect("dsn port regex"));
static SCHEME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)([a-z][a-z0-9+.-]*)://[^/\s,]*$").expect("scheme regex"));

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// The scheme's usual port (`http` 80, `postgresql` 5432, ...).
fn scheme_port(scheme: &str) -> Option<u16> {
    let s = scheme.to_ascii_lowercase();
    let s = s.rsplit(':').next().unwrap_or(&s);
    Some(match s {
        "http" | "ws" => 80,
        "https" | "wss" => 443,
        "postgres" | "postgresql" | "pgsql" => 5432,
        "mysql" | "mariadb" => 3306,
        "redis" | "rediss" => 6379,
        "mongodb" => 27017,
        "amqp" | "amqps" => 5672,
        "kafka" | "plaintext" => 9092,
        "memcached" => 11211,
        _ => return None,
    })
}

/// `(name, namespace)` a host spells, if it is a Service address form.
fn service_of<'a>(host: &'a str, home_ns: &'a str) -> Option<(&'a str, &'a str)> {
    let parts: Vec<&str> = host.split('.').collect();
    let svc_tail = |from: usize| matches!(&parts[from..], [] | ["svc"] | ["svc", "cluster", "local"]);
    match parts.len() {
        1 => Some((parts[0], home_ns)),
        2 => Some((parts[0], parts[1])),
        _ if svc_tail(2) => Some((parts[0], parts[1])),
        // StatefulSet pod behind a headless Service: pod.svc.ns.svc[.cluster.local]
        _ if parts.len() >= 4 && parts[3] == "svc" && svc_tail(3) => Some((parts[1], parts[2])),
        _ => None,
    }
}

/// Env keys whose value is an address, so a bare Service name as the whole value counts.
pub fn address_key(key: &str) -> bool {
    let k = key.to_ascii_uppercase();
    ["HOST", "ADDR", "SERVER", "BROKER", "BOOTSTRAP", "URL", "URI", "ENDPOINT", "DSN"].iter().any(|w| k.contains(w))
}

/// Every Service address in `value`. `home_ns` is the workload's namespace (for bare names);
/// `addr_key`: the env key names an address (`address_key`).
pub fn find(value: &str, services: &[SvcAddr], home_ns: &str, addr_key: bool) -> Vec<Found> {
    let mut out = Vec::new();
    for m in HOST.captures_iter(value) {
        let whole = m.get(0).expect("match");
        let (start, end) = (whole.start(), whole.end());
        let before = &value[..start];
        let after = &value[end..];
        if before.chars().next_back().is_some_and(|c| is_word(c) || c == '.' || c == '-') {
            continue;
        }
        if after.chars().next().is_some_and(is_word) {
            continue;
        }
        let port_text = m.get(1);
        let host_end = port_text.map_or(end, |p| p.start() - 1);
        let host = value[start..host_end].trim_end_matches('.');
        let host_end = start + host.len();
        let lower = host.to_ascii_lowercase();
        let Some((name, ns)) = service_of(&lower, home_ns) else { continue };
        let Some(svc) = services.iter().find(|s| s.name == name && s.namespace == ns) else { continue };
        let bare = !lower.contains('.');
        if bare {
            let lb = before.to_ascii_lowercase();
            let strong = before.ends_with("://")
                || before.ends_with('@')
                || lb.trim_end().ends_with("host=")
                || lb.trim_end().ends_with("server=")
                || port_text.is_some()
                || (addr_key && (before.trim_end().is_empty() || before.trim_end().ends_with(',')) && (after.trim_start().is_empty() || after.trim_start().starts_with([',', '/'])));
            if !strong {
                continue;
            }
        }
        let explicit = port_text.and_then(|p| p.as_str().parse::<u16>().ok());
        let (port, dsn_port) = match explicit {
            Some(p) => (Some(p), None),
            None => {
                let dsn = DSN_PORT.captures(value).and_then(|c| c.get(1)).and_then(|g| g.as_str().parse::<u16>().ok().map(|n| (n, (g.start(), g.end()))));
                let scheme = SCHEME.captures(before).and_then(|c| scheme_port(&c[1]));
                match (dsn, scheme) {
                    (Some((n, span)), _) if svc.ports.contains(&n) => (Some(n), Some(span)),
                    (_, Some(p)) if svc.ports.contains(&p) => (Some(p), None),
                    _ if svc.ports.len() == 1 => (Some(svc.ports[0]), None),
                    _ => (None, None),
                }
            }
        };
        let Some(port) = port.filter(|p| svc.ports.contains(p)) else { continue };
        out.push(Found {
            service: svc.name.clone(),
            namespace: svc.namespace.clone(),
            port,
            span: (start, if explicit.is_some() { end } else { host_end }),
            host: (start, host_end),
            explicit_port: explicit.is_some(),
            dsn_port,
        });
    }
    out
}

/// UTF-16 index of a byte offset (spans go to the webview, where strings are UTF-16).
fn utf16_at(value: &str, byte: usize) -> usize {
    value[..byte].encode_utf16().count()
}

/// The hits of a value; `with_span: false` for secret-sourced values (nothing of them is echoed).
pub fn find_cluster_addresses(value: &str, services: &[SvcAddr], home_ns: &str, addr_key: bool, with_span: bool) -> Vec<Hit> {
    find(value, services, home_ns, addr_key)
        .into_iter()
        .map(|f| Hit {
            span: with_span.then(|| (utf16_at(value, f.span.0), utf16_at(value, f.span.1))),
            service: f.service,
            namespace: f.namespace,
            port: f.port,
        })
        .collect()
}

/// `value` with every address that a target matches pointed at `localhost:<local_port>`. Scheme,
/// userinfo, path and query stay; a DSN's `host=` becomes `localhost` and its `port=` the local port.
pub fn rewrite(value: &str, targets: &[Target], services: &[SvcAddr], home_ns: &str, addr_key: bool) -> String {
    let mut edits: Vec<(usize, usize, String)> = Vec::new();
    for f in find(value, services, home_ns, addr_key) {
        let Some(t) = targets.iter().find(|t| t.service == f.service && t.namespace == f.namespace && t.port == f.port) else { continue };
        if f.explicit_port {
            edits.push((f.span.0, f.span.1, format!("localhost:{}", t.local_port)));
        } else if let Some((ps, pe)) = f.dsn_port {
            edits.push((f.host.0, f.host.1, "localhost".into()));
            edits.push((ps, pe, t.local_port.to_string()));
        } else {
            edits.push((f.host.0, f.host.1, format!("localhost:{}", t.local_port)));
        }
    }
    edits.sort_by_key(|e| std::cmp::Reverse(e.0));
    edits.dedup_by(|a, b| a.0 == b.0);
    let mut out = value.to_string();
    let mut floor = usize::MAX;
    for (s, e, text) in edits {
        // never apply overlapping edits (two addresses sharing one DSN port)
        if e > floor {
            continue;
        }
        out.replace_range(s..e, &text);
        floor = s;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn services() -> Vec<SvcAddr> {
        let s = |name: &str, namespace: &str, ports: &[u16]| SvcAddr { name: name.into(), namespace: namespace.into(), ports: ports.to_vec() };
        vec![
            s("kafka", "kafka", &[9092, 9094]),
            s("kafka-headless", "kafka", &[9092]),
            s("schema-registry", "kafka", &[8081]),
            s("postgres", "redm-mcp", &[5432]),
            s("web", "kns-spike", &[80]),
            s("db", "kns-spike", &[5432]),
            s("redis", "personlig", &[6379]),
            s("api", "personlig", &[8080, 9090]),
        ]
    }

    /// (service, ns, port) of every hit.
    fn hits(value: &str, home: &str) -> Vec<(String, String, u16)> {
        hits_k(value, home, false)
    }

    fn hits_k(value: &str, home: &str, addr_key: bool) -> Vec<(String, String, u16)> {
        find(value, &services(), home, addr_key).into_iter().map(|f| (f.service, f.namespace, f.port)).collect()
    }

    fn one(value: &str, home: &str) -> (String, u16) {
        let h = hits(value, home);
        assert_eq!(h.len(), 1, "{value}: {h:?}");
        (h[0].0.clone(), h[0].2)
    }

    #[test]
    fn every_spelling() {
        assert_eq!(one("kafka.kafka.svc.cluster.local:9092", "personlig"), ("kafka".into(), 9092));
        assert_eq!(one("kafka.kafka.svc:9092", "personlig"), ("kafka".into(), 9092));
        assert_eq!(one("kafka.kafka:9094", "personlig"), ("kafka".into(), 9094));
        assert_eq!(one("redis:6379", "personlig"), ("redis".into(), 6379));
        assert_eq!(hits_k("redis", "personlig", true), vec![("redis".into(), "personlig".into(), 6379)], "a whole value of an address key; single port");
        assert!(hits("redis", "personlig").is_empty(), "not for any key");
        assert_eq!(one("http://web.kns-spike.svc.cluster.local:80", "kns-spike"), ("web".into(), 80));
        assert_eq!(one("http://web.kns-spike.svc.cluster.local", "x"), ("web".into(), 80), "port from the scheme");
        assert_eq!(one("KAFKA.KAFKA.SVC:9092", "x"), ("kafka".into(), 9092), "case-insensitive");
        assert_eq!(one("web.kns-spike.svc.cluster.local.:80", "x"), ("web".into(), 80), "trailing root dot");
    }

    #[test]
    fn urls_dsns_jdbc_and_lists() {
        assert_eq!(one("postgres://app:pw@postgres.redm-mcp.svc:5432/app?sslmode=disable", "x"), ("postgres".into(), 5432));
        assert_eq!(one("postgres://app:pw@db/app", "kns-spike"), ("db".into(), 5432), "bare after @");
        assert_eq!(one("jdbc:postgresql://postgres.redm-mcp:5432/app", "x"), ("postgres".into(), 5432));
        assert_eq!(one("jdbc:postgresql://postgres.redm-mcp/app", "x"), ("postgres".into(), 5432), "jdbc scheme default");
        assert_eq!(one("host=db port=5432 dbname=app user=app", "kns-spike"), ("db".into(), 5432));
        assert_eq!(one("host=postgres.redm-mcp.svc dbname=app", "x"), ("postgres".into(), 5432), "single port");
        let list = hits("kafka-0.kafka-headless.kafka.svc.cluster.local:9092,kafka-1.kafka-headless.kafka.svc:9092", "x");
        assert_eq!(list.len(), 2);
        assert!(list.iter().all(|h| h.0 == "kafka-headless" && h.2 == 9092));
        assert_eq!(hits("kafka:9092, redis:6379", "kafka").len(), 1, "redis is not in namespace kafka");
        assert_eq!(hits("kafka.kafka:9092,schema-registry.kafka:8081", "x").len(), 2);
        assert_eq!(one("redis://:secret@redis.personlig:6379/0", "x"), ("redis".into(), 6379));
        assert_eq!(one("http://schema-registry.kafka:8081/subjects", "x"), ("schema-registry".into(), 8081));
    }

    #[test]
    fn ordinary_text_never_matches() {
        for v in [
            "kafka-events",
            "use kafka for events",
            "my-web-app",
            "web_server",
            "api.github.com",
            "kafka.example.com:9092",
            "redis.personlig.example:6379",
            "web.other-ns:80",
            "api.personlig:7777",
            "db_host",
            "v1.web.kns-spike",
            "",
            "info",
        ] {
            assert!(hits(v, "kns-spike").is_empty() && hits(v, "personlig").is_empty(), "{v}");
        }
        assert!(hits("api.personlig", "x").is_empty(), "two ports and no hint: unknown port, no hit");
        // single-port Services in the home namespace: app names and prose stay text
        for v in ["web", "db", "use web for events", "web db", " web "] {
            assert!(hits(v, "kns-spike").is_empty(), "{v}");
        }
        assert!(hits_k("use web for events", "kns-spike", true).is_empty(), "prose, even for an address key");
        assert_eq!(hits_k("web, db", "kns-spike", true).len(), 2, "a list of an address key");
        assert!(address_key("DB_HOST") && address_key("KAFKA_BOOTSTRAP_SERVERS") && address_key("SCHEMA_REGISTRY_URL"));
        assert!(!address_key("OTEL_SERVICE_NAME") && !address_key("SPRING_APPLICATION_NAME"));
        assert!(hits("http://api.personlig", "x").is_empty(), "scheme port 80 is not one of its ports");
    }

    #[test]
    fn spans_are_utf16_and_secret_hits_have_none() {
        let v = "é http://web.kns-spike:80/x";
        let h = find_cluster_addresses(v, &services(), "x", false, true);
        assert_eq!(h[0].span, Some((9, 25)), "é is one UTF-16 unit, two bytes");
        assert_eq!(find_cluster_addresses(v, &services(), "x", false, false)[0].span, None);
    }

    fn targets() -> Vec<Target> {
        let t = |service: &str, namespace: &str, port: u16, local_port: u16| Target { service: service.into(), namespace: namespace.into(), port, local_port };
        vec![
            t("kafka", "kafka", 9092, 9094),
            t("kafka-headless", "kafka", 9092, 9094),
            t("postgres", "redm-mcp", 5432, 15432),
            t("db", "kns-spike", 5432, 15433),
            t("web", "kns-spike", 80, 18080),
            t("schema-registry", "kafka", 8081, 18081),
        ]
    }

    fn rw(v: &str, home: &str) -> String {
        rewrite(v, &targets(), &services(), home, false)
    }

    #[test]
    fn rewrites_keep_scheme_userinfo_path_query() {
        assert_eq!(rw("kafka.kafka.svc.cluster.local:9092", "x"), "localhost:9094");
        assert_eq!(rw("postgres://app:pw@postgres.redm-mcp.svc:5432/app?sslmode=disable", "x"), "postgres://app:pw@localhost:15432/app?sslmode=disable");
        assert_eq!(rw("jdbc:postgresql://postgres.redm-mcp/app", "x"), "jdbc:postgresql://localhost:15432/app");
        assert_eq!(rw("http://web.kns-spike.svc.cluster.local", "x"), "http://localhost:18080");
        assert_eq!(rw("http://web.kns-spike.svc.cluster.local:80/health?x=1", "x"), "http://localhost:18080/health?x=1");
        assert_eq!(rw("host=db port=5432 dbname=app", "kns-spike"), "host=localhost port=15433 dbname=app");
        assert_eq!(
            rw("kafka-0.kafka-headless.kafka.svc.cluster.local:9092,kafka-1.kafka-headless.kafka.svc:9092", "x"),
            "localhost:9094,localhost:9094"
        );
        assert_eq!(rw("kafka.kafka:9092,schema-registry.kafka:8081", "x"), "localhost:9094,localhost:18081");
        assert_eq!(rw("redis.personlig:6379", "x"), "redis.personlig:6379", "no target: unchanged");
        assert_eq!(rw("kafka.kafka:9094", "x"), "kafka.kafka:9094", "another port of the Service: unchanged");
        assert_eq!(rw("plain text", "x"), "plain text");
    }
}
