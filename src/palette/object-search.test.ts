import { describe, expect, it, vi } from "vitest";
import type { ApiResource, Row, TableEvent, TableQuery } from "../ipc/types";
import { createTables, tableKey } from "../store/tables";
import { rank } from "./fuzzy";
import { checkTarget, collect, coverage, needsChoice, objectQuery, planKind, supports, type KindResult } from "./object-search";
import { selectedIndex } from "./ui/ListBox";

const context = "team-test";
const deployment: ApiResource = {
  kind: "Deployment", shortNames: ["deploy"], singular: "deployment", namespaced: true,
  gvr: { group: "apps", resource: "deployments", version: "v1" }, verbs: ["list"], subresources: [], categories: [],
};
const pod: ApiResource = { ...deployment, kind: "Pod", gvr: { group: "", resource: "pods", version: "v1" } };
const cm = { ...pod, gvr: { ...pod.gvr, resource: "configmaps" } };
const row = (uid: string, namespace = "shop"): Row => ({ name: "orders", namespace, uid, cells: [] });
const snapshot = (...rows: Row[]): TableEvent => ({ type: "snapshot", rows, columns: [] });
const query = { context, gvr: deployment.gvr, namespace: "shop" };
const input = { context, fallback: ["shop"], limited: () => false, local: [] };

describe("object matching", () => {
  it.each(["shop/orders", "orders shop", "shop orders", "deploy orders", "ORDERS DEPLOY", "deploy shop/orders"])("%s matches the displayed path", (q) => {
    const exact = { label: "orders", ns: "shop", keys: ["shop", "deployment", "deploy"] };
    const hits = rank([
      { label: "Help", keys: [q] }, { ...exact, label: "orders-2" }, exact,
    ], q, { text: (x) => x.label, keywords: (x) => x.keys, scope: (x) => "ns" in x ? x.ns : undefined });
    expect(hits[0].item).toBe(exact);
    expect(hits[0].positions).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("only recognizes explicit read verbs, in either order, and filters unsupported kinds", () => {
    expect(objectQuery("Logs shop/orders")).toEqual(objectQuery("shop/orders logs"));
    expect(objectQuery("ORDERS Why")).toMatchObject({ target: "ORDERS", intent: "why" });
    expect(objectQuery("shop/orders logs")).toMatchObject({ target: "shop/orders", intent: "logs", namespace: "shop" });
    expect(objectQuery("delete orders").intent).toBeUndefined();
    expect(objectQuery("logs").intent).toBeUndefined();
    for (const q of ["", " ", " o "]) expect(objectQuery(q).enabled).toBe(false);
    for (const verb of ["logs", "why"] as const) {
      expect(supports(deployment, verb)).toBe(true);
      expect(supports(cm, verb)).toBe(false);
    }
  });

  it("holds an explicit choice across reverse arrivals and never selects a same-name replacement", () => {
    const option = (uid: string) => ({ key: "obj:" + uid, label: "orders" });
    const rows = [option("one"), option("two"), option("three")];
    expect(needsChoice(rows, "orders", false)).toBe(true);
    expect(needsChoice([rows[0], { label: "orders-99" }], "shop/orders", false)).toBe(false);
    expect(needsChoice([rows[0]], "orders", true)).toBe(true);
    expect(selectedIndex(rows, null, true)).toBe(-1);
    expect(selectedIndex(rows, rows[1].key, false)).toBe(1);
    expect(selectedIndex([option("late"), ...rows], rows[1].key, false)).toBe(2);
    expect(selectedIndex([option("new"), rows[0]], rows[1].key, false)).toBe(-1);
  });
});

describe("search snapshots", () => {
  it("immediately reuses matching local rows and skips covered lists", () => {
    const local = [{ query, snapshot: {
      key: tableKey(query), rows: [row("local")], columns: [], synced: true, stale: false, version: 1, state: "live" as const,
    } }];
    expect(planKind(deployment, { ...input, local }).query).toEqual({ context, gvr: query.gvr });
    const covered = planKind(deployment, { ...input, local, limited: () => true });
    expect(covered.rows).toEqual([row("local")]);
    expect(coverage([covered], undefined, ["shop"])).toContain("Searching shop only");
    const subscribe = vi.fn();
    collect([covered], input, subscribe, vi.fn(), vi.fn())();
    expect(subscribe).not.toHaveBeenCalled();
    expect(planKind(deployment, { ...input, local, context: "elsewhere" }).rows).toHaveLength(0);
    expect(planKind(deployment, { ...input, local, namespace: "ops" }).rows).toHaveLength(0);
  });

  it("retries refused access in only known namespaces and stops synchronous subscriptions exactly once", () => {
    const queries: TableQuery[] = [];
    const stop = vi.fn();
    const refused = vi.fn();
    let latest: KindResult[] = [];
    const close = collect([planKind(deployment, input)], input, (q, cb) => {
      queries.push(q);
      cb(q.namespace ? snapshot(row("access")) : { type: "state", state: "forbidden" });
      cb(snapshot(row("late")));
      return stop;
    }, refused, (r) => { latest = r; });
    close();
    expect(queries).toEqual([{ context, gvr: query.gvr }, query]);
    expect(refused).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledTimes(2);
    expect(latest[0].rows).toEqual([row("access")]);
    expect(coverage(latest, undefined, ["shop"])).toContain("Limited access");
  });

  it("cancels pending lookups and reports denied access separately from no matches", () => {
    const send: ((e: TableEvent) => void)[] = [];
    const stop = vi.fn();
    let latest: KindResult[] = [];
    const plan = [pod, deployment].map((r) => planKind(r, { ...input, namespace: "shop" }));
    const close = collect(plan, input, (_, cb) => { send.push(cb); return stop; }, vi.fn(), (r) => { latest = r; });
    send[1]({ type: "state", state: "forbidden" });
    expect(coverage(latest, "shop", [])).toContain("Loading…");
    expect(coverage([latest[1]], "shop", [])).toContain("No list access");
    close();
    send[0](snapshot(row("ignored")));
    expect(stop).toHaveBeenCalledTimes(2);
    expect(latest[0].rows).toEqual([]);
  });

  it("validates the exact UID, name, namespace and permission even between frames", async () => {
    const frames: (() => void)[] = [];
    let send!: (e: TableEvent) => void;
    const hub = createTables({ subscribe: (_, cb) => { send = cb; return () => {}; }, schedule: (f) => frames.push(f), graceMs: 0 });
    const lease = hub.acquire(query);
    send(snapshot(row("chosen")));
    send({ type: "state", state: "live" });
    frames.shift()!();
    expect(await checkTarget(hub, query, row("chosen"))).toBeNull();
    expect(await checkTarget(hub, query, row("chosen", "other"))).toContain("gone");
    send(snapshot(row("replacement")));
    expect(await checkTarget(hub, query, row("chosen"))).toContain("gone");
    send({ type: "state", state: "forbidden" });
    const denied = checkTarget(hub, query, row("replacement"));
    frames.shift()!();
    expect(await denied).toContain("Access denied");
    expect(hub.live(context)).toHaveLength(0);
    lease.release();
  });
});
