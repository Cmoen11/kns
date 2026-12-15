import { describe, expect, it } from "vitest";
import { isSystemNamespace, visibleNamespaces } from "./system-namespaces";

describe("isSystemNamespace", () => {
  it("matches exact defaults and platform prefixes", () => {
    expect(isSystemNamespace("default")).toBe(true);
    expect(isSystemNamespace("local")).toBe(true);
    expect(isSystemNamespace("cert-manager")).toBe(true);
    expect(isSystemNamespace("ingress-nginx")).toBe(true);
    expect(isSystemNamespace("flux-system")).toBe(true);
    expect(isSystemNamespace("kube-system")).toBe(true);
    expect(isSystemNamespace("kube-public")).toBe(true);
    expect(isSystemNamespace("cattle-system")).toBe(true);
    expect(isSystemNamespace("cattle-fleet-system")).toBe(true);
    expect(isSystemNamespace("fleet-default")).toBe(true);
    expect(isSystemNamespace("cluster-fleet-local-cattle-system")).toBe(true);
    expect(isSystemNamespace("p-abc12")).toBe(true);
    expect(isSystemNamespace("rancher-operator-system")).toBe(true);
  });

  it("keeps application / user namespaces", () => {
    expect(isSystemNamespace("games")).toBe(false);
    expect(isSystemNamespace("kafka")).toBe(false);
    expect(isSystemNamespace("kns-spike")).toBe(false);
    expect(isSystemNamespace("personlig")).toBe(false);
    expect(isSystemNamespace("redm-mcp")).toBe(false);
    expect(isSystemNamespace("toreinarbot")).toBe(false);
    expect(isSystemNamespace("user-cmoen")).toBe(false);
    expect(isSystemNamespace("*")).toBe(false);
    expect(isSystemNamespace("")).toBe(false);
  });
});

describe("visibleNamespaces", () => {
  const names = [
    "cattle-system",
    "default",
    "games",
    "kafka",
    "kube-system",
    "kns-spike",
    "personlig",
  ];

  it("returns all when hide is off", () => {
    expect(visibleNamespaces(names, { hideSystem: false })).toEqual(names);
  });

  it("drops system names when hide is on", () => {
    expect(visibleNamespaces(names, { hideSystem: true })).toEqual(["games", "kafka", "kns-spike", "personlig"]);
  });

  it("keeps the current namespace even when it is system", () => {
    expect(visibleNamespaces(names, { hideSystem: true, keep: "kube-system" })).toEqual([
      "games",
      "kafka",
      "kube-system",
      "kns-spike",
      "personlig",
    ]);
  });

  it("does not hide while searching", () => {
    expect(visibleNamespaces(names, { hideSystem: true, searching: true })).toEqual(names);
  });
});
