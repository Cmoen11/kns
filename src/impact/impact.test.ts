import { describe, expect, it, vi } from "vitest";
import { mockBackend } from "../ipc/mock";
import { MOCK_CATALOG } from "../ipc/mock/catalog";
import type { Json, ObjRef, RouteMap } from "../ipc/types";
import type { ReviewState } from "../views/doc/session";
import { configuration, core, deployments, names, type Reader } from "./model";
import { checkConfiguration, promote, resolveDestination, rollout } from "./promote";
import { parseScenario } from "./scenario";
import { draft, routeImpact, usesService, whatIf } from "./whatif";

const svc: ObjRef = { gvr: core("services"), name: "web", namespace: "shop", context: "default" };
const deploy = { ...svc, gvr: deployments };
const signal = () => new AbortController().signal;
const scenario = { kind: "impact", mode: "whatif", change: "delete", ref: svc } as const;
const release = { kind: "impact", mode: "promote", app: "orders", namespace: "shop", source: "test", target: "prod" } as const;

describe("what if", () => {
  it("parses only well-defined read-only simulations", () => {
    expect(parseScenario(svc, [], false)).toEqual({ change: "delete" });
    expect(parseScenario(svc, [], true)).toEqual({ change: "edit" });
    expect(parseScenario(svc, ["scale", "1"], false)).toMatch(/Deployment/);
    expect(parseScenario(deploy, ["scale", "0"], false)).toEqual({ change: "scale", replicas: 0 });
    expect(parseScenario(deploy, ["scale", "-1"], false)).toMatch(/non-negative/);
    expect(parseScenario(deploy, ["apply"], false)).toMatch(/Use/);
  });

  it("does not reuse a draft from a different object or context", () => {
    const text = JSON.stringify({ metadata: { name: svc.name, namespace: svc.namespace }, apiVersion: "v1", kind: "Service" });
    const review = { target: { ...svc, kind: "Service" }, before: text, after: text, dryRun: "ok", message: null, warnings: [], conflict: null, flux: null, split: null, revealed: false, applying: false } satisfies ReviewState;
    expect(draft(svc, review)).toBeDefined();
    expect(draft({ ...svc, context: "elsewhere" }, review)).toBeUndefined();
    expect(draft(svc, { ...review, after: text.replace("shop", "elsewhere") })).toBeUndefined();
    expect(draft(svc, { ...review, after: "not: [yaml" })).toBeUndefined();
  });

  it("distinguishes cross-namespace routes, existing issues and removed named ports", () => {
    const backend = { namespace: "shop", service: "web", ready: 2, total: 2, port: "http" };
    const map: RouteMap = { at: "", entries: [{
      source: { kind: "HTTPRoute", name: "web", namespace: "shared" }, host: "shop.test", path: "/", matchType: "Exact", tls: true,
      backends: [backend, { ...backend, port: "443" }, { ...backend, namespace: "other" }, { ...backend, problem: "port missing" }],
    }], notes: ["partial"] };
    const changed = routeImpact(map, svc, "Service", { ...scenario, change: "edit" }, {
      before: { spec: { ports: [{ name: "http" }, { port: 443 }] } }, after: { spec: { ports: [{ port: 443 }] } },
    });
    expect(changed.map((f) => f.level)).toEqual(["risk", "review", "review", "unknown"]);
    expect(changed[0].jump).toEqual({ view: { kind: "routes", namespace: "shared" } });
    expect(routeImpact(map, svc, "Service", scenario).filter((f) => f.level === "risk")).toHaveLength(2);
  });

  it("finds possible direct clients without showing any literal values", () => {
    const refs = usesService({ containers: [{ name: "app", env: [
      { name: "MATCH", value: "https://person:private@web.shop.svc.cluster.local:443/path" },
      { name: "OTHER", value: "http://web.othershop.svc.cluster.local" },
      { name: "FALSE_POSITIVE", value: "http://websocket.shop" },
    ], args: ["--server=web:80"] }] }, svc);
    expect(refs).toEqual(["app/MATCH", "app/args"]);
  });

  it("stops a snapshot on immediate denial or abort", async () => {
    const stop = vi.fn();
    const api: Reader = { ...mockBackend, subscribeTable: (_, send) => { send({ type: "state", state: "forbidden" }); return stop; } };
    await expect(names(api, svc, signal())).rejects.toMatchObject({ code: 403 });
    const controller = new AbortController();
    const future = names({ ...api, subscribeTable: () => stop }, svc, controller.signal);
    controller.abort();
    await expect(future).rejects.toMatchObject({ name: "AbortError" });
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it("combines mock routes, client hints and ownership without executing commands or mutations", async () => {
    const never = vi.fn();
    const api = { ...mockBackend, trafficSample: never, deleteObject: never, applyYaml: never };
    const result = await whatIf(api, scenario, "default", ["shop"], null, signal());
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: "shop.example.com/", level: "risk" }),
      expect.objectContaining({ title: "deployments/shop-orders", detail: expect.stringContaining("STORE_URL") }),
      expect.objectContaining({ group: "Observed connections", jump: expect.objectContaining({ sample: expect.any(Object) }) }),
    ]));
    expect(never).not.toHaveBeenCalled();
  });

  it("does not assume that incomplete or inaccessible dependencies are safe", async () => {
    const denied = () => Promise.reject({ code: 403, message: "sensitive" });
    const api = { ...mockBackend, routeMap: denied, relations: denied, podsFor: denied };
    const result = await whatIf(api, { ...scenario, ref: deploy, change: "scale", replicas: 0 }, "default", [], null, signal());
    expect(result.findings.filter((f) => f.level === "unknown")).toHaveLength(3);
    expect(result.findings.some((f) => f.level === "risk")).toBe(true);
    expect(JSON.stringify(result)).not.toContain("sensitive");
  });
});

