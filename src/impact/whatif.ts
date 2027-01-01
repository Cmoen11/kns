// Read the existing relationships and HTTP route map. Predict only what can be inferred from
// those edges. Reverse links from workload specs are bounded and labelled separately.
import { parse } from "yaml";
import { argoOwner, argoOwnerText } from "../actions/ops/argo";
import type { ObjRef, RelationNode, RouteMap } from "../ipc/types";
import type { ImpactView } from "../types/domain";
import type { ReviewState } from "../views/doc/session";
import {
  apiReason, apps, configuration, containers, items, limited, names, num, obj, podSpec, read, str,
  type Finding, type Obj, type Reader, type Report,
} from "./model";
import { scalable } from "./scenario";

const MAX_WORKLOADS = 40;
const owning = "Controllers";
const routes = "HTTP and gRPC";
const clients = "Workload references";
const proposal = "Proposed change";
const service = (r: ObjRef) => !r.gvr.group && r.gvr.resource === "services";
const workload = (r: ObjRef) => scalable(r) || r.gvr.resource === "daemonsets";
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const changed = (a: Obj, b: Obj) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !eq(a[k], b[k]));

export interface Edit {
  before: Obj;
  after: Obj;
}
type Review = Pick<ReviewState, "target" | "before" | "after" | "dryRun">;

/** The two sides of an open review, subject to its own dry run. A stale pane link must never
 * accidentally compare a different object, another context, or an unrelated Secret edit. */
export function draft(ref: ObjRef, review?: Review | null): Edit | undefined {
  if (!review || review.target.context !== ref.context || review.target.name !== ref.name ||
      review.target.namespace !== ref.namespace || ref.gvr.resource === "secrets") return;
  try {
    const [before, after] = [review.before, review.after].map((text) => obj(parse(text, { maxAliasCount: 20 })));
    const version = [ref.gvr.group, ref.gvr.version].filter(Boolean).join("/");
    if ([before, after].some((o) => o.kind !== review.target.kind || o.apiVersion !== version ||
      obj(o.metadata).name !== ref.name || obj(o.metadata).namespace !== ref.namespace)) return;
    return { before, after };
  } catch {
    return;
  }
}

function compareEdit(edit: Edit, ref: ObjRef, out: Finding[]) {
  const a = obj(edit.before.spec);
  const b = obj(edit.after.spec);
  const fields = changed(a, b);
  const top = changed(edit.before, edit.after).filter((k) => k !== "spec");
  const all = [...fields.map((k) => "spec." + k), ...top];
  out.push({ group: proposal, level: "info", title: all.length ? "Changed fields" : "No structural change detected", detail: all.join(", ") || "Only formatting may differ." });
  if (service(ref)) {
    if (fields.includes("selector")) out.push({ group: proposal, level: "review", title: "The Service selector changes", detail: "The set of backing pods may change. Ready endpoint counts below describe the current selector." });
    if (fields.includes("ports")) out.push({ group: proposal, level: "review", title: "Service ports change", detail: "Check named target ports and clients that connect directly." });
  }
  if (workload(ref) && fields.includes("template")) {
    out.push({ group: proposal, level: "review", title: "The pod template changes", detail: "Replacement depends on the controller, pause state and update strategy." });
    const spec = podSpec(edit.after);
    const before = configuration(podSpec(edit.before)).env;
    const after = configuration(spec).env;
    for (const key of before) if (!after.has(key)) out.push({ group: proposal, level: "review", title: key, detail: "Explicit environment variable removed from the template." });
  }
  if (!ref.gvr.group && ref.gvr.resource === "configmaps") {
    for (const key of ["data", "binaryData"]) {
      const a = obj(edit.before[key]);
      const b = obj(edit.after[key]);
      const keys = changed(a, b);
      if (keys.length) out.push({ group: proposal, level: "review", title: `Changed ${key} keys`, detail: keys.map((k) => Object.prototype.hasOwnProperty.call(b, k) ? k : k + " (removed)").join(", ") });
    }
  }
}

