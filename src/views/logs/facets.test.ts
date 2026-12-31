import { describe, expect, it } from "vitest";
import { cursorValues, fieldCounts, rankedValues, valueCounts } from "./facets";
import { GAP, LogSession, type LineIn } from "./session";
import { exactFilter, filterLabel, parseFieldFilter } from "./structured";

function session(cap = 100) {
  const s = new LogSession({ cap, schedule: () => {} });
  const a = s.addSource("shop", "api", "main");
  const b = s.addSource("other", "api", "sidecar");
  const feed = (src: number, ...lines: LineIn[]) => { s.enqueue(src, lines); s.flush(); };
  const rows = () => Array.from({ length: s.rowCount }, (_, i) => s.entryAtRow(i)!.text);
  return { s, a, b, feed, rows };
}

const ok: LineIn = { ms: 1, text: "request OK", level: "info", fields: [["status", "200"]] };
const fail: LineIn = { ms: 2, text: "request failed", level: "error", fields: [["status", "500"], ["traceId", "ab cd"]] };
const slow: LineIn = { ms: 3, text: "[warn] slow", fields: [["status", "503"]] };
const plain: LineIn = { ms: 4, text: "healthz" };
const chip = (text: string) => parseFieldFilter(text)!;

describe("log filters", () => {
  it("combines alternative values, intersects different facets and still respects a threshold", () => {
    const { s, feed, a, b, rows } = session();
    feed(a, ok, fail, slow, plain);
    feed(b, slow);
    s.setFieldFilters([chip(".status=500"), chip(".status=503"), exactFilter("pod", "shop/api")]);
    expect(rows()).toEqual([fail.text, slow.text]);
    s.addFieldFilter(chip("level>=error"));
    expect(rows()).toEqual([fail.text]);
    expect(s.copyText({ timestamps: false })).toMatchObject({ lines: 1 });
    s.removeFieldFilter();
    s.addFieldFilter(chip("level=warn"));
    expect(rows()).toEqual([slow.text]);
    s.addFieldFilter(chip("level=error"));
    expect(rows()).toEqual([fail.text, slow.text]);
    expect(s.follow).toBe(true);
  });

  it("separates source attributes from fields and distinguishes equal pod names across namespaces", () => {
    const { s, feed, a, b, rows } = session();
    feed(a, { ...ok, fields: [["pod", "external"]] });
    feed(b, fail);
    expect([...valueCounts(s, "pod")]).toEqual([["shop/api", 1], ["other/api", 1]]);
    expect([...valueCounts(s, ".pod")]).toEqual([["external", 1]]);
    s.addFieldFilter(exactFilter("namespace", "shop"));
    expect(rows()).toEqual([ok.text]);
    s.setFieldFilters([exactFilter("container", "sidecar", true)]);
    expect(rows()).toEqual([ok.text]);
    expect(valueCounts(s, "container").get("sidecar")).toBe(1);
    feed(b, ok);
    expect(s.visibleLines).toBe(1);
  });

  it("excludes exact values, keeps absent fields, and replaces an opposite choice", () => {
    const { s, feed, a, rows } = session();
    feed(a, ok, fail, slow, plain);
    s.addFieldFilter(chip('.traceId!="ab cd"'));
    expect(rows()).toEqual([ok.text, slow.text, plain.text]);
    s.addFieldFilter(chip("level!=warning"));
    expect(rows()).toEqual([ok.text, plain.text]);
    s.addFieldFilter(chip(".traceId=ab cd"));
    expect(s.fieldFilters.map(filterLabel)).toEqual(["level!=warn", ".traceId=ab cd"]);
    expect(rows()).toEqual([fail.text]);
    s.addFieldFilter(chip(".traceId=ab cd"), true);
    s.addFieldFilter(chip("level=none"));
    expect(rows()).toEqual([plain.text]);
    expect(chip("level>=none")).toBeNull();
  });

  it("keeps exact original values, empty strings, and repeated keys without double counting", () => {
    const { s, feed, a, rows } = session();
    const raw = "a\u200bb";
    feed(a, { ...fail, fields: [["id", raw], ["id", raw], ["id", ""], ["x=y", "z"], ["x", "y=z"]] }, plain);
    expect(fieldCounts(s).get(".id")).toBe(1);
    expect([...valueCounts(s, ".id")]).toEqual([[raw, 1], ["", 1]]);
    s.addFieldFilter(exactFilter(".id", raw));
    expect(rows()).toEqual([fail.text]);
    s.addFieldFilter(exactFilter(".x=y", "z"));
    s.addFieldFilter(exactFilter(".x", "y=z"));
    expect(s.fieldFilters).toHaveLength(3);
  });

  it("puts a selected request above more common values, with no stale cursor after a clear", () => {
    const { s, feed, a } = session(500);
    feed(a, ...Array.from({ length: 200 }, (_, i): LineIn => ({
      ...fail, msg: "failed", fields: [["traceId", String(i)]],
    })), fail, fail);
    s.setCursor(150);
    const line = cursorValues(s);
    expect(line.get("pod")).toBe("shop/api");
    expect(line.get(".msg")).toBe("failed");
    expect(rankedValues(s, ".traceId", line.get(".traceId")).slice(0, 2)).toEqual([["150", 1], ["ab cd", 2]]);
    expect(fieldCounts(s).get(".msg")).toBe(200);
    s.addFieldFilter(chip(".msg=failed"));
    expect(s.visibleLines).toBe(200);
    s.clear();
    expect(cursorValues(s).size).toBe(0);
  });
});

