// Only free text triggers object search. Reuse the active tables before starting wider lists.
import { useEffect, useMemo, useState } from "react";
import { fallbackNamespaces } from "../catalog/namespaces";
import { noteAllForbidden, wasAllForbidden } from "../catalog/teamwide";
import {
  backend, CORE_NAMESPACES, flash, focusedPane, gvrKey, openView, paneContext, paneNamespace, paneView,
  registry, resourceFor, tableKey, tables, tableView, useDiscovery, usePaneContext,
} from "../foundation";
import type { ApiResource, Row } from "../ipc/types";
import { logsView } from "../table/drill";
import type { PaneId } from "../types";
import { checkTarget, collect, coverage, objectQuery, planKind, supports, type KindResult, type ReadIntent } from "./object-search";
import { anyOpen, currentSnapshot } from "./session";
import type { Item } from "./sources";

export const OBJECT_KINDS: readonly string[] = [
  "pods", "deployments", "statefulsets", "daemonsets", "services", "ingresses", "configmaps", "secrets",
  "jobs", "cronjobs", "persistentvolumeclaims", "nodes", "kustomizations", "helmreleases",
];

function objectItem(context: string, pane: PaneId, r: ApiResource, row: Row, intent?: ReadIntent): Item {
  const { uid, name, namespace } = row;
  const { gvr, kind } = r;
  const ref = { gvr, uid, name, namespace };
  return {
    key: `obj:${context}:${gvrKey(gvr)}:${namespace ?? ""}/${name}:${uid}:${intent ?? ""}`,
    group: intent ? `${intent === "logs" ? "Logs" : "Why"} · ${kind}` : kind,
    label: name, scope: namespace ?? "",
    keywords: [...new Set([kind.toLowerCase(), r.singular, gvr.resource, ...r.shortNames, namespace ?? ""].filter(Boolean))],
    run: async (newPane) => {
      const opener = currentSnapshot();
      const from = paneView(pane);
      const problem = await checkTarget(tables(), { context, gvr, namespace }, row);
      // A delayed result must never interrupt a different search or navigate another pane.
      if (opener !== currentSnapshot() || anyOpen() || focusedPane() !== pane || paneView(pane) !== from || paneContext(pane) !== context) return;
      if (problem) return flash(problem, "warn");
      const view = intent === "logs" ? logsView(ref, "*", false)
        : intent === "why" ? { kind: "why" as const, ref }
          : tableView(gvr, namespace ?? "*", { cursorUid: uid });
      openView(view, { context, pane, newPane, follow: false });
    },
  };
}

export function useObjectItems(pane: PaneId | null, text: string) {
  const { target, intent, enabled, namespace } = objectQuery(text);
  const context = usePaneContext(pane);
  const { aliases } = useDiscovery(context);
  // Neither the typed name nor its spelling changes which lists we need.
  const plan = useMemo(() => {
    if (!enabled || !context || !pane) return null;
    const hub = tables();
    const nsDenied = hub.get(tableKey({ context, gvr: CORE_NAMESPACES })).state === "forbidden";
    const ns = paneNamespace(pane);
    const fallback = [...new Set([...(ns && ns !== "*" ? [ns] : []), ...fallbackNamespaces(context)])];
    const input = {
      context, namespace, fallback, local: hub.live(context),
      limited: (r: ApiResource) => nsDenied || wasAllForbidden(context, r.gvr),
    };
    const kinds = new Map<string, ApiResource>();
    const add = (r: ApiResource | undefined) => {
      if (r && (!namespace || r.namespaced) && supports(r, intent)) kinds.set(gvrKey(r.gvr), r);
    };
    // Include the pane's own kind even for custom resources outside the common set.
    const view = paneView(pane);
    if (view?.kind === "table") add(resourceFor(view.gvr, context));
    for (const name of OBJECT_KINDS) add(aliases.byAlias.get(name));
    const initial = [...kinds.values()].map((r) => planKind(r, input));
    return { input, initial };
  }, [enabled, context, pane, aliases, namespace, intent]);

  const [batch, setBatch] = useState<{ plan: typeof plan; results: KindResult[] }>();
  useEffect(() => {
    if (!plan) {
      setBatch(undefined);
      return;
    }
    if (!plan.initial.some((r) => r.query)) return;
    let stop: (() => void) | undefined;
    let frame = 0;
    let latest = plan.initial;
    const timer = setTimeout(() => {
      // A burst of replies should trigger one ranking pass per frame, not one per kind.
      stop = collect(plan.initial, plan.input, (q, cb) => backend.subscribeTable(q, cb), (r) => noteAllForbidden(context, r.gvr), (results) => {
        latest = results;
        if (!frame) frame = requestAnimationFrame(() => {
          frame = 0;
          setBatch({ plan, results: latest });
        });
      });
    }, 100);
    return () => {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      stop?.();
    };
  }, [plan, context]);

  // Never render even one frame of replies from a previous context, scope or read action.
  const results = batch && batch.plan === plan ? batch.results : plan?.initial;
  const items = useMemo(() => {
    if (!pane || !results || (intent && !registry.get(intent === "logs" ? "res.logs" : "res.why")?.built)) return [];
    const matches: Item[] = [];
    for (const { resource, rows } of results) {
      for (const row of rows) {
        if (!row.uid || !!row.namespace !== resource.namespaced || (namespace && row.namespace !== namespace)) continue;
        matches.push(objectItem(context, pane, resource, row, intent));
      }
    }
    return matches;
  }, [results, context, pane, intent, namespace]);
  const status = plan && results ? `${context} · ${coverage(results, namespace, plan.input.fallback)}` : enabled ? "Object search unavailable" : "";
  const available = results?.some((r) => !r.problem || r.rows.length);
  return { items, intent, target, status, available, pending: !!results?.some((r) => r.query) };
}