export function routeImpact(map: RouteMap, ref: ObjRef, kind: string, view: ImpactView, edit?: Edit): Finding[] {
  const out: Finding[] = [];
  for (const entry of map.entries) {
    const source = entry.source;
    const declaring = source.name === ref.name && source.namespace === ref.namespace && source.kind === kind;
    const hits = entry.backends.filter((b) => b.namespace === ref.namespace &&
      (service(ref) ? b.service === ref.name : workload(ref) && b.workload === `${kind}/${ref.name}`));
    if (!declaring && !hits.length) continue;
    const jump = { view: { kind: "routes" as const, namespace: source.namespace } };
    const title = entry.host + (entry.path.startsWith("/") ? "" : "/") + entry.path;
    if (declaring) {
      out.push({ group: routes, level: view.change === "delete" ? "risk" : "review", title, detail: view.change === "delete" ? "This rule would be removed." : "Current rule. Compare the proposed host, path and backends.", jump });
    }
    for (const b of hits) {
      const backend = `${b.namespace}/${b.service}:${b.port}${b.weight === undefined ? "" : " · " + b.weight + "% weight"}`;
      const spec = obj(edit?.after.spec);
      const removed = service(ref) && edit && items(obj(edit.before.spec).ports).some((p) => String(p.port) === b.port || p.name === b.port)
        && !items(spec.ports).some((p) => String(p.port) === b.port || p.name === b.port);
      const lost = service(ref) && (view.change === "delete" || removed);
      const zero = view.change === "delete" || (view.change === "scale" ? view.replicas === 0 : spec.replicas === 0);
      const reason = lost ? "would lose this backend" : zero ? "may lose ready endpoints" : "check capacity and reachability";
      out.push({
        group: routes, level: !b.problem && lost && b.weight !== 0 ? "risk" : "review", title,
        detail: `${source.kind}/${source.name} · ${backend} · ${b.ready}/${b.total} ready now · ${reason}${b.problem ? " · already impaired: " + b.problem : ""}`,
        jump,
      });
    }
  }
  if (!out.length) out.push({ group: routes, level: "info", title: "No matching route in the snapshot", detail: "Direct clients and other routing mechanisms may still use this object." });
  for (const note of map.notes ?? []) out.push({ group: routes, level: "unknown", title: "Route coverage", detail: note });
  return out;
}

export function usesService(spec: Obj, ref: ObjRef): string[] {
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Bare service, service.namespace and the fully qualified cluster form. This is deliberately
  // a hint from literal text, separate from a real, observed connection.
  const host = escape(ref.name) + "(?:\\." + escape(ref.namespace ?? "") + "(?:\\.svc(?:\\.[a-z0-9.-]+)?)?)?";
  const re = new RegExp("(?:^|://|[,;=\\s@])" + host + "(?=[:/?#,;\\s]|$)", "i");
  const seen = new Set<string>();
  for (const c of containers(spec)) {
    for (const e of items(c.env)) if (re.test(str(e.value))) seen.add(str(c.name) + "/" + str(e.name));
    for (const field of ["args", "command"]) {
      const args = c[field];
      if (Array.isArray(args) && args.some((arg) => re.test(str(arg)))) seen.add(str(c.name) + "/" + field);
    }
  }
  return [...seen];
}

async function references(api: Reader, ref: ObjRef, signal: AbortSignal): Promise<Finding[]> {
  const groups = await Promise.all(["deployments", "statefulsets", "daemonsets"].map(async (resource) => {
    try {
      return { resource, list: await names(api, { context: ref.context, namespace: ref.namespace, gvr: apps(resource) }, signal) };
    } catch (e) {
      return { resource, list: [], error: apiReason(e) };
    }
  }));
  const refs = groups.flatMap((g) => g.list);
  const out: Finding[] = [];
  for (const g of groups) if (g.error) out.push({ group: clients, level: "unknown", title: g.resource, detail: g.error });
  let failures = 0;
  const hits = await limited(refs.slice(0, MAX_WORKLOADS), signal, async (workload): Promise<Finding | undefined> => {
    try {
      const spec = podSpec(await read(api, workload));
      const matches = service(ref) ? usesService(spec, ref) : configuration(spec).refs
        .filter((d) => d.resource === ref.gvr.resource && d.name === ref.name)
        .map((d) => d.use + (d.key ? " · " + d.key : "") + (d.optional ? " (optional)" : ""));
      if (matches.length) return {
        group: clients, level: "review", title: `${workload.gvr.resource}/${workload.name}`,
        detail: (service(ref) ? "Possible address in " : "Referenced by ") + matches.join(", "),
        jump: { object: workload },
      };
    } catch {
      failures++;
    }
  });
  for (const hit of hits) if (hit) out.push(hit);
  const checked = hits.length - failures;
  out.push({
    group: clients, level: failures || checked < refs.length ? "unknown" : "info", title: `${checked}/${refs.length} listed workloads checked`,
    detail: `Deployments, StatefulSets and DaemonSets in ${ref.namespace}. ${service(ref) ? "Only literal env, command and args are searched." : "Only pod template references are checked."}${refs.length > MAX_WORKLOADS ? " Limit of " + MAX_WORKLOADS + "." : ""}`,
  });
  return out;
}

function related(root: RelationNode, view: ImpactView, out: Finding[]) {
  const nodes = (node: RelationNode) => {
    for (const n of node.children) {
      if (n.relation !== "owner" && n.relation !== "owned" && n.relation !== "traffic") continue;
      const group = n.relation === "owner" ? owning : n.relation === "owned" ? "Controlled resources" : "Traffic relationships";
      const gitops = n.ref.gvr.group.endsWith("toolkit.fluxcd.io") || n.ref.gvr.group === "argoproj.io";
      const note = n.relation === "owner" ? gitops ? "Reconciliation may restore the declared state" : "A controller may recreate or update this object"
        : n.relation === "owned" && view.change === "delete" ? "May be garbage collected with its owner" : "Currently linked";
      out.push({
        group, level: /forbidden|denied|failed|truncated/i.test(n.status ?? "") ? "unknown" : n.relation === "owner" ? "review" : "info",
        title: `${n.kind}/${n.ref.name}`, detail: [n.status, note].filter(Boolean).join(" · "),
        jump: { object: n.ref },
      });
      if (n.relation === "owner" && !gitops) nodes(n);
    }
  };
  nodes(root);
}

