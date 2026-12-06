// Settings: Hide namespace prefix. The name column shows `api` for `shop-api` in `shop`.
import { describe, expect, it } from "vitest";
import type { Row } from "../ipc/types";
import { columnText, stripNamespace, type CellContext } from "./cells";
import type { ColSpec } from "./columns";

describe("stripNamespace", () => {
  it("drops a namespace prefix followed by a dash", () => {
    expect(stripNamespace("shop-orders-api-747", "shop")).toBe("orders-api-747");
  });

  it("keeps names without the prefix, the bare prefix, and rows without a namespace", () => {
    expect(stripNamespace("web-api", "shop")).toBe("web-api");
    expect(stripNamespace("shopx-api", "shop")).toBe("shopx-api");
    expect(stripNamespace("shop-", "shop")).toBe("shop-");
    expect(stripNamespace("shop", "shop")).toBe("shop");
    expect(stripNamespace("shop-api", undefined)).toBe("shop-api");
  });
});

describe("columnText with the prefix hidden", () => {
  const row = { uid: "1", name: "shop-api-7f9", namespace: "shop", cells: ["shop-api-7f9", "Running"] } as unknown as Row;
  const name = { role: "name", source: { by: "cell", index: 0 } } as unknown as ColSpec;
  const status = { role: "other", source: { by: "cell", index: 1 } } as unknown as ColSpec;
  const ctx = (stripNs: boolean): CellContext => ({ nowMs: 0, metrics: null, statusOf: () => null, stripNs });

  it("changes only the name column, and only while the setting is on", () => {
    expect(columnText(row, name, ctx(true))).toBe("api-7f9");
    expect(columnText(row, name, ctx(false))).toBe("shop-api-7f9");
    expect(columnText({ ...row, cells: ["x", "shop-x"] } as unknown as Row, status, ctx(true))).toBe("shop-x");
  });
});
