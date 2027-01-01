// Promotion is a comparison of two live Deployments with optional GitOps evidence.
// A missing context, label, object permission or GitHub response never counts as a pass.
import { deployGroups, envOrder, prodEnv, sameVersion, type DeployGroup } from "../catalog/deploys-model";
import { clusterOf, contextsFor, gitopsOf, systemOfNamespace } from "../catalog/model";
import type { Catalog, ContextInfo, EnvImages, ObjRef } from "../ipc/types";
import type { ImpactView } from "../types/domain";
import {
  apiReason, configuration, core, deployments, items, limited, names, num, obj, podSpec, read, str,
  type Finding, type Obj, type Reader, type Reference, type Report,
} from "./model";

export interface Destination {
  context?: string;
  env?: string;
  issue?: string;
  versionLabel?: string;
}

export function resolveDestination(catalog: Catalog | null, contexts: readonly ContextInfo[], name: string | undefined, here: string): Destination {
  if (!name) return { issue: "Choose a context below." };
  const envMatches = name.startsWith("@") ? [] : contextsFor(catalog, contexts, name);
  const exact = contexts.find((c) => c.name === name.replace(/^@/, ""));
  const ctx = envMatches.length > 1 ? envMatches.find((c) => c.name === here) : envMatches[0] ?? exact;
  if (!ctx) return { env: name, issue: envMatches.length ? `Multiple contexts for ${name}. Choose one below.` : `No matching context for ${name}.` };
  const cluster = clusterOf(catalog, ctx);
  return { context: ctx.name, env: cluster?.environment, versionLabel: cluster?.labels.version };
}

const release = "GitOps and changes";
const config = "Target configuration";

export function rollout(deployment: Obj, ref: ObjRef, side: string): Finding {
  const state = obj(deployment.status);
  const spec = obj(deployment.spec);
  const gen = num(obj(deployment.metadata).generation);
  const desired = num(spec.replicas) ?? 1;
  const ready = num(state.readyReplicas) ?? 0;
  const updated = num(state.updatedReplicas) ?? 0;
  const available = num(state.availableReplicas) ?? 0;
  const observed = num(state.observedGeneration);
  const stuck = items(state.conditions).some((c) => (c.type === "Progressing" && c.status === "False") || (c.type === "ReplicaFailure" && c.status === "True"));
  const missing = gen === undefined || observed === undefined;
  const pending = !missing && observed < gen;
  const complete = ready === desired && updated === desired && available === desired && (num(state.replicas) ?? 0) === desired;
  const reason = stuck ? "Failure condition" : spec.paused ? "Paused" : missing ? "Generation unknown" : pending ? "Spec not observed yet" :
    desired === 0 ? "Scaled to zero" : complete ? "Rollout complete" : "Rollout incomplete";
  return {
    group: side, level: stuck ? "risk" : missing ? "unknown" : !spec.paused && complete && desired > 0 && !pending ? "ok" : "review",
    title: reason, detail: `${ready}/${desired} ready · ${updated} updated · ${available} available`, jump: { object: ref },
  };
}

async function inspect(api: Reader, dest: Destination, namespace: string, workload: string, group: string, tag?: string, imageName?: string) {
  const findings: Finding[] = [];
  const noData = (detail: string, level: "risk" | "unknown" = "unknown") => {
    findings.push({ group, level, title: "Live Deployment unavailable", detail });
    return { findings, spec: undefined, ref: undefined };
  };
  if (!dest.context) return noData(dest.issue ?? "No context");
  const ref = { context: dest.context, namespace, gvr: deployments, name: workload };
  try {
    const deployment = await read(api, ref);
    const spec = podSpec(deployment);
    const label = dest.versionLabel && str(obj(obj(deployment.metadata).labels)[dest.versionLabel]);
    const containers = items(spec.containers);
    const main = containers.find((c) => imageName && str(c.image).split("@")[0].startsWith(imageName + ":")) ??
      containers.find((c) => c.name === workload) ?? (containers.length === 1 ? containers[0] : undefined);
    const image = str(main?.image);
    const imageTag = /:([^/:]+)$/.exec(image.split("@")[0])?.[1];
    const version = label || imageTag;
    const drift = version && tag && !sameVersion(version, tag);
    const source = label ? "version label" : imageTag ? "image tag" : "no unambiguous version";
    findings.push({
      group, level: !version ? "unknown" : !tag ? "info" : drift ? "review" : "ok", title: `Live ${version || "?"}${tag ? " · GitOps " + tag : ""}`,
      detail: [source, drift && "differs from the declared version", image].filter(Boolean).join(" · "), jump: { object: ref },
    });
    if (label && imageTag && !sameVersion(label, imageTag)) {
      findings.push({ group, level: "review", title: "Image tag and version label differ", detail: image, jump: { object: ref } });
    }
    findings.push(rollout(deployment, ref, group));
    if (!containers.length) return noData("Cannot read the pod template.");
    return { findings, spec, ref };
  } catch (e) {
    return noData(`${dest.context}/${namespace}/${workload} · ${apiReason(e)}`, obj(e).code === 404 ? "risk" : "unknown");
  }
}