describe("promotion check", () => {
  it("matches environments by catalog, asks on ambiguity and supports literal contexts", async () => {
    const { contexts } = await mockBackend.listContexts();
    expect(resolveDestination(MOCK_CATALOG, contexts, "test", "staging").issue).toMatch(/Multiple/);
    expect(resolveDestination(MOCK_CATALOG, contexts, "test", "default").context).toBe("default");
    expect(resolveDestination(MOCK_CATALOG, contexts, "@team-test", "staging").context).toBe("team-test");
    expect(resolveDestination(null, contexts, "staging", "default").context).toBe("staging");
  });

  it("requires the current observed generation and a fully available rollout", () => {
    const status = { replicas: 2, readyReplicas: 2, updatedReplicas: 2, availableReplicas: 2, observedGeneration: 2 };
    const obj = { metadata: { generation: 2 }, spec: { replicas: 2 }, status };
    expect(rollout(obj, deploy, "source").level).toBe("ok");
    expect(rollout({ ...obj, metadata: { generation: 3 } }, deploy, "source").level).toBe("review");
    expect(rollout({ ...obj, status: { ...status, updatedReplicas: 1 } }, deploy, "source").level).toBe("review");
    expect(rollout({}, deploy, "source").level).toBe("unknown");
  });

  it("checks indirect references, handles 403 separately, and never returns values", async () => {
    const spec = {
      initContainers: [{ name: "init", envFrom: [{ secretRef: { name: "auth" } }] }],
      containers: [{ name: "api", env: [{ name: "secret", valueFrom: { secretKeyRef: { name: "auth", key: "missing" } } }] }],
      volumes: [{ name: "settings", projected: { sources: [{ configMap: { name: "settings", items: [{ key: "config" }] } }] } }],
    };
    expect(configuration(spec).refs).toHaveLength(3);
    const getJsonMasked = vi.fn(async (ref: ObjRef): Promise<Json> => {
      if (ref.name === "auth") return { data: { password: "sensitive" } };
      throw { code: ref.name === "required" ? 404 : 403, message: "sensitive" };
    });
    const rows = await checkConfiguration({ ...mockBackend, getJsonMasked }, spec, spec, deploy, ["required"], signal());
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ level: "risk", title: "secrets/auth", detail: "Missing keys · missing" }),
      expect.objectContaining({ level: "unknown", title: "configmaps/settings" }),
      expect.objectContaining({ level: "risk", title: "secrets/required" }),
    ]));
    expect(getJsonMasked).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(rows)).not.toContain("sensitive");
  });

  it("combines the real mock contracts for GitOps and live targets", async () => {
    const { contexts } = await mockBackend.listContexts();
    const report = await promote(mockBackend, release, "default", contexts, MOCK_CATALOG, signal());
    expect(report.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ level: "review", title: "main/ENABLE_RETRY" }),
      expect.objectContaining({ level: "risk", title: "secrets/kafka-credentials", detail: "Missing keys · legacy-password" }),
      expect.objectContaining({ level: "info", title: expect.stringContaining("commits") }),
      expect.objectContaining({ level: "ok", title: "Live 1.5.0 · GitOps 1.5.0" }),
      expect.objectContaining({ level: "ok", title: "Live 1.4.0 · GitOps 1.4.0" }),
    ]));
  });

  it("works without an organisation catalog or GitHub client", async () => {
    const { contexts } = await mockBackend.listContexts();
    const githubEnvImages = vi.fn();
    const report = await promote({ ...mockBackend, githubEnvImages }, { ...release, app: "shop-orders", source: "default", target: "staging" }, "default", contexts, null, signal());
    expect(report.findings.some((f) => f.level === "risk")).toBe(true);
    expect(githubEnvImages).not.toHaveBeenCalled();
  });
});
