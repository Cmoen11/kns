import { describe, expect, it } from "vitest";
import type { SearchCandidate, SearchHits, SearchIndex } from "../ipc/types";
import {
  authLabel, candidateLabel, consoleTemplate, defaultMode, filterIndices, formatBytes, formatCount, healthTone, hitsSummary, hitsTsv, isReadRequest, looksLikeSearch,
  mayUseSearch, needsAsk, offerSearch, parseConsole, preferredCandidate, providerLabel,
} from "./model";

const ref = (resource: string, name: string, namespace = "shop", group = resource === "pods" || resource === "services" ? "" : "apps") => ({ gvr: { group, version: "v1", resource }, namespace, name });

describe("search rows", () => {
  it("offers the view on search servers and on apps", () => {
    expect(looksLikeSearch(ref("statefulsets", "opensearch"))).toBe(true);
    expect(looksLikeSearch(ref("pods", "elasticsearch-master-0"))).toBe(true);
    expect(looksLikeSearch(ref("services", "search"))).toBe(true);
    expect(looksLikeSearch(ref("deployments", "opensearch-dashboards"))).toBe(false);
    expect(looksLikeSearch(ref("deployments", "kibana"))).toBe(false);
    expect(looksLikeSearch(ref("configmaps", "opensearch", "shop", ""))).toBe(false);
    expect(mayUseSearch(ref("deployments", "orders-api"))).toBe(true);
    expect(mayUseSearch(ref("deployments", "postgres"))).toBe(false);
    expect(mayUseSearch(ref("deployments", "coredns", "kube-system"))).toBe(false);
    expect(mayUseSearch(ref("services", "orders-api"))).toBe(true);
    expect(mayUseSearch(ref("services", "redis"))).toBe(false);
    expect(offerSearch(ref("services", "opensearch"))).toBe(true);
    expect(offerSearch(ref("deployments", "redis"))).toBe(false);
  });
});

const ix = (name: string, extra: Partial<SearchIndex> = {}): SearchIndex => ({ name, system: name.startsWith("."), ...extra });

describe("index list", () => {
  const all = [ix("orders-2026.12", { aliases: ["orders"] }), ix("customers"), ix(".kibana_1"), ix(".ds-logs-app-000001", { dataStream: "logs-app" })];
  it("hides system indices unless shown or typed", () => {
    expect(filterIndices(all, "", false).map((i) => i.name)).toEqual(["orders-2026.12", "customers"]);
    expect(filterIndices(all, "", true)).toHaveLength(4);
    expect(filterIndices(all, ".kib", false).map((i) => i.name)).toEqual([".kibana_1"]);
    expect(filterIndices(all, "orders", false).map((i) => i.name)).toEqual(["orders-2026.12"]);
    expect(filterIndices(all, "logs-app", true).map((i) => i.name)).toEqual([".ds-logs-app-000001"]);
  });
  it("formats", () => {
    expect([healthTone("green"), healthTone("yellow"), healthTone("red"), healthTone(undefined)]).toEqual(["ok", "warn", "error", "muted"]);
    expect([formatBytes(undefined), formatBytes(512), formatBytes(5_242_880), formatBytes(12_500_000_000)]).toEqual(["", "512 B", "5.2 MB", "13 GB"]);
    expect([formatCount(999), formatCount(1234), formatCount(56_789), formatCount(1_234_567)]).toEqual(["999", "1.2k", "57k", "1.2M"]);
  });
});

const cand = (over: Partial<SearchCandidate> = {}): SearchCandidate => ({
  id: "0", flavor: "opensearch", url: "https://vpc-logs-x.eu-west-1.es.amazonaws.com:443", host: "vpc-logs-x.eu-west-1.es.amazonaws.com", port: 443, scheme: "https", schemeGuessed: false,
  provider: { kind: "awsOpenSearch", region: "eu-west-1" }, route: "remote", inVpc: true, container: "api", keys: ["OPENSEARCH_URL"],
  auth: { kind: "sigv4", service: "es", region: "eu-west-1", profile: "prod" }, suggestedMode: "relay", ...over,
});