async function restartCounts(api: Reader, ref: ObjRef, signal: AbortSignal): Promise<Finding> {
  const group = "Candidate pods";
  try {
    const pods = await api.podsFor(ref);
    const counts = await limited(pods.slice(0, 12), signal, async (pod) => {
      try {
        const data = await read(api, { context: ref.context, namespace: pod.namespace, gvr: core("pods"), name: pod.name });
        const status = obj(data.status);
        const cs = [...items(status.containerStatuses), ...items(status.initContainerStatuses)];
        if (cs.length && cs.every((c) => num(c.restartCount) !== undefined)) return cs.reduce((n, c) => n + Number(c.restartCount), 0);
      } catch { /* partial coverage reported below */ }
    });
    const known = counts.filter((n): n is number => n !== undefined);
    const total = known.reduce((n, v) => n + v, 0);
    return {
      group, level: total ? "review" : !known.length || known.length !== pods.length ? "unknown" : "ok",
      title: `${known.length ? total : "?"} observed restarts`, detail: `${known.length}/${pods.length} current pods checked (up to 12). Replaced pods are excluded. All running revisions count.`,
      jump: { view: { kind: "timeline", sinceMinutes: 60, ref: { gvr: ref.gvr, namespace: ref.namespace, name: ref.name } }, context: ref.context },
    };
  } catch (e) {
    return { group, level: "unknown", title: "Pod restart counts", detail: apiReason(e) };
  }
}

export async function checkConfiguration(api: Reader, candidate: Obj | undefined, target: Obj, dest: ObjRef, expected: string[], signal: AbortSignal): Promise<Finding[]> {
  const out: Finding[] = [];
  const source = configuration(candidate ?? {});
  const live = configuration(target);
  if (!candidate) out.push({ group: config, level: "unknown", title: "Environment comparison unavailable", detail: "Only target references can be checked." });
  else {
    const missing = [...source.env].filter((key) => !live.env.has(key));
    for (const key of missing) out.push({ group: config, level: "review", title: key, detail: "Declared by the candidate but absent from the target’s explicit env list. Check whether this is intentional.", jump: { object: dest } });
    if (!missing.length) out.push({ group: config, level: "ok", title: "Explicit environment names", detail: `All ${source.env.size} candidate names are declared in the target. Values and envFrom expansions are excluded.` });
  }
  const list: Reference[] = [...live.refs, ...expected.map((name) => ({ resource: "secrets" as const, name, use: "catalog", optional: false }))];
  for (const r of source.refs) {
    const sameUse = live.refs.some((t) => t.use === r.use && t.resource === r.resource && t.key === r.key && t.name === r.name);
    if (!sameUse) {
      out.push({ group: config, level: "review", title: r.use, detail: `Candidate references ${r.resource}/${r.name}${r.key ? " · " + r.key : ""}. The target binding differs.` });
      // A source-only name may be environment-specific. Its absence is a review item.
      list.push({ ...r, optional: true });
    }
  }
  const byObject = new Map<string, Reference[]>();
  for (const r of list) {
    const key = `${r.resource}/${r.name}`;
    if (!byObject.has(key)) byObject.set(key, []);
    byObject.get(key)!.push(r);
  }
  const checks = await limited([...byObject].slice(0, 20), signal, async ([title, uses]): Promise<Finding> => {
    const first = uses[0];
    const ref = { ...dest, gvr: core(first.resource), name: first.name };
    const required = uses.some((r) => !r.optional);
    try {
      const data = await read(api, ref);
      const keys = new Set([...Object.keys(obj(data.data)), ...Object.keys(obj(data.binaryData))]);
      const missing = uses.filter((r) => r.key && !keys.has(r.key));
      const requested = [...new Set(uses.map((r) => r.key).filter(Boolean))];
      const detail = missing.length ? "Missing keys · " + [...new Set(missing.map((r) => r.key))].join(", ") :
        requested.length ? "Keys present · " + requested.join(", ") : "Object exists. No specific keys declared.";
      return { group: config, level: missing.length ? missing.some((r) => !r.optional) ? "risk" : "review" : "ok", title, detail };
    } catch (e) {
      const missing = obj(e).code === 404;
      return { group: config, level: missing ? required ? "risk" : "review" : "unknown", title, detail: apiReason(e) + (required ? " · required by target or catalog" : " · optional or candidate only") };
    }
  });
  out.push(...checks);
  if (byObject.size > 20) out.push({ group: config, level: "unknown", title: "Reference limit", detail: `Checked 20 of ${byObject.size} objects.` });
  return out;
}

