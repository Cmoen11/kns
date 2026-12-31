import { describe, expect, it } from "vitest";
import { connectionEffect, endpointRole } from "./endpoint";

describe("endpoint and connection effects", () => {
  it("does not infer writer access from a generic SQL endpoint", () => {
    expect(endpointRole("aurora")).toBe("Writer");
    expect(endpointRole("auroraReader")).toBe("Reader");
    expect(endpointRole("rds")).toBeNull();
    expect(endpointRole("rdsProxy")).toBeNull();
  });
  it("announces creating a pod only on a relay route", () => {
    expect(connectionEffect("relay", "shop")).toBe("Creates a relay pod in shop");
    expect(connectionEffect("direct", "shop")).toContain("no pod created");
    expect(connectionEffect("service", "shop")).toContain("no pod created");
    expect(connectionEffect("pod", "shop")).toContain("no pod created");
  });
});
