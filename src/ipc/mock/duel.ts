import type { DuelBackend, DuelSample } from "../contract/duel";
import type { Json } from "../types";
import { delay, fail, mockForwards, mockState } from "./shared";
import { ignoreIssue, pathIssue, readSuites, suiteKey, updateSuite } from "../../duel/model";

function sample(path: string, local: boolean): DuelSample {
  const status = path === "/missing" ? 404 : 200;
  const content = status === 404 ? { error: "Order not found" }
    : path.startsWith("/api/orders/") ? {
        id: path.slice("/api/orders/".length),
        total: local ? 1199 : 1299,
        currency: "NOK",
        timestamp: local ? "2026-06-22T09:20:01Z" : "2026-06-22T09:20:00Z",
      }
    : { status: "ok", path };
  const body = JSON.stringify(content);
  return { status, elapsedMs: local ? 42 : 184, bytes: body.length, body, redactions: 0 };
}

export const duelMock: DuelBackend = {
  duelGet: ({ context, forwardId, localPort, path }) => {
    const error = pathIssue(path);
    if (error) return fail("Invalid", error);
    const f = mockForwards.get(forwardId);
    if (forwardId !== "duel-demo" && (!f || f.context !== context || f.status !== "active")) {
      return fail("Forward", "Select a running port-forward in this context.");
    }
    if ([...mockForwards.values()].some((other) => other.localPort === localPort && other.address === "127.0.0.1")) {
      return fail("Invalid", "Local port belongs to a kns forward. Choose the port of your app.");
    }
    return delay({ cluster: sample(path, false), local: sample(path, true) }, 180);
  },
  duelSave: ({ context, forwardId, path }, ignore, remove) => {
    const error = pathIssue(path) ?? ignoreIssue(ignore);
    if (error) return fail("Invalid", error);
    const f = forwardId === "duel-demo"
      ? { context, target: { kind: "service" as const, name: "orders", namespace: "shop" }, remotePort: 80 }
      : mockForwards.get(forwardId);
    if (!f || f.context !== context) return fail("Invalid", "Select a forward in this context first.");
    let stored: unknown = mockState.get("duel");
    try {
      const raw = localStorage.getItem("kns:duel");
      if (raw) stored = JSON.parse(raw);
    } catch { /* no localStorage */ }
    const current = readSuites((stored as { data?: unknown } | undefined)?.data);
    const data = updateSuite(current, suiteKey(f), { path, ignore }, remove);
    if (data === current) return fail("Invalid", "This target already has 20 saved cases.");
    const next = { schema: 1, data };
    mockState.set("duel", next as unknown as Json);
    try { localStorage.setItem("kns:duel", JSON.stringify(next)); } catch { /* in-memory copy */ }
    return delay(undefined, 0);
  },
};
