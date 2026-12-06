import { describe, expect, it } from "vitest";
import { sqlNamespace, statementAt } from "./SqlEditor";

describe("sql completion", () => {
  it("nests schemas, tables and columns with their types", () => {
    const ns = sqlNamespace([
      { name: "public", tables: [{ name: "orders", kind: "table", columns: [{ name: "id", type: "bigint" }, { name: "total", type: "numeric(10,2)" }] }, { name: "open_orders", kind: "view" }] },
    ]) as Record<string, { self: { label: string; detail?: string }; children: Record<string, { self: { label: string; detail?: string }; children: { label: string; detail?: string }[] }> }>;
    expect(ns.public.self.detail).toBe("schema");
    expect(ns.public.children.orders.children.map((c) => `${c.label}:${c.detail}`)).toEqual(["id:bigint", "total:numeric(10,2)"]);
    expect(ns.public.children.open_orders.self.detail).toBe("view");
    expect(ns.public.children.open_orders.children).toEqual([]);
  });

  it("finds the statement under the cursor", () => {
    expect(statementAt("select 1; select 2", 12)).toBe("select 2");
  });
});
