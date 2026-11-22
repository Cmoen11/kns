//! Pure: `find_cluster_addresses(value, services) -> Vec<Hit>` recognising every spelling of a
//! Service address (name, name.ns, name.ns.svc, name.ns.svc.cluster.local; URLs, DSNs, JDBC, comma
//! lists) and `rewrite(value, rewrites, local_ports)` (§3 B-dev). No commands.
//! Owner: B-dev. Created empty by A1 (docs/plan-features.md §2.1).
