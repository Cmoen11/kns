import { describe, expect, it } from "vitest";
import { condition, fitPanels, rowsInWindow, times } from "./model";
import { add, update, items, forget } from "./store";
import { maskIncident } from "../ipc/mock/incident";
import { capture } from "../ipc/contract/__fixtures__/incident";
import { LINE, MARK, type Entry } from "../views/logs/session";
import type { IncidentRow } from "../ipc/types";

const e: Entry = { seq: 1, kind: LINE, text: "payment timeout", spans: null, ms: 1, src: 0, plevel: "error", fields: [["path", "/pay"], ["status", "500"]] };
const row = (at: number): IncidentRow => ({ at, body: String(at), source: "shop" });

describe("log breakpoints", () => {
  it("matches all terms on one line, never a marker", () => {
    const matches = condition("level>=warn status=500 path=/pay text=timeout");
    expect(matches(e)).toBe(true);
    expect(matches({ ...e, plevel: "debug" })).toBe(false);
    expect(matches({ ...e, fields: [["status", "500"]] })).toBe(false);
    expect(matches({ ...e, kind: MARK })).toBe(false);
    expect(condition("text=500")(e)).toBe(false);
  });
  it("rejects malformed, empty or unbounded input", () => {
    for (const value of ["", "key=", "status>=500", "level>=none", "500", "a=1 ".repeat(10)]) expect(() => condition(value)).toThrow();
  });
  it("keeps the trigger and 600 rows on each side without older rows", () => {
    const hit = row(7000);
    const rows = Array.from({ length: 2001 }, (_, i) => row(6000+i));
    const kept = rowsInWindow([row(0), ...rows, row(10000)], hit, 1);
    expect(kept).toHaveLength(1201);
    expect(kept[600]).toBe(hit);
    expect(kept[0].at).toBe(6400);
    expect(kept[1200].at).toBe(7599);
  });
});

describe("incident file", () => {
  it("can open a native fixture, preserve timestamps and scrub across panes", () => {
    const data = maskIncident(capture);
    expect(data.at).toBe(1000);
    data.panels.push({ title: "Logs", filter: "", rows: [row(0), row(3), row(3), row(1450)] });
    expect(times(data)).toEqual([3, 991, 1000, 1450]);
  });
  it("rejects active fields, oversize records and unknown versions", () => {
    expect(() => maskIncident({ ...capture, version: 2 } as never)).toThrow();
    expect(() => maskIncident({ ...capture, action: "res.delete" } as never)).toThrow();
    expect(() => maskIncident({ ...capture, panels: [{ title: "x", filter: "", rows: Array(6001).fill(row(1)) }] })).toThrow();
    expect(() => maskIncident({ ...capture, at: -1 })).toThrow();
  });
  it("masks structured and ordinary text before a demo download", () => {
    const data = maskIncident({ ...capture, panels: [{ title: "logs", filter: "password=hunter", rows: [{ ...row(3), body: '{"token":"test-value"}' }] }] });
    expect(JSON.stringify(data)).not.toMatch(/hunter|test-value/);
    expect(data.redactions).toBeGreaterThan(capture.redactions);
  });
  it("reports omitted rows and strips control codes", () => {
    const panels = fitPanels([{ title: "\x1b[31mCheckout", filter: "x", rows: Array.from({ length: 6001 }, (_, i) => row(i)) }]);
    expect(panels[0].title).toBe("Checkout");
    expect(panels[0].rows[5800]?.body).toBe("201 rows omitted");
  });
});

it("keeps the last eight completions, preserving active watches and dismissals", () => {
  const older = add("watch", "test", "Armed");
  const cancelled = add("cancelled", "test", "Armed");
  forget(cancelled);
  update(cancelled, { data: capture });
  for (let n = 0; n < 9; n++) add("import", "test", "Imported", capture);
  expect(items()).toHaveLength(9);
  expect(items().some((item) => item.id === cancelled)).toBe(false);
  update(older, { data: capture, status: "Matched" });
  expect(items()).toHaveLength(8);
  expect(items()[0].id).toBe(older);
  for (const item of items()) forget(item.id);
});
