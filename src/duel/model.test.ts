import { describe, expect, it } from "vitest";
import { duelMock } from "../ipc/mock/duel";
import { mockState } from "../ipc/mock/shared";
import type { DuelBackend, DuelResult, DuelSample } from "../ipc/types";
import { compare, ignoreIssue, MAX_CASES, pathIssue, readSuites, runCases, suiteKey, updateSuite, type Run } from "./model";

const sample = (body: string, status = 200, redactions = 0): DuelSample => ({ body, status, redactions, bytes: body.length, elapsedMs: 5 });
const result = (a: unknown, b: unknown): DuelResult => ({ cluster: sample(JSON.stringify(a)), local: sample(JSON.stringify(b)) });
const query = { context: "default", forwardId: "duel-demo", localPort: 8080 };
const test = { path: "/api/orders/123", ignore: "timestamp" };

describe("duel comparison", () => {
  it("retains arrays, escapes pointers and compares keys independently of their order", () => {
    const data = result({ a: { id: "1" }, rows: [{ ts: 123, total: 12 }], "a/b~": 1 }, { "a/b~": 2, rows: [{ total: 15, ts: 456 }], a: { id: "2" } });
    const diff = compare(data, "ts, /a/id");
    expect(diff.ignored).toBe(2);
    expect(diff.changes.map((r) => r.pointer)).toEqual(["/a~1b~0", "/rows/0/total"]);
    expect(compare(data, "ts, /a/id, /a~1b~0, /rows/0/total").outcome).toBe("Match");
  });

  it("distinguishes missing from null and handles property names inherited from Object", () => {
    const data = { cluster: sample('{"__proto__":null,"constructor":1,"a":[null]}'), local: sample('{"a":[]}') };
    const diff = compare(data, "");
    expect(diff.count).toBe(3);
    expect(diff.changes[0]).toMatchObject({ field: "/__proto__", cluster: "null", local: "— missing —" });
  });

  it("shows text line differences and a non-ignorable HTTP status", () => {
    const data = { cluster: sample("a\nb"), local: sample("a\nc", 404) };
    expect(compare(data, "HTTP status").changes.map((r) => r.field)).toEqual(["HTTP status", "Line 2"]);
    expect(compare({ cluster: sample("ok", 404), local: sample("ok", 404) }, "").outcome).toBe("HTTP error");
  });

  it("never passes incomplete results as matches", () => {
    const ok = sample("{}");
    expect(compare({ cluster: ok, local: { elapsedMs: 3, error: "offline" } }, "").outcome).toBe("Unavailable");
    expect(compare({ cluster: ok, local: sample("{}", 200, 1) }, "").outcome).toBe("Partial");
    expect(compare({ cluster: sample("9007199254740992"), local: sample("9007199254740993") }, "").outcome).toBe("Partial");
  });

  it("stops comparisons on over-nested JSON in a plain text response", () => {
    const value = sample("[".repeat(5000) + "1" + "]".repeat(5000));
    expect(compare({ cluster: value, local: value }, "").outcome).toBe("Partial");
  });

  it("counts all diffs but bounds the rendered table", () => {
    const data = result(Array(300).fill(0), Array(300).fill(1));
    const diff = compare(data, "");
    expect(diff.changes).toHaveLength(100);
    expect(diff.count).toBe(300);
  });

  it("rejects URLs, encoded controls, credentials and malformed exclusions", () => {
    for (const path of ["https://host", "//host", "/%2fhost", "/abc#part", "/%0a", "/?token=value", "/?Api%4Bey=secret", "/path with spaces"]) {
      expect(pathIssue(path), path).toBeTruthy();
    }
    expect(pathIssue("/orders?limit=10&q=two%20words")).toBeUndefined();
    expect(ignoreIssue("/a~9")).toBeTruthy();
    expect(ignoreIssue("timestamp, /a~0b~1")).toBeUndefined();
  });
});

describe("duel cases", () => {
  it("keeps named ports distinct and removes arbitrary fields from persisted rows", () => {
    const f = { context: "dev", target: { kind: "service" as const, name: "orders", namespace: "shop" }, remotePort: 80 };
    const key = suiteKey(f);
    expect(key).toBe('["dev","shop","service","orders",80]');
    expect(suiteKey({ ...f, remotePort: "http" })).not.toBe(key);
    const state = readSuites({ cases: { [key]: [{ ...test, body: "ignored" }, { ...test, path: "//host" }] } });
    expect(state.cases[key]).toEqual([test]);
    const saved = updateSuite(state, key, { ...test, ignore: "id" });
    expect(saved.cases[key]).toEqual([{ ...test, ignore: "id" }]);
    expect(updateSuite(saved, key, test, true).cases).toEqual({});
  });

  it("compares the demo, saves and restores the same test without response data", async () => {
    mockState.delete("duel");
    const req = { ...query, path: test.path };
    const data = await duelMock.duelGet(req);
    expect(compare(data, test.ignore).changes.map((row) => row.field)).toEqual(["/total"]);
    expect(compare(data, "timestamp,/total").outcome).toBe("Match");
    await duelMock.duelSave(req, test.ignore, false);
    const read = () => readSuites((mockState.get("duel") as { data: unknown }).data);
    expect(Object.values(read().cases)).toEqual([[test]]);
    await duelMock.duelSave(req, test.ignore, true);
    expect(read().cases).toEqual({});
    mockState.delete("duel");
  });

  it("replays sequentially, caps suite length and stops between requests", async () => {
    const tests = Array.from({ length: 40 }, (_, i) => ({ path: "/orders/" + i, ignore: "" }));
    const backend: DuelBackend = { ...duelMock, duelGet: async () => result({}, {}) };
    const rows: Run[] = [];
    const c = new AbortController();
    await runCases(backend, query, tests, c.signal, (r) => rows.push(r));
    expect(rows).toHaveLength(MAX_CASES);
    const before = rows.length;
    await runCases(backend, query, tests, c.signal, (r) => { rows.push(r); c.abort(); });
    expect(rows).toHaveLength(before + 1);
  });

  it("stops when the selected forward disappears", async () => {
    const rows: Run[] = [];
    await runCases(duelMock, { ...query, forwardId: "gone" }, [test, test], new AbortController().signal, (r) => rows.push(r));
    expect(rows).toHaveLength(1);
    expect(rows[0].error).toContain("forward");
  });
});