async function commits(api: Reader, group: DeployGroup | undefined, base?: string, head?: string): Promise<Finding[]> {
  const repo = group?.component?.repo;
  if (!repo || !base || !head) return [{ group: release, level: "unknown", title: "Changes unavailable", detail: "Requires the app repository and both GitOps image tags." }];
  if (sameVersion(base, head)) return [{ group: release, level: "info", title: "Same GitOps version", detail: `${base} → ${head}` }];
  try {
    const diff = await api.githubCompare(repo, base, head);
    const prs = new Set(diff.commits.flatMap((c) => c.pr === undefined ? [] : [c.pr]));
    const jump = { view: { kind: "text" as const, title: `${repo} · ${base} → ${head}`, source: { by: "changes" as const, repo, base, head } } };
    const out: Finding[] = [{
      group: release, level: diff.status === "ahead" ? "info" : "review", title: `${diff.totalCommits} commits · ${prs.size} linked PRs`,
      detail: `${repo} · ${base} → ${head} · ${diff.status}${diff.totalCommits > diff.commits.length ? " · partial history" : ""}`, jump,
    }];
    for (const c of diff.commits.filter((c) => /\b(migrat\w*|schema|flyway|liquibase|ddl)\b/i.test(c.title))) {
      out.push({ group: release, level: "review", title: "Possible migration · " + c.sha.slice(0, 7), detail: "Check the commit title · " + c.title, jump });
    }
    return out;
  } catch {
    return [{ group: release, level: "unknown", title: "GitHub comparison failed", detail: "Check repository access and whether both tags exist." }];
  }
}

