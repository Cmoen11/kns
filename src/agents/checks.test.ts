import { expect, it } from "vitest";
import { agentsMock, mockMcpCallAsync } from "../ipc/mock/agents";
import { mockForwards } from "../ipc/mock/shared";
import { approvalTier, askText, resultText } from "./proposal-model";

it("requires human review for a scoped GET pair and a log breakpoint in mock MCP", async () => {
  const m = agentsMock;
  const call = (tool: string, args: Record<string, unknown>) => mockMcpCallAsync("checks", tool, args);
  await m.publishUiState({ context: "test", connected: ["test"], marked: [] });
  await m.mcpSetEnabled(true);
  await m.mcpClientAdd("checks");
  await m.mcpClientAdd("other");
  await m.mcpPolicySet("test", "propose", ["shop"]);
  const target = { kind: "service", namespace: "shop", name: "orders" } as const;
  mockForwards.set("f-test", {
    id: "f-test", context: "test", target, remotePort: 80, localPort: 31001, address: "127.0.0.1",
    pod: "orders-1", namespace: "shop", status: "active", connections: 0, startedAt: Date.now(), owner: { by: "user" },
  });
  expect(await call("list_forwards", {})).toMatchObject({ ok: true, data: { forwards: [{ id: "f-test" }] } });
  const duel = { forwardId: "f-test", localPort: 8080, path: "/health" };
  for (const invalid of [{ path: "//example.com" }, { path: "/health?token=x" }, { localPort: 31001 }, { headers: {} }]) {
    expect(await call("propose_duel", { ...duel, ...invalid })).toMatchObject({ ok: false, error: { code: "Invalid" } });
  }
  expect(await call("propose_duel", duel)).toMatchObject({ ok: true, data: { proposal: { state: "pending" } } });
  const p = (await m.proposalsList()).find((x) => x.payload.kind === "duel")!;
  expect(askText(p.payload)).toBe("compare svc/orders with 127.0.0.1:8080");
  expect(approvalTier(p, { protected: false, includeSecrets: [] })).toBe(2);
  await expect(m.proposalApprove(p.id, { typed: "test" })).rejects.toMatchObject({ reason: "Conflict" });
  await m.proposalClaim(p.id);
  await expect(m.proposalApprove(p.id, {})).rejects.toMatchObject({ reason: "NeedsApproval" });
  const done = await m.proposalApprove(p.id, { typed: "test" });
  expect(resultText(done)).toContain("responses differ");
  expect(await call("wait_proposal", { id: p.id })).toMatchObject({
    data: { proposal: { result: { data: { duel: { changedPaths: ["$.total"] } } } }, untrusted: expect.arrayContaining(["proposal.result.data.duel"]) },
  });
  expect(await mockMcpCallAsync("other", "get_proposal", { id: p.id })).toMatchObject({ ok: false, error: { code: "NotFound" } });
  mockForwards.delete("f-test");

  const watch = { ref: { ...target, kind: "deploy" }, field: "status", value: "500" };
  for (const invalid of [{ field: "password" }, { timeoutSeconds: 0 }, { timeoutSeconds: 121 }, { exec: "test" }]) {
    expect(await call("propose_breakpoint", { ...watch, ...invalid })).toMatchObject({ ok: false, error: { code: "Invalid" } });
  }
  expect(await call("propose_breakpoint", { ...watch, ref: { ...watch.ref, namespace: "private" } })).toMatchObject({ ok: false, error: { code: "PolicyDenied" } });
  expect(await call("propose_breakpoint", watch)).toMatchObject({ ok: true, data: { proposal: { state: "pending" } } });
  const b = (await m.proposalsList()).find((x) => x.payload.kind === "breakpoint")!;
  expect(askText(b.payload)).toBe("watch logs of deployments/shop/orders for 60s");
  await m.proposalClaim(b.id);
  const final = await m.proposalApprove(b.id, {});
  expect(resultText(final)).toContain("breakpoint hit");
  expect(await call("get_proposal", { id: b.id })).toMatchObject({ data: { proposal: { result: { data: { breakpoint: { matched: true } } } } } });
  await m.mcpPolicySet("test", "propose", ["other"]);
  expect(await call("get_proposal", { id: b.id })).toMatchObject({ ok: false, error: { code: "NotFound" } });
  await m.mcpPolicySet("test", "propose", ["shop"]);
  await m.mcpClientAdd("checks");
  expect(await call("get_proposal", { id: p.id })).toMatchObject({ ok: false, error: { code: "NotFound" } });
});
