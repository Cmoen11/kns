// Browser demo only. Project the same shop fixtures as the desktop into the read tools'
// shape. Never send a pod template, credentials or a route in another namespace.
import { configuration, containers, deployments, num, obj, podSpec, str } from "../../impact/model";
import { rollout } from "../../impact/promote";
import { usesService } from "../../impact/whatif";
import { mockBackend } from "../mock";
import type { ObjRef } from "../types";
import type { MockCallResult } from "./agents";
import { MOCK_LIVE_VERSIONS } from "./github";
import { shopDeployment } from "./impact";
import { routesMock } from "./routes";

const refOut = (ref: ObjRef) => ({
  context: ref.context, namespace: ref.namespace!, name: ref.name,
  kind: [ref.gvr.resource, ref.gvr.group].filter(Boolean).join("."),
});

async function side(ref: ObjRef) {
  const live = obj(await mockBackend.getJson(ref));
  const spec = podSpec(live);
  const result = rollout(live, ref, ref.context);
  const status = obj(live.status);
  return {
    config: configuration(spec),
    display: {
      ref: refOut(ref),
      images: containers(spec).map((c) => ({ container: str(c.name), image: str(c.image) })),
      rollout: {
        level: result.level, reason: result.title, desired: num(obj(live.spec).replicas) ?? null,
        ready: num(status.readyReplicas) ?? null, updated: num(status.updatedReplicas) ?? null,
        available: num(status.availableReplicas) ?? null,
      },
    },
  };
}

export async function simulateImpact(ref: ObjRef, target: string | undefined, replicas: unknown): Promise<MockCallResult> {
  const resource = ref.gvr.resource;
  const scalable = ["deployments", "statefulsets"].includes(resource);
  if (!scalable && !["services", "pods"].includes(resource)) {
    return { ok: false, error: { code: "Invalid", message: "The browser demo supports Services, Pods, Deployments and StatefulSets." } };
  }
  if (target) {
    const a = await side(ref);
    const b = await side({ ...ref, context: target });
    const diff = (x: Set<string>, y: Set<string>) => ({ names: [...x].filter((v) => !y.has(v)), truncated: false });
    return { ok: true, data: {
      simulated: true, candidate: a.display, target: b.display, untrusted: ["candidate", "target", "comparison"],
      comparison: {
        imagesDiffer: JSON.stringify(a.display.images) !== JSON.stringify(b.display.images),
        candidateOnlyEnv: diff(a.config.env, b.config.env), targetOnlyEnv: diff(b.config.env, a.config.env),
        configurationReferencesDiffer: JSON.stringify(a.config.refs) !== JSON.stringify(b.config.refs),
        candidateReferenceCount: a.config.refs.length, targetReferenceCount: b.config.refs.length,
      },
    } };
  }
  if (replicas != null && (!scalable || typeof replicas !== "number" || !Number.isInteger(replicas) || replicas < 0 || replicas > 2147483647)) {
    return { ok: false, error: { code: "Invalid", message: "Specify a nonnegative replica count for a scalable workload." } };
  }
  const live = obj(await mockBackend.getJson(ref));
  const map = await routesMock.routeMap({ context: ref.context, namespace: ref.namespace });
  const service = resource === "services";
  const services = new Set<string>(service ? [ref.name] : []);
  const routes = new Map<string, { route: string; service: string }>();
  for (const { source, backends } of map.entries) {
    if (source.namespace !== ref.namespace) continue;
    for (const b of backends) {
      if (b.namespace !== ref.namespace || (service ? b.service !== ref.name : b.workload !== str(live.kind) + "/" + ref.name)) continue;
      const route = (source.kind === "Ingress" ? "ingresses" : source.kind.toLowerCase() + "s") + "/" + source.name;
      services.add(b.service);
      routes.set(route + "/" + b.service, { route, service: b.service });
    }
  }
  const possibleClients = service ? Object.keys(MOCK_LIVE_VERSIONS).flatMap((name) => {
    const candidate = shopDeployment({ ...ref, gvr: deployments, name }, undefined, {});
    return candidate && usesService(podSpec(obj(candidate)), ref).length ? ["deployments/" + name] : [];
  }) : [];
  return { ok: true, data: {
    simulated: true, ref: refOut(ref), action: replicas == null ? "delete" : "scale",
    desiredReplicas: scalable ? num(obj(live.spec).replicas) ?? null : null, requestedReplicas: replicas ?? null,
    effects: [service ? "Routes lose this backend. Selected pods remain." : replicas === 0 ? "This controller would provide no replicas." : "Review endpoints and capacity."],
    matches: { services: [...services], routes: [...routes.values()], possibleClients, unavailable: ["horizontalpodautoscalers"] },
    untrusted: ["ref", "matches"], limits: "Simulated routes and shop deployments in this namespace.",
  } };
}
