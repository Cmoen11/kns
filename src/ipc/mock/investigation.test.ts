import { expect, it } from "vitest";
import { mockBackend } from "../mock";
import { mockDemoSetup, mockMcpCallAsync } from "./agents";

it("offers scoped simulated investigations and a masked, portable incident", async () => {
  const client = "demo-investigation";
  const context = "demo-shop";
  const call = (tool: string, args: Record<string, unknown>) => mockMcpCallAsync(client, tool, args);
  await mockBackend.publishUiState({ context, connected: [context], marked: [] });
  await mockDemoSetup(client);
  await mockBackend.mcpPolicySet(context, "read", ["shop"]);
  const tools = (await mockBackend.mcpStatus()).tools.map((t) => t.name);
  const pod = (name: string) => ({ kind: "pod", namespace: "shop", name });
  const refs = [pod("checkout")];
  for (const tool of ["contrast_logs", "trace_request", "capture_incident"]) {
    expect(tools).toContain(tool);
    const denied = await call(tool, { refs: [...refs, { ...pod("worker"), namespace: "other" }] });
    expect(denied).toMatchObject({ ok: false, error: { code: "PolicyDenied" } });
  }
  const contrast = await call("contrast_logs", { refs, path: "/api/checkout", method: "POST" });
  expect(contrast).toMatchObject({ ok: true, data: { simulated: true, differences: expect.arrayContaining([expect.objectContaining({ field: ".version" })]) } });
  const trace = await call("trace_request", { refs: [pod("web"), pod("worker")], id: "demo-failed", compare: "demo-ok" });
  expect(trace).toMatchObject({ ok: true, data: { simulated: true, firstDifference: 2, eventCount: 2, comparisonEventCount: 2 } });
  const incident = await call("capture_incident", { refs, tail: 6 });
  expect(incident).toMatchObject({ ok: true, data: { simulated: true, incident: { version: 1, context } } });
  expect(JSON.stringify(incident)).not.toContain("Kustomization apps");
  expect(JSON.stringify(incident)).toContain("•••");
  expect(JSON.stringify(incident)).not.toContain("s3cr3t-value");
});