export async function whatIf(api: Reader, view: ImpactView, context: string, namespaces: string[], review: Review | null, signal: AbortSignal): Promise<Report> {
  if (!view.ref) throw new Error("Select an object for the preview.");
  const ref: ObjRef = { context, gvr: view.ref.gvr, namespace: view.ref.namespace, name: view.ref.name };
  const edit = view.change === "edit" ? draft(ref, review) : undefined;
  if (view.change === "edit" && !edit) throw new Error("Open the matching YAML review and preview the change again. Drafts are never saved with this pane.");
  const current = await read(api, ref).catch((e) => { throw new Error(`Cannot inspect ${ref.name} · ${apiReason(e)}`); });
  signal.throwIfAborted();
  if (view.ref.uid && obj(current.metadata).uid !== view.ref.uid) throw new Error("The selected object was replaced. Select it again.");
  const kind = str(current.kind) || ref.gvr.resource;
  if (edit && edit.after.kind !== kind) throw new Error("The object kind differs from the open review.");
  const findings: Finding[] = [];
  const action = edit ? "Edit" : view.change === "scale" ? `Scale to ${view.replicas}` : "Delete";
  const to = edit ? num(obj(edit.after.spec).replicas) : view.change === "scale" ? view.replicas : undefined;
  const from = num(obj(current.spec).replicas);
  if (edit && review) {
    findings.push({ group: proposal, level: review.dryRun === "ok" ? "ok" : review.dryRun === "error" ? "risk" : "unknown",
      title: "Server dry run", detail: review.dryRun === "ok" ? "Accepted. Impact uses the two sides of your review." : review.dryRun === "error" ? "Failed. See Review for the API response." : "In progress. The draft has not been validated yet." });
    compareEdit(edit, ref, findings);
  } else if (view.change !== "scale") {
    findings.push({ group: proposal, level: "review", title: `${kind}/${ref.name} would be removed`,
      detail: "Assumes deletion is accepted. Finalizers and controllers can affect the outcome.", jump: { object: ref } });
  }
  if (scalable(ref) && to !== undefined && (to !== from || !edit)) {
    findings.push({ group: proposal, level: to === 0 ? "risk" : from !== undefined && to < from ? "review" : "info",
      title: `Desired replicas   ${from ?? "?"} → ${to}`,
      detail: to === 0 ? "No replicas would remain once scaling completes." : "Scheduling, quotas and autoscaling can affect actual capacity.",
      jump: { object: ref } });
  }
  const routing = service(ref) || workload(ref) || ["Ingress", "GRPCRoute", "HTTPRoute"].includes(kind);
  const scan = ref.namespace && (service(ref) || (!ref.gvr.group && ["configmaps", "secrets"].includes(ref.gvr.resource)));
  const [rels, map, uses, pods] = await Promise.all([
    api.relations(ref).catch((e) => ({ error: apiReason(e) })),
    routing ? api.routeMap({ context, namespaces }).catch((e) => ({ error: apiReason(e) })) : undefined,
    scan ? references(api, ref, signal) : [],
    workload(ref) || service(ref) || kind === "Pod" ? api.podsFor(ref, view.ref.uid).catch((e) => ({ error: apiReason(e) })) : undefined,
  ]);
  signal.throwIfAborted();
  if (map) {
    if ("error" in map) findings.push({ group: routes, level: "unknown", title: "Route map", detail: map.error });
    else findings.push(...routeImpact(map, ref, kind, view, edit));
  }
  findings.push(...uses);
  if ("error" in rels) findings.push({ group: owning, level: "unknown", title: "Relations", detail: rels.error });
  else related(rels, view, findings);
  const argo = argoOwner(current);
  if (argo && !findings.some((f) => f.group === owning && f.title === "Application/" + argo.app)) {
    findings.push({ group: owning, level: "review", title: argoOwnerText(argo), detail: "Argo CD may restore the declared state." });
  }
  if (pods) {
    const pod = "error" in pods ? undefined : pods.find((p) => p.phase === "Running");
    findings.push(pod
      ? { group: "Observed connections", level: "info", title: "Sample " + pod.name, detail: "Enter to confirm a single socket read on this pod. Traffic on a pod may use other paths.", jump: { sample: pod } }
      : { group: "Observed connections", level: "unknown", title: "No socket sample", detail: "error" in pods ? pods.error : "No running pod found." });
  }
  if (!routing && !scan && !pods) findings.push({ group: "Scope", level: "unknown", title: "Limited impact model", detail: "Only direct relationships and ownership are checked for this resource type." });
  return { title: `${action} · ${kind}/${ref.name}`, subtitle: [context, ref.namespace, "Read-only preview"].filter(Boolean).join(" · "), findings };
}