describe("live counts", () => {
  it("counts other options in the current scope, preserving even a zero-result selection", () => {
    const { s, feed, a } = session();
    feed(a, ok, slow, fail, plain);
    s.setFieldFilters([chip("level=error"), chip(".status=200")]);
    expect(s.visibleLines).toBe(0);
    expect(fieldCounts(s).get(".status")).toBe(0);
    expect([...valueCounts(s, ".status")]).toEqual([["200", 0], ["500", 1]]);
    expect([...valueCounts(s, "level")]).toEqual([["error", 0], ["info", 1]]);
    s.addFieldFilter(chip(".status=500"));
    expect(s.visibleLines).toBe(1);
    expect(s.levelCounts.get("info")).toBe(1);
  });

  it("respects filtering searches, leaves highlights alone and steps through visible hits only", () => {
    const { s, a, feed } = session();
    feed(a, ok, fail, slow, plain);
    s.setApplied({ mode: "re", text: "request" }, false);
    s.addFieldFilter(chip("level=error"));
    expect(s.hits.length).toBe(1);
    expect(s.levelCounts.size).toBe(4);
    s.step(1);
    expect(s.cursor).toBe(1);
    s.setApplied({ mode: "not", text: "slow|healthz" }, false);
    expect([...s.levelCounts]).toEqual([["info", 1], ["error", 1]]);
    s.setFieldFilters([]);
    expect(s.visibleLines).toBe(2);
    expect(valueCounts(s, ".status").has("503")).toBe(false);
    s.setApplied({ mode: "re", text: "OK" }, true);
    expect([...valueCounts(s, ".status")]).toEqual([["200", 1]]);
    expect(s.visibleLines).toBe(1);
    expect(s.bufferedLines).toBe(4);
  });

  it("evicts hidden and visible entries, keeps notices, and clears counts without losing chips", () => {
    const { s, feed, a } = session(4);
    feed(a, ok, fail, slow);
    s.note(GAP, "gap");
    s.flush();
    s.addFieldFilter(chip("level=error"));
    expect(s.visibleLines).toBe(1);
    expect(s.bufferedLines).toBe(3);
    expect(s.rowCount).toBe(2);
    s.pauseAtScroll();
    feed(a, plain, plain);
    expect(s.visibleLines).toBe(0);
    expect([...s.levelCounts]).toEqual([["warn", 1], ["none", 2]]);
    expect(s.unread).toBe(0);
    s.addFieldFilter(chip(".status=500"));
    feed(a, fail, ok, fail, plain);
    expect(s.visibleLines).toBe(2);
    expect(s.unread).toBe(2);
    expect(s.bufferedLines).toBe(4);
    expect([...s.levelCounts]).toEqual([["error", 2]]);
    s.clear();
    expect(s.levelCounts.size).toBe(0);
    expect(s.bufferedLines).toBe(0);
    feed(a, ok, fail);
    expect(s.visibleLines).toBe(1);
    expect(s.heights.total).toBe(1);
  });
});
