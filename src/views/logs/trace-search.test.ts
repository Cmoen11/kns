import { afterEach, describe, expect, it, vi } from "vitest";
import type { Backend, LogQuery, Row, SearchDocsRequest } from "../../ipc/types";
import { logsMock } from "../../ipc/mock/logs";
import { divergence, timeline } from "./investigation";
import { exposeTraceIndex, traceIndices } from "./trace-indices";
import { searchIndex, searchNamespace } from "./trace-search";

const q = { key: "traceId", id: "demo-failed", second: "demo-ok" };
const row = (name: string, namespace = "shop"): Row => ({ uid: name + "-uid", cells: [], name, namespace, labels: { app: name.split("-")[0] } });
const controller = () => new AbortController();

function reader(rows: Row[]) {
  const stopped = vi.fn(), queries: LogQuery[] = [];
  const b: Pick<Backend, "subscribeTable" | "streamLogs" | "podsFor"> = {
    subscribeTable(query, emit) {
      expect(query).toMatchObject({ context: "ctx", namespace: "shop" });
      emit({ type: "snapshot", rows, columns: [] });
      return stopped;
    },
    podsFor: async (ref, uid) => {
      if (ref.name === "gone") throw new Error("replaced");
      expect(ref.context).toBe("ctx");
      expect(uid).toBe(ref.name + "-uid");
      return [{ namespace: "shop", name: ref.name, uid, phase: "Running", containers: ["main"], initContainers: [], ephemeralContainers: [] }];
    },
    streamLogs(query, emit) {
      queries.push(query);
      const unsub = logsMock.streamLogs(query, emit);
      return () => { stopped(); unsub(); };
    },
  };
  return { b, stopped, queries };
}

describe("bounded namespace trace", () => {
  afterEach(() => vi.useRealTimers());

  it("reads at most eight other pods in one namespace, preferring different apps and releasing each stream", async () => {
    vi.useFakeTimers();
    const { b, stopped, queries } = reader([row("other", "other"), row("known"), row("web-a"), row("web-b"), ...["api", "checkout", "orders", "worker", "extra1", "extra2", "extra3", "extra4"].map((s) => row(s))]);
    const search = searchNamespace(b, "ctx", "shop", q, [{ namespace: "shop", pod: "known", ms: 0, text: "", container: "main" }], controller().signal);
    await vi.runAllTimersAsync();
    const result = await search;
    expect(queries).toHaveLength(8);
    expect(queries.every((query) => !query.follow && query.parse && query.tailLines === 500 && query.targets[0].namespace === "shop")).toBe(true);
    expect(queries.map((query) => query.targets[0].pod)).toEqual(["web-a", "api", "checkout", "orders", "worker", "extra1", "extra2", "extra3"]);
    expect(stopped).toHaveBeenCalledTimes(9);
    const a = timeline(result.lines, q.key, q.id), b2 = timeline(result.lines, q.key, q.second);
    expect(a.map((l) => l.pod)).toEqual(["web-a", "api", "orders", "worker", "checkout"]);
    expect(divergence(a, b2)).toBe(3);
    expect(result.issues[0]).toContain("8 of 10");
  });

  it("reports forbidden reads and stale UIDs without dropping other evidence", async () => {
    vi.useFakeTimers();
    const { b } = reader([row("gone"), row("web")]);
    const search = searchNamespace(b, "ctx", "shop", q, [], controller().signal);
    await vi.runAllTimersAsync();
    const result = await search;
    expect(result.issues[0]).toContain("replaced");
    expect(result.lines).toHaveLength(2);
    b.subscribeTable = (_, emit) => { emit({ type: "state", state: "forbidden" }); return () => {}; };
    await expect(searchNamespace(b, "ctx", "shop", q, [], controller().signal)).rejects.toBe("forbidden");
    await expect(searchNamespace(b, "ctx", "", q, [], controller().signal)).rejects.toThrow("single namespace");
  });

  it("stops a pending watch when the caller leaves", async () => {
    const c = controller(), stop = vi.fn();
    const { b } = reader([]);
    b.subscribeTable = () => stop;
    const search = searchNamespace(b, "ctx", "shop", q, [], c.signal);
    c.abort();
    await expect(search).rejects.toThrow("Cancelled");
    expect(stop).toHaveBeenCalledOnce();
  });
});

describe("existing OpenSearch session", () => {
  it("confines an exact term query to a named active index and ignores unrelated hits", async () => {
    const target = { name: "search", session: "session", index: "logs-app", context: "ctx" };
    const remove = exposeTraceIndex(target);
    const searchDocs = vi.fn(async (req: SearchDocsRequest) => {
      expect(req.session).toBe("session");
      expect(JSON.parse(req.dsl!).query.bool.should).toContainEqual({ term: { trace_id: q.id } });
      const hit = (value: string) => ({ id: value, index: "logs-app", source: value, values: ["2026-10-10T00:01:02Z", value] });
      return { columns: ["@timestamp", "trace_id"], hits: [hit(q.id), hit(q.id + "-other")], totalExact: true, request: "" };
    });
    expect(traceIndices("other")).toEqual([]);
    expect(traceIndices("ctx")).toEqual([target]);
    await expect(searchIndex({ searchDocs }, "other", target, q, controller().signal)).rejects.toThrow("context");
    expect(searchDocs).not.toHaveBeenCalled();
    expect((await searchIndex({ searchDocs }, "ctx", target, q, controller().signal)).lines).toHaveLength(1);
    remove();
    expect(traceIndices("ctx")).toEqual([]);
  });
});
