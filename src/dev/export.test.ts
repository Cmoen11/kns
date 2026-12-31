import { describe, expect, it } from "vitest";
import { devMock, mockSaveDevSet } from "../ipc/mock/dev";
import { draftFromReport, exportPreview, initialIncluded, specOf } from "./model";

const context = "default";
const workload = { gvr: { group: "apps", version: "v1", resource: "deployments" }, namespace: "shop", name: "orders" };
const resolve = () => devMock.envResolve({ ...workload, context });

describe("manual export", () => {
  it.each(["file", "clipboard"] as const)("matches the %s preview without secrets and with one named secret", async (destination) => {
    const report = await resolve();
    const included = initialIncluded(report);
    expect(exportPreview(report, included).summary).toBe("5 keys · 9 secrets excluded");
    for (const key of [null, "DATABASE_URL"]) {
      if (key) included.add(key);
      const preview = exportPreview(report, included);
      const spec = specOf(report, workload, included, "dotenv");
      expect(spec.includeSecrets).toEqual(key ? [key] : []);
      const result = await devMock.envExport({ context, spec, rewrites: [], destination });
      expect(result.keys).toBe(preview.count);
      expect(result.secretKeys).toBe(preview.secrets.length);
      expect(preview.used).toHaveLength(key ? 3 : 2);
      expect(destination === "file" ? result.path : result.clearSeconds).toBeTruthy();
    }
  });

  it("preserves a human's explicit choices and does not grant them to an agent draft", async () => {
    const report = await resolve();
    const selected = initialIncluded(report).add("API_PASSWORD");
    const spec = specOf(report, workload, selected, "posix");
    const draft = draftFromReport("manual-choices", context, report, spec, false);
    const human = mockSaveDevSet(draft, { by: "user" }).set;
    expect(initialIncluded(report, human.env)).toEqual(selected);
    expect(human.env?.format).toBe("posix");
    const agent = mockSaveDevSet({ ...draft, name: "agent-choices" }, { by: "agent", client: "demo", at: "now" }).set;
    expect(agent.env?.includeSecrets).toBeUndefined();
    expect(initialIncluded(report, agent.env)).toEqual(initialIncluded(report));
  });
});