describe("candidates", () => {
  it("labels and modes", () => {
    expect(candidateLabel(cand())).toBe("https://vpc-logs-x.eu-west-1.es.amazonaws.com:443 · Amazon OpenSearch Service · eu-west-1");
    expect(providerLabel({ kind: "awsOpenSearchServerless", region: "us-east-1" })).toBe("OpenSearch Serverless · us-east-1");
    expect(authLabel(cand().auth)).toBe("SigV4 (es) · AWS profile prod");
    expect(authLabel({ kind: "basic", user: "admin", from: "env OPENSEARCH_PASSWORD" })).toBe("as admin · env OPENSEARCH_PASSWORD");
    expect(authLabel({ kind: "none" })).toBe("no auth");
    expect(defaultMode(cand(), false)).toBe("relay");
    expect(defaultMode(cand(), true)).toBe("direct");
    expect(defaultMode(cand({ route: "pod" }), false)).toBe("auto");
    expect(needsAsk(cand(), "relay")).toBe(true);
    expect(needsAsk(cand(), "direct")).toBe(false);
  });

  it("picks the endpoint :datastores asked for", () => {
    const aws = cand();
    const svc = cand({ id: "1", host: "opensearch.search.svc.cluster.local", port: 9200, route: "cluster" });
    expect(preferredCandidate([aws, svc], { host: "opensearch.search", port: 9200 })?.id).toBe("1");
    expect(preferredCandidate([aws, svc], { host: aws.host.toUpperCase(), port: 443 })?.id).toBe(aws.id);
    expect(preferredCandidate([aws, svc], { host: "elsewhere.example.com", port: 443 })).toBeUndefined();
    expect(preferredCandidate([aws, svc], undefined)).toBeUndefined();
  });
});

describe("console", () => {
  it("parses METHOD /path and a body", () => {
    expect(parseConsole("GET /_cat/indices?v\n")).toEqual({ method: "GET", path: "/_cat/indices?v", body: undefined });
    expect(parseConsole("\n# comment\npost orders/_search\n{\n  \"size\": 1\n}\n")).toEqual({ method: "POST", path: "/orders/_search", body: '{\n  "size": 1\n}' });
    expect(parseConsole("/_cluster/health")).toEqual({ method: "GET", path: "/_cluster/health", body: undefined });
    expect(parseConsole("")).toBeNull();
    expect(parseConsole("GET")).toBeNull();
    expect(parseConsole("GET /a /b")).toBeNull();
    expect(consoleTemplate(null)).toContain("_cat/indices");
    expect(consoleTemplate("orders")).toMatch(/^POST \/orders\/_search\n/);
  });
  it("knows which requests only read (search.rs is_read_request)", () => {
    for (const [m, p] of [["GET", "/x"], ["HEAD", "/x"], ["POST", "/orders/_search"], ["POST", "/_msearch"], ["POST", "/x/_count"], ["POST", "/_plugins/_sql?format=json"], ["POST", "/x/_explain/1"], ["post", "/_s%65arch"], ["POST", "/_all/_search"]]) {
      expect(isReadRequest(m, p), `${m} ${p}`).toBe(true);
    }
    for (const [m, p] of [["PUT", "/x"], ["DELETE", "/x"], ["POST", "/x"], ["POST", "/x/_doc"], ["POST", "/_bulk"], ["POST", "/x/_update_by_query"], ["POST", "/x/_doc/_search"], ["PATCH", "/x/_search"], ["POST", "/_all/_bulk"]]) {
      expect(isReadRequest(m, p), `${m} ${p}`).toBe(false);
    }
  });
});

describe("hits", () => {
  const h: SearchHits = { columns: ["status", "total"], hits: [{ id: "1", index: "o", values: ["paid", "12.5"], source: "{}" }, { id: "2", index: "o", values: ["open\tx", null], source: "{}" }], total: 10000, totalExact: false, tookMs: 4, request: "{}" };
  it("summarises and copies", () => {
    expect(hitsSummary(h, 50)).toBe("51–52 of 10,000+ · 4 ms");
    expect(hitsSummary({ ...h, hits: [], total: 0, totalExact: true, tookMs: undefined }, 0)).toBe("0 of 0");
    expect(hitsTsv(h)).toBe("_id\tstatus\ttotal\n1\tpaid\t12.5\n2\topen x\t");
  });
});
