// Integration audit: every feature registered together. Catches an action id that two features
// both register (registerActions replaces silently), a view kind nobody renders, and drift between
// what is built and what docs/frontend.md says is hidden.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { registry } from "./actions/registry";
import { shellStore } from "./shell/slots";
import { viewDef } from "./views/registry";
import type { ViewKind } from "./types";

const calls = new Map<string, number>();

beforeAll(async () => {
  const original = registry.register.bind(registry);
  vi.spyOn(registry, "register").mockImplementation((map) => {
    for (const [id, h] of Object.entries(map)) if (h) calls.set(id, (calls.get(id) ?? 0) + 1);
    return original(map);
  });
  await import("./ui/actions");
  await import("./store/settings-actions");
  await import("./panes/actions");
  const { registerFeatures } = await import("./features");
  registerFeatures();
});

const KINDS: ViewKind[] = ["table", "containers", "doc", "logs", "shell", "attach", "portforwards", "home", "settings", "aliases", "messages"];

/** Actions that have no handler on purpose (docs/frontend.md §16). Anything else must be built. */
const NOT_BUILT = [
  "flux.notReady", "fav.layoutPrevious", "pane.fitToTable", "view.saveToFile", "workload.setImage", "rs.rollback",
  "res.usedBy", "res.warp", "node.drain", "pod.transfer", "pod.sanitize", "flux.trace", "editor.replace",
  // handled inside the key engine
  "pane.leader",
];

describe("features, integrated", () => {
  it("registers every action id exactly once on the registry", () => {
    const twice = [...calls].filter(([, n]) => n > 1).map(([id]) => id);
    expect(twice).toEqual([]);
  });

  it("has a view for every view kind", () => {
    expect(KINDS.filter((k) => !viewDef(k))).toEqual([]);
  });

  it("has unique overlay names", () => {
    const names = shellStore.getState().overlays.map((o) => o.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("builds everything except the documented gaps", () => {
    const unbuilt = registry.list().filter((d) => !d.built && !d.alias).map((d) => d.id).sort();
    expect(unbuilt).toEqual([...NOT_BUILT].sort());
  });
});
