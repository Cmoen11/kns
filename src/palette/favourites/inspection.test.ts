import { describe, expect, it } from "vitest";
import { currentView, workspaceErrors } from "../../store/workspace";
import type { ObjectRef, SavedLayout, ViewState } from "../../types";
import { bindInspection, canSaveInspection, eligible, inspection } from "./inspection";
import { fromSavedLayout, sanitizeLayouts, toSavedLayout } from "./model";

const a: ObjectRef = { gvr: { group: "apps", resource: "deployments", version: "v1" }, namespace: "shop", name: "orders", uid: "u-old" };
const b: ObjectRef = { ...a, name: "checkout", uid: "u-new", namespace: "other" };

describe("workload inspection", () => {
  it("round trips a resized template without leaking its original target, context, filter or pane IDs", () => {
    let id = 0;
    const generate = () => String(++id);
    const ws = fromSavedLayout(bindInspection(inspection, a, "staging"), "default", generate);
    const source = currentView(ws.panes[ws.focused]);
    if (source.kind !== "table" || ws.root.kind !== "split") throw new Error();
    source.filters = [{ mode: "fuzzy", text: "orders" }];
    source.cursorUid = "u-old";
    ws.root.sizes = [0.35, 0.65];
    expect(canSaveInspection(ws)).toBe(true);
    const saved = bindInspection(toSavedLayout(ws, "s", "triage", 3));
    const serialized = JSON.stringify(saved);
    expect(serialized).not.toMatch(/orders|shop|staging|u-old/);
    const [template] = sanitizeLayouts([JSON.parse(serialized)]);
    expect(template.workload).toBe(true);
    const next = fromSavedLayout(bindInspection(template, b), "prod", generate);
    expect(workspaceErrors(next)).toEqual([]);
    expect(next.root).toMatchObject({ sizes: [0.35, 0.65] });
    expect(currentView(next.panes[next.focused])).toMatchObject({ kind: "table", namespace: "other", scope: { by: "owner", ref: b }, filters: [] });
    expect(Object.values(next.panes).find((p) => currentView(p).kind === "why")?.link).toEqual({ source: next.focused, follow: true });
    expect(Object.values(next.panes).map(currentView)).toContainEqual({ kind: "timeline", ref: b, sinceMinutes: 1440 });
  });
  it("rejects sessions, edit panes and mixed scopes instead of executing or rebinding them", () => {
    for (const v of [
      { kind: "shell", target: { by: "object", ref: a } }, { kind: "env", ref: a }, { kind: "doc", ref: a, mode: "edit", format: "yaml" },
      { kind: "logs", target: { by: "object", ref: a } },
    ] as ViewState[]) {
      const unsafe: SavedLayout = { ...inspection, views: { ...inspection.views, why: v } };
      expect(eligible(unsafe)).toBe(false);
      expect(sanitizeLayouts([unsafe])).toEqual([]);
    }
    let i = 0;
    const ws = fromSavedLayout(inspection, "c", () => String(++i));
    ws.panes[ws.focused].context = "foreign";
    expect(canSaveInspection(ws)).toBe(false);
  });
});
