import { describe, expect, it } from "vitest";
import type { DbTarget } from "../ipc/types";
import {
  allTargets, approxRows, canOpen, credentialLabel, defaultVia, filterTree, hostPort, looksLikeDatabase, mayUseDatabase, preferredTarget, resultSummary, sameHost, routeLabel, selectSql, targetKey, targetLabel, toTsv,
} from "./model";

const ref = (resource: string, name: string, group = resource === "pods" || resource === "services" ? "" : "apps") => ({ gvr: { group, version: "v1", resource }, namespace: "ns", name });

describe("database model", () => {
  it("offers the menu entry for rows named like a database", () => {
    for (const n of ["postgres-0", "payments-pg-1", "orders-db-7f9c-abcde", "mysql", "mariadb-galera-0", "timescale-0", "app-postgresql-0"]) {
      expect(looksLikeDatabase(ref("pods", n)), n).toBe(true);
    }
    for (const n of ["web-7f9c", "postgres-exporter-1", "pgbouncer-0", "pgadmin", "dbt-runner", "debug-pod", "mysql-backup-123"]) {
      expect(looksLikeDatabase(ref("pods", n)), n).toBe(false);
    }
    expect(looksLikeDatabase(ref("statefulsets", "postgres"))).toBe(true);
    expect(looksLikeDatabase(ref("configmaps", "postgres", ""))).toBe(false);
    expect(looksLikeDatabase({ gvr: { group: "postgresql.cnpg.io", version: "v1", resource: "clusters" }, namespace: "ns", name: "main" })).toBe(true);
    expect(canOpen(ref("nodes", "x", ""))).toBe(false);
  });

  it("filters the tree", () => {
    const tree = [
      { name: "public", tables: [{ name: "orders", kind: "table" }, { name: "customers", kind: "table" }] },
      { name: "audit", tables: [{ name: "events", kind: "table" }] },
    ];
    expect(filterTree(tree, "")).toEqual(tree);
    expect(filterTree(tree, "ORD")).toEqual([{ name: "public", tables: [{ name: "orders", kind: "table" }] }]);
    expect(filterTree(tree, "aud")).toEqual([tree[1]]);
    expect(filterTree(tree, "zzz")).toEqual([]);
  });

  it("formats", () => {
    expect(approxRows(undefined)).toBe("");
    expect(approxRows(12)).toBe("~12");
    expect(approxRows(1200)).toBe("~1.2k");
    expect(approxRows(45_000)).toBe("~45k");
    expect(approxRows(3_000_000)).toBe("~3M");
    expect(resultSummary({ columns: [{ name: "a" }], rows: [["1"]], truncated: false, elapsedMs: 3 })).toBe("1 row · 3 ms");
    expect(resultSummary({ columns: [{ name: "a" }], rows: [["1"], ["2"]], truncated: true, elapsedMs: 3 })).toBe("2+ rows · 3 ms");
    expect(resultSummary({ columns: [], rows: [], truncated: false, affected: 2, command: "UPDATE 2", elapsedMs: 1 })).toBe("UPDATE 2 · 2 rows changed · 1 ms");
    expect(credentialLabel({ user: "app", database: "shop", from: "secret/pg" })).toBe("app → shop · secret/pg");
    expect(credentialLabel({ user: "postgres" })).toBe("postgres · no password");
    expect(selectSql("postgres", "public", "orders")).toBe("SELECT * FROM public.orders LIMIT 100;");
    expect(selectSql("postgres", "public", "Order Items")).toBe('SELECT * FROM public."Order Items" LIMIT 100;');
    expect(selectSql("mysql", "shop", "a`b")).toBe("SELECT * FROM shop.`a``b` LIMIT 100;");
    expect(toTsv({ columns: [{ name: "a" }, { name: "b" }], rows: [["x\ty", null]], truncated: false, elapsedMs: 0 })).toBe("a\tb\nx y\t");
  });

  it("offers the menu entry on app rows whose env may name a database", () => {
    for (const n of ["api-7f9c-abcde", "checkout", "orders-worker-0"]) expect(mayUseDatabase(ref("pods", n)), n).toBe(true);
    expect(mayUseDatabase(ref("deployments", "api"))).toBe(true);
    for (const n of ["redis-0", "kafka-1", "ingress-nginx-controller", "postgres-exporter", "pgbouncer-1"]) expect(mayUseDatabase(ref("pods", n)), n).toBe(false);
    expect(mayUseDatabase({ ...ref("pods", "api"), namespace: "kube-system" })).toBe(false);
    expect(mayUseDatabase(ref("services", "company-pays-backend"))).toBe(true);
    expect(mayUseDatabase(ref("daemonsets", "agent"))).toBe(true);
    expect(mayUseDatabase(ref("services", "redis"))).toBe(false);
    expect(mayUseDatabase(ref("configmaps", "api", ""))).toBe(false);
  });

  it("describes databases outside the pod", () => {
    const writer: DbTarget = {
      engine: "postgres", namespace: "payments", pod: "api-0", container: "api", image: "acme/api", port: 5432, credentials: [],
      external: { host: "pay.cluster-x.eu-west-1.rds.amazonaws.com", provider: "aurora", label: "Amazon Aurora PostgreSQL (writer)", region: "eu-west-1", keys: ["DB_HOST"], via: ["relay", "direct"] },
    };
    const reader: DbTarget = { ...writer, external: { ...writer.external!, host: "pay.cluster-ro-x.eu-west-1.rds.amazonaws.com", provider: "auroraReader", label: "Amazon Aurora PostgreSQL (reader)" } };
    const server: DbTarget = { engine: "mysql", namespace: "shop", pod: "mysql-0", container: "mysql", image: "mysql:8", port: 3306, credentials: [], others: [writer, reader] };
    expect(targetLabel(writer)).toBe("Amazon Aurora PostgreSQL (writer) · pay.cluster-x.eu-west-1.rds.amazonaws.com:5432 · eu-west-1");
    expect(targetLabel(server)).toBe("MySQL in mysql-0 · mysql");
    expect(allTargets(server).map(targetKey)).toEqual(["mysql/pod/mysql-0/mysql:3306", "postgres/pay.cluster-x.eu-west-1.rds.amazonaws.com:5432", "postgres/pay.cluster-ro-x.eu-west-1.rds.amazonaws.com:5432"]);
    expect(allTargets(server)[0].others).toBeUndefined();
    // no relay pod in a read-only context
    expect(defaultVia(writer.external!, false)).toBe("relay");
    expect(defaultVia(writer.external!, true)).toBe("direct");
    expect(defaultVia({ ...writer.external!, via: ["relay"] }, true)).toBeUndefined();
    expect(hostPort("fd00::1", 5432)).toBe("[fd00::1]:5432");
    const session = { id: "db-1", engine: "postgres" as const, user: "app", database: "pay", serverVersion: "16.6", databases: [] };
    expect(routeLabel({ ...session, via: "relay", relay: { namespace: "payments", pod: "kns-relay-x7k2p" } })).toBe("via relay pod kns-relay-x7k2p in payments");
    expect(routeLabel({ ...session, via: "direct" })).toBe("direct from this machine");
    expect(routeLabel(session)).toBe("");
  });

  it("picks the database :datastores asked for", () => {
    const base = { engine: "postgres" as const, namespace: "shop", pod: "orders-1", container: "orders", image: "x", port: 5432, credentials: [] };
    const ext = (host: string, provider: "aurora" | "auroraReader" | "cluster", service?: string) => ({ host, provider, label: provider, keys: [], via: ["relay" as const], service });
    const writer: DbTarget = { ...base, external: ext("orders.cluster-x.eu-north-1.rds.amazonaws.com", "aurora") };
    const reader: DbTarget = { ...base, external: ext("orders.cluster-ro-x.eu-north-1.rds.amazonaws.com", "auroraReader") };
    const svc: DbTarget = { ...base, external: ext("pg", "cluster", "pg.shop") };
    const all = [writer, reader, svc];
    expect(preferredTarget(all, { host: "orders.cluster-ro-x.eu-north-1.rds.amazonaws.com", port: 5432 })).toBe(reader);
    expect(preferredTarget(all, { host: "pg.shop.svc.cluster.local", port: 5432 })).toBe(svc);
    expect(preferredTarget(all, { host: "pg", port: 6432 })).toBe(svc);
    expect(preferredTarget(all, { host: "nope", port: 5432 })).toBeUndefined();
    expect(preferredTarget(all, undefined)).toBeUndefined();
    expect(sameHost("a.b.svc.", "A.b")).toBe(true);
  });
});
