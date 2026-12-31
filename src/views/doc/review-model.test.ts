import { describe, expect, it } from "vitest";
import { MOCK_CATALOG } from "../../ipc/mock/catalog";
import { changeIndex, gitRepository, ownerWarning } from "./review-model";
import { manifestTarget } from "./yaml-helpers";

const argo = { argo: "Application argocd/shop-orders", flux: null };
const flux = { flux: { resource: "kustomizations" as const, namespace: "shop", name: "orders" } };

describe("review", () => {
  it("leads with the consequence, even for a long controller name", () => {
    expect(ownerWarning({ ...argo, argo: "x".repeat(1000) })).toMatch(/^Argo CD may revert this change at the next sync/);
    expect(ownerWarning(flux)).toMatch(/^Flux may revert/);
    expect(ownerWarning({ flux: null })).toBeNull();
  });
  it("only links the namespace's matching GitOps component", () => {
    expect(gitRepository(MOCK_CATALOG, "shop", argo)).toBe("example/shop-ops");
    expect(gitRepository(MOCK_CATALOG, "shop", flux)).toBeUndefined();
    expect(gitRepository(MOCK_CATALOG, undefined, argo)).toBeUndefined();
    expect(gitRepository(null, "shop", argo)).toBeUndefined();
  });
  it("uses the actual manifest identity, without leaking payload data", () => {
    const prior = { context: "default", namespace: "shop", kind: "Deployment", name: "orders" };
    expect(manifestTarget("kind: Secret\nmetadata: { name: new, namespace: payments }\nstringData: { key: secret }", prior))
      .toEqual({ context: "default", namespace: "payments", kind: "Secret", name: "new" });
    expect(manifestTarget("kind: Service\nmetadata: { name: svc }", prior).namespace).toBe("(context default)");
  });
  it("steps and wraps by hunk, including the first and last hunk", () => {
    expect(changeIndex(-1, 0, 1)).toBe(-1);
    expect(changeIndex(-1, 1, 1)).toBe(0);
    expect(changeIndex(-1, 3, -1)).toBe(2);
    expect(changeIndex(1, 3, 1)).toBe(2);
    expect(changeIndex(2, 3, 1)).toBe(0);
    expect(changeIndex(0, 3, -1)).toBe(2);
  });
});
