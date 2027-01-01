import { expect, it } from "vitest";
import { mockBackend } from "../ipc/mock";
import { mockDemoSetup, mockMcpCallAsync } from "../ipc/mock/agents";

it("scopes simulated previews and gates both promotion contexts without exposing environment values", async () => {
  const client = "impact-test";
  const ref = { kind: "svc", namespace: "shop", name: "web" };
  const promotion = { ref: { ...ref, kind: "deploy", name: "shop-orders" }, targetContext: "staging" };
  const check = () => mockMcpCallAsync(client, "check_promotion", promotion);
  const preview = (args: Record<string, unknown>) => mockMcpCallAsync(client, "preview_impact", args);
  await mockBackend.publishUiState({ context: "default", connected: ["default"], marked: [] });
  await mockDemoSetup(client);
  await mockBackend.mcpPolicySet("default", "read", ["shop"]);
  expect(await preview({ ref: { ...ref, namespace: "payments" } })).toMatchObject({ ok: false, error: { code: "PolicyDenied" } });
  expect(await preview({ ref, sample: true })).toMatchObject({ ok: false, error: { code: "Invalid" } });
  expect(await preview({ ref, replicas: 0 })).toMatchObject({ ok: false, error: { code: "Invalid" } });
  expect(await preview({ ref })).toMatchObject({
    ok: true, data: { simulated: true, action: "delete", matches: { routes: [{ route: "ingresses/web", service: "web" }], possibleClients: expect.arrayContaining(["deployments/shop-orders"]) } },
  });
  expect(await preview({ ref: promotion.ref, replicas: 0 })).toMatchObject({ ok: true, data: { action: "scale", requestedReplicas: 0, desiredReplicas: 2 } });
  expect(await check()).toMatchObject({ ok: false, error: { code: "PolicyDenied" } });
  await mockBackend.mcpPolicySet("staging", "read", ["payments"]);
  expect(await check()).toMatchObject({ ok: false, error: { code: "NotConnected" } });
  await mockBackend.publishUiState({ context: "default", connected: ["default", "staging"], marked: [] });
  expect(await check()).toMatchObject({ ok: false, error: { code: "PolicyDenied" } });
  await mockBackend.mcpPolicySet("staging", "read", ["shop"]);
  const result = await check();
  expect(result).toMatchObject({
    ok: true, data: { simulated: true, comparison: { imagesDiffer: true, configurationReferencesDiffer: true, candidateOnlyEnv: { names: ["main/ENABLE_RETRY"] } } },
  });
  expect(JSON.stringify(result)).not.toMatch(/http:\/\/web|legacy-password|kafka-credentials/);
});
