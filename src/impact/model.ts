// Only describe object identity, field names, counts and state. Never carry YAML, env values
// or fetched Kubernetes objects in findings, the navigation history or error messages.
import type { Backend, Gvr, ObjRef, PodRef, TableQuery } from "../ipc/types";
import type { ViewState } from "../types";

export type Reader = Pick<Backend, "getJsonMasked" | "subscribeTable" | "relations" | "routeMap" | "podsFor" | "githubCompare" | "githubEnvImages">;

export type Level = "risk" | "review" | "unknown" | "info" | "ok";
export type Jump =
  | { object: ObjRef }
  | { view: ViewState; context?: string }
  | { sample: PodRef };
export interface Finding {
  group: string;
  level: Level;
  title: string;
  detail: string;
  jump?: Jump;
}
export interface Report {
  title: string;
  subtitle: string;
  findings: Finding[];
}

export type Obj = Record<string, unknown>;
export const obj = (value: unknown): Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Obj : {};
export const items = (v: unknown): Obj[] => Array.isArray(v) ? v.map(obj) : [];
export const str = (v: unknown): string => typeof v === "string" ? v : "";
export const num = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) ? v : undefined;
export const core = (resource: string): Gvr => ({ group: "", version: "v1", resource });
export const apps = (resource: string): Gvr => ({ group: "apps", version: "v1", resource });
export const deployments = apps("deployments");
export const apiReason = (e: unknown): string => {
  const code = obj(e).code;
  if (code === 403) return "access denied";
  if (code === 404) return "not found";
  if (code === 401) return "sign-in required";
  if (code === 409) return "object changed, select it again";
  if (typeof code === "number" && code > 0) return `API error ${code}`;
  return "read failed";
};

// A short-lived snapshot for a preview. Stop even on a synchronous reply, timeout or
// navigation. No forever watches in a hidden impact pane.
export async function names(api: Reader, query: TableQuery, signal: AbortSignal): Promise<ObjRef[]> {
  signal.throwIfAborted();
  let stop: (() => void) | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let abort: () => void = () => {};
  try {
    return await new Promise<ObjRef[]>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort);
      timeout = setTimeout(() => reject(new Error("timeout")), 10000);
      stop = api.subscribeTable(query, (event) => {
        if (event.type === "snapshot") {
          resolve(event.rows.map(({ name, namespace }) => ({ context: query.context, gvr: query.gvr, namespace: namespace ?? query.namespace, name })));
        }
        if (event.type === "state" && (event.state === "forbidden" || event.state === "error")) {
          reject({ code: event.state === "forbidden" ? 403 : 0 });
        }
      });
    });
  } finally {
    stop?.();
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
  }
}

// Keep API load bounded even on a namespace with hundreds of deployments.
export async function limited<T, R>(list: readonly T[], signal: AbortSignal, fn: (entry: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let index = 0;
  async function worker() {
    while (index < list.length) {
      signal.throwIfAborted();
      const i = index++;
      out[i] = await fn(list[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, list.length) }, worker));
  return out;
}

export const read = async (api: Reader, ref: ObjRef): Promise<Obj> =>
  obj(await api.getJsonMasked(ref, crypto.getRandomValues(new Uint32Array(4)).join("-")));

export function podSpec(o: Obj): Obj {
  const spec = obj(o.spec);
  const template = obj(obj(obj(spec.jobTemplate).spec).template ?? spec.template);
  return obj(template.spec ?? spec);
}

export const containers = (spec: Obj): Obj[] => [...items(spec.initContainers), ...items(spec.containers)];

export interface Reference {
  resource: "secrets" | "configmaps";
  name: string;
  key?: string;
  optional: boolean;
  use: string;
}

/** Named dependencies only. The value of an environment variable is never part of a finding. */
export function configuration(spec: Obj): { refs: Reference[]; env: Set<string> } {
  const refs: Reference[] = [];
  const env = new Set<string>();
  function add(resource: Reference["resource"], raw: unknown, use: string) {
    const r = obj(raw);
    const name = str(r.name ?? r.secretName);
    if (!name) return;
    const keys = items(r.items).map((item) => str(item.key)).filter(Boolean);
    if (!keys.length) keys.push(str(r.key));
    for (const key of keys) refs.push({ resource, name, key: key || undefined, optional: r.optional === true, use });
  }
  for (const c of containers(spec)) {
    const prefix = `${str(c.name)}/`;
    for (const e of items(c.env)) {
      const use = prefix + str(e.name);
      env.add(use);
      add("secrets", obj(e.valueFrom).secretKeyRef, use);
      add("configmaps", obj(e.valueFrom).configMapKeyRef, use);
    }
    for (const e of items(c.envFrom)) {
      const use = `${prefix}envFrom${e.prefix ? " " + str(e.prefix) : ""}`;
      add("secrets", e.secretRef, use);
      add("configmaps", e.configMapRef, use);
    }
  }
  for (const v of items(spec.volumes)) {
    for (const src of [v, ...items(obj(v.projected).sources)]) {
      add("secrets", src.secret, `volume/${str(v.name)}`);
      add("configmaps", src.configMap, `volume/${str(v.name)}`);
    }
  }
  for (const s of items(spec.imagePullSecrets)) add("secrets", s, "imagePullSecrets");
  return { refs, env };
}