export async function promote(api: Reader, view: ImpactView, context: string, contexts: readonly ContextInfo[], catalog: Catalog | null, signal: AbortSignal): Promise<Report> {
  const findings: Finding[] = [];
  const choice = (group: string, title: string, detail: string, patch: Partial<ImpactView>): void => {
    findings.push({ group, level: "info", title, detail, jump: { view: { ...view, ...patch } } });
  };
  const namespace = view.namespace;
  if (!namespace) {
    for (const s of catalog?.systems ?? []) {
      if (s.namespace) choice("Choose a namespace", s.title, s.namespace, { namespace: s.namespace, system: s.name });
    }
    return { title: "Promotion check", subtitle: "Select a namespace or use :promote namespace/app [source] [target]", findings };
  }
  const system = systemOfNamespace(catalog, namespace);
  const ops = gitopsOf(system);
  let data: EnvImages | undefined;
  if (ops?.repo && ops.gitops?.imageFile) {
    try {
      data = await api.githubEnvImages(ops.repo, ops.gitops.imageFile);
      if (data.truncated) findings.push({ group: release, level: "unknown", title: "Partial GitOps file list", detail: "Some apps may be missing." });
    } catch {
      findings.push({ group: release, level: "unknown", title: "Could not read " + ops.repo, detail: "Check GitHub CLI access. Live checks can still run." });
    }
  } else findings.push({ group: release, level: "unknown", title: "Live comparison only", detail: "Configure a catalog and ops image template to include GitOps tags and pull requests." });
  signal.throwIfAborted();
  const groups = system && data ? deployGroups({ catalog, system, images: data.images, appPrefix: ops?.gitops?.appPrefix, live: null }) : [];
  if (!view.app) {
    const options: Finding[] = [];
    for (const g of groups) {
      options.push({ group: "GitOps apps", title: g.app, level: "info", detail: g.rows.map((r) => r.env + " " + (r.tag ?? "?")).join(" · "), jump: { view: { ...view, app: g.app } } });
    }
    try {
      const deploymentsHere = await names(api, { context, gvr: deployments, namespace }, signal);
      for (const d of deploymentsHere) {
        if (groups.some((g) => g.workload === d.name)) continue;
        const ref = { name: d.name, namespace, gvr: d.gvr };
        options.push({ group: "Live Deployments", title: d.name, detail: context, level: "info", jump: { view: { ...view, app: d.name, ref } } });
      }
    } catch (e) {
      findings.push({ group: "Live Deployments", level: "unknown", title: context, detail: apiReason(e) });
    }
    if (!options.length) findings.push({ group: "Selection", level: "info", title: "No candidate found", detail: "Open a Deployment or use :promote namespace/app [source] [target]." });
    return { title: "Choose a candidate", subtitle: `${context} · ${namespace} · Select an app for a read-only check`, findings: [...options, ...findings] };
  }
  const group = groups.find((g) => g.workload === view.app) ?? (!view.ref ? groups.find((g) => g.app === view.app) : undefined);
  const workload = group?.workload ?? (view.ref || !ops?.gitops?.appPrefix || view.app.startsWith(ops.gitops.appPrefix) ? view.app : ops.gitops.appPrefix + view.app);
  const envs = [...new Set([...envOrder(catalog, data?.images ?? []), ...(system?.environments ?? []), ...(catalog?.clusters.flatMap((c) => c.environment ? [c.environment] : []) ?? [])])];
  const prod = prodEnv(catalog, envs);
  const here = clusterOf(catalog, contexts.find((c) => c.name === context))?.environment;
  const from = view.source ?? (prod && here === prod ? group?.rows.find((r) => r.env !== prod && r.tag)?.env : undefined) ?? "@" + context;
  const source = resolveDestination(catalog, contexts, from, context);
  const target = resolveDestination(catalog, contexts, view.target ?? (source.env === prod ? undefined : prod), context);
  const label = (d: Destination) => [d.env, d.context && "@" + d.context].filter(Boolean).join(" ") || "choose context";
  const side = "Candidate · " + label(source);
  const other = "Target · " + label(target);
  const candidate = group?.rows.find((r) => r.env === source.env);
  const current = group?.rows.find((r) => r.env === target.env);
  if (data) {
    findings.push({ group: release, level: candidate?.tag && current?.tag ? "info" : "unknown",
      title: `${current?.tag ?? "?"} → ${candidate?.tag ?? "?"}`,
      detail: [data.repo, data.sha.slice(0, 7), current?.error, candidate?.error].filter(Boolean).join(" · "),
      jump: system ? { view: { kind: "deploys", namespace, system: system.name } } : undefined });
  }
  const same = !!source.context && source.context === target.context;
  if (same) findings.push({ group: other, level: "unknown", title: "Source and target are the same", detail: "Choose a different target context." });
  const [a, b, changes] = await Promise.all([
    inspect(api, source, namespace, workload, side, candidate?.tag, candidate?.imageName),
    same ? undefined : inspect(api, target, namespace, workload, other, current?.tag, current?.imageName),
    group ? commits(api, group, current?.tag, candidate?.tag) : [],
  ]);
  signal.throwIfAborted();
  const [restarts, keys] = await Promise.all([
    a.ref ? restartCounts(api, a.ref, signal) : undefined,
    b?.ref ? checkConfiguration(api, a.spec, b.spec, b.ref, system?.expectedSecrets ?? [], signal) : [],
  ]);
  findings.push(...changes, ...a.findings);
  if (restarts) findings.push(restarts);
  if (b) findings.push(...b.findings);
  findings.push(...keys);
  for (const c of contexts) {
    const env = clusterOf(catalog, c)?.environment ?? "context";
    if (c.name !== target.context && c.name !== source.context) choice("Choose target", c.name, env, { source: from, target: "@" + c.name });
    if (c.name !== source.context && c.name !== target.context) choice("Choose candidate context", c.name, env, { source: "@" + c.name, target: view.target ?? target.env });
  }
  if (source.context && target.context && !same) choice("Compare", "Reverse direction", `${target.context} → ${source.context}`, { source: "@" + target.context, target: "@" + source.context });
  choice("Compare", "Choose another app", namespace, { ref: undefined, app: undefined });
  return { title: `${workload} · ${label(source)} → ${label(target)}`, subtitle: `${namespace} · Read-only check · No promotion or pull request`, findings };
}
