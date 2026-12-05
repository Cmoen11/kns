import { describe, expect, it } from "vitest";
import type { DataStore, DataStoreMap } from "../ipc/types";
import { bestUser, credentialText, filterStores, openView, providerBadge, reachText, sections, totals, usedByText, workloadLabel } from "./model";

const AURORA = "orders.cluster-c4r9xk2m1abc.eu-north-1.rds.amazonaws.com";

const aurora: DataStore = {
  id: "a", kind: "sql", engine: "postgres", provider: "aurora", label: "Amazon Aurora PostgreSQL (writer)", host: AURORA, port: 5432, region: "eu-north-1", databases: ["shop"],
  usedBy: [
    { workload: { kind: "CronJob", namespace: "shop", name: "orders-nightly" }, container: "report", host: AURORA, port: 5432, keys: ["DATABASE_URL"], user: "report", iamAuth: true },
    { workload: { kind: "Deployment", namespace: "shop", name: "orders" }, container: "orders", host: AURORA, port: 5432, keys: ["DB_HOST", "DB_PASSWORD"], user: "app", userFrom: "env DB_USER", passwordFrom: "env DB_PASSWORD (secret/orders-db:password)" },
  ],
};
const pg: DataStore = {
  id: "p", kind: "sql", engine: "postgres", provider: "cluster", label: "PostgreSQL in the cluster", host: "postgres.shop", port: 5432,
  server: { workload: { kind: "StatefulSet", namespace: "shop", name: "postgres" }, container: "postgres", image: "postgres:17", port: 5432, services: ["postgres.shop"] },
  usedBy: [{ workload: { kind: "Deployment", namespace: "shop", name: "worker" }, container: "worker", host: "postgres", port: 5432, keys: ["PGHOST"] }],
};
const os: DataStore = {
  id: "o", kind: "search", engine: "opensearch", provider: "openSearchService", label: "Amazon OpenSearch Service", host: "vpc-logs-x.eu-west-1.es.amazonaws.com", port: 443, inVpc: true,
  usedBy: [{ workload: { kind: "Deployment", namespace: "payments", name: "payments-api" }, container: "api", host: "logs", port: 443, keys: ["OPENSEARCH_URL"] }],
};
const map: DataStoreMap = { stores: [aurora, pg, os], workloads: 9, at: "2026-12-05T10:00:00Z" };

describe("datastores model", () => {
  it("sections by kind, databases first", () => {
    const g = sections(map);
    expect(g.map((s) => [s.kind, s.stores.map((x) => x.id)])).toEqual([["sql", ["a", "p"]], ["search", ["o"]]]);
    expect(sections(null)).toEqual([]);
  });

  it("filters on every word: host, label, users, keys, region", () => {
    expect(filterStores(map.stores, "aurora").map((s) => s.id)).toEqual(["a"]);
    expect(filterStores(map.stores, "worker").map((s) => s.id)).toEqual(["p"]);
    expect(filterStores(map.stores, "payments OPENSEARCH_URL").map((s) => s.id)).toEqual(["o"]);
    expect(filterStores(map.stores, "eu-north-1 shop").map((s) => s.id)).toEqual(["a"]);
    expect(sections(map, "nothing-like-this")).toEqual([]);
  });

  it("opens an app's endpoint on a long-running workload, with the endpoint preselected", () => {
    expect(bestUser(aurora)?.workload.name).toBe("orders");
    expect(openView(aurora)).toEqual({ kind: "database", ref: { gvr: { group: "apps", version: "v1", resource: "deployments" }, namespace: "shop", name: "orders" }, prefer: { host: AURORA, port: 5432 } });
    expect(openView(os)).toMatchObject({ kind: "opensearch", ref: { name: "payments-api" }, prefer: { host: "logs", port: 443 } });
  });

  it("prefers the ExternalName Service's host in the database view (it follows the Service), the env's in the search view", () => {
    const viaSvc: DataStore = { ...aurora, viaService: "orders-db.shop", usedBy: [{ ...aurora.usedBy[1], host: "orders-db" }] };
    expect(openView(viaSvc)).toMatchObject({ kind: "database", prefer: { host: AURORA, port: 5432 } });
    expect(openView({ ...os, viaService: "logs.payments" })).toMatchObject({ kind: "opensearch", prefer: { host: "logs", port: 443 } });
  });

  it("opens a server in the cluster on its own workload", () => {
    expect(openView(pg)).toEqual({ kind: "database", ref: { gvr: { group: "apps", version: "v1", resource: "statefulsets" }, namespace: "shop", name: "postgres" } });
    expect(openView(undefined)).toBe("no row selected");
    expect(openView({ ...os, usedBy: [] })).toBe("no workload to open it through");
  });

  it("names the users and how they sign in, never a secret", () => {
    expect(usedByText(aurora, false)).toBe("cronjob/orders-nightly, orders");
    expect(usedByText(aurora, true, 1)).toBe("shop/cronjob/orders-nightly +1");
    expect(usedByText({ ...pg, usedBy: [] }, false)).toBe("no app in view names it");
    expect(workloadLabel({ kind: "StatefulSet", namespace: "a", name: "b" })).toBe("sts/b");
    expect(credentialText(aurora.usedBy[1])).toBe("as app (env DB_USER) · password from env DB_PASSWORD (secret/orders-db:password)");
    expect(credentialText(aurora.usedBy[0])).toBe("as report · AWS IAM token");
    expect(credentialText(pg.usedBy[0])).toBe("no credentials in the env");
  });

  it("counts and words", () => {
    expect(totals(map)).toEqual({ sql: 2, search: 1, apps: 4 });
    expect(providerBadge("auroraReader")).toBe("Aurora reader");
    expect(reachText(os)).toMatch(/VPC/);
    expect(reachText({ ...os, inVpc: false })).toMatch(/public/);
  });
});
