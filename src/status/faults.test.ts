import { beforeEach, describe, expect, it, vi } from "vitest";
import { openFaults } from "./faults";

const { open, health } = vi.hoisted(() => ({ open: vi.fn(() => "fault-pane"), health: vi.fn() }));
vi.mock("../store/layout", () => ({ focusedPane: () => "staging-pane", openInContext: open }));
vi.mock("./health", () => ({ getHealth: health }));

describe("health badge navigation", () => {
  beforeEach(() => {
    open.mockClear();
    health.mockReturnValue({ snapshot: { context: "default" } });
  });
  it("opens the clicked severity in the snapshot context even if another pane is focused", () => {
    expect(openFaults("*", null, "default", "error")).toBe("fault-pane");
    expect(open).toHaveBeenCalledWith({ kind: "faults", namespace: "*", level: "error" }, "default", { follow: false, newPane: null });
    openFaults("shop", "down", "default", "warn");
    expect(open).toHaveBeenLastCalledWith({ kind: "faults", namespace: "shop", level: "warn" }, "default", { follow: false, newPane: "down" });
  });
  it("uses all severities when opening a namespace badge or home row", () => {
    openFaults("shop", "right", "default");
    expect(open).toHaveBeenCalledWith({ kind: "faults", namespace: "shop", level: "all" }, "default", { follow: false, newPane: "right" });
  });
  it("ignores a late click after the context changed or the subscription closed", () => {
    expect(openFaults("*", null, "staging")).toBeNull();
    health.mockReturnValue({ snapshot: null });
    expect(openFaults("*", null, "default")).toBeNull();
    expect(openFaults("*", null, undefined)).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });
});
