import { describe, expect, it } from "vitest";
import { contrast, divergence, idsOf, pickRequest, requestOf, snapshotLogs, timeline, traceQuery, type EvidenceLine } from "./investigation";
import { GAP, LogSession } from "./session";
import { exactFilter } from "./structured";

const line = (ms: number, fields: [string, string][], text = ""): EvidenceLine => ({
  namespace: "shop", pod: "web", container: "main", node: "n1", fields, ms, text,
});

describe("log evidence snapshot", () => {
  it("retains a selected line outside the limit, ignores markers and filters, and keeps pod names scoped", () => {
    const s = new LogSession({ cap: 10, schedule: () => {} });
    const a = s.addSource("shop", "api", "web"), b = s.addSource("other", "api", "web");
    s.enqueue(a, [{ ms: 1, text: "first", level: "error" }, { ms: 2, text: "second", level: "info" }]);
    s.note(GAP, "connection lost");
    s.enqueue(b, [{ ms: 3, text: "third", level: "info" }]);
    s.flush();
    s.setFieldFilters([exactFilter("level", "error")]);
    s.setCursor(0);
    const snap = snapshotLogs(s, [
      { name: "api", namespace: "shop", containers: [], initContainers: [], ephemeralContainers: [], node: "a", phase: "Running" },
      { name: "api", namespace: "other", containers: [], initContainers: [], ephemeralContainers: [], node: "b", phase: "Running" },
    ], 2);
    expect(snap.lines.map((l) => [l.node, l.text])).toEqual([["a", "first"], ["b", "third"]]);
    expect(snap.selected).toBe(snap.lines[0]);
    expect(snap.skipped).toBe(1);
    s.clear();
    expect(snap.selected?.text).toBe("first");
  });
});

describe("contrast", () => {
  it("recognises access logs and status aliases and strips query strings", () => {
    expect(requestOf(line(1, [], '10.1.2.3 "GET /api?test=1 HTTP/1.1" 503 87'))).toMatchObject({ status: 503, method: "GET", path: "/api" });
    expect(requestOf(line(2, [["http.response.status_code", "200"], ["http.route", "/payments"], ["http.request.method", "post"]]))).toMatchObject({ status: 200, method: "POST", path: "/payments" });
    expect(requestOf(line(3, [["status", "crash"]]))).toBeUndefined();
  });

  it("compares a single route and method, counting repeated pairs once and omitting redirects, secrets and unique IDs", () => {
    const failed = line(0, [["status", "503"], ["path", "/pay"], ["method", "POST"], ["payment", "bank"], ["payment", "bank"], ["trace_id", "bad"], ["access_token", "sensitive"]]);
    const requests = [
      failed,
      { ...line(1, [["payment", "bank"]], "POST /pay?user=me 200"), pod: "orders" },
      { ...line(2, [], "POST /pay 204"), pod: "orders" },
      line(3, [], "POST /pay 302"),
      line(4, [], "POST /other 503"),
      line(5, [], "GET /pay 400"),
    ].map((l) => requestOf(l)!);
    expect(pickRequest(requests, failed)).toBe(requests[0]);
    expect(pickRequest(requests)).toBe(requests[5]);
    const report = contrast(requests, "/pay", "POST");
    expect(report).toMatchObject({ bad: 1, good: 2, other: 1 });
    expect(report.differences).toHaveLength(2);
    expect(report.differences[0]).toMatchObject({ field: "Pod", value: "shop/web", bad: 1, good: 0, gap: 1 });
    expect(report.differences[1]).toMatchObject({ field: ".payment", value: "bank", bad: 1, good: 1, gap: 0.5 });
    expect(report.differences[1].control).toBe(requests[1]);
  });

  it("suppresses high-cardinality fields and never ranks without both groups", () => {
    const requests = Array.from({ length: 130 }, (_, i) => requestOf(line(i, [["status", i ? "500" : "200"], ["dynamic", String(i)]]))!);
    expect(contrast(requests, "", "")).toMatchObject({ capped: true, differences: [] });
    expect(contrast(requests.slice(1, 10), "", "")).toMatchObject({ good: 0, bad: 9, differences: [] });
  });
});

describe("trace", () => {
  it("prefers the selected trace and supports explicit correlation keys", () => {
    const selected = line(1, [["orderId", "order"], ["trace_id", "12"]]);
    const snap = { lines: [selected, line(2, [["traceId", "13"]])], selected, skipped: 0 };
    expect(idsOf(selected)[0]).toEqual(["trace_id", "12"]);
    expect(traceQuery(snap, [])).toEqual({ key: "trace_id", id: "12", second: "" });
    expect(traceQuery(snap, ["orderId=AA=X", "BB"])).toEqual({ key: "orderId", id: "AA=X", second: "BB" });
    expect(traceQuery(snap, ["some-other"])).toEqual({ key: "traceId", id: "some-other", second: "" });
  });

  it("keeps exact values across spellings and finds the first changed or missing event", () => {
    const lines = [
      line(100, [["traceId", "a"], ["service", "payment"], ["status", "500"]]),
      line(50, [["trace_id", "a"], ["service", "web"]]),
      line(8, [["traceId", "ab"]]),
      line(5, [["trace.id", "b"], ["service", "web"]]),
      line(6, [["traceId", "b"], ["service", "payment"], ["status", "200"]]),
    ];
    const a = timeline(lines, "traceId", "a"), b = timeline(lines, "traceId", "b");
    expect(a.map((l) => l.ms)).toEqual([50, 100]);
    expect(divergence(a, b)).toBe(1);
    expect(divergence(a, b.slice(0, 1))).toBe(1);
    expect(divergence(a.slice(0, 1), b.slice(0, 1))).toBeNull();
  });
});
