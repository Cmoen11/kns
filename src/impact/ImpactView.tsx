import { useCallback, useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { fallbackNamespaces } from "../catalog/namespaces";
import { useCatalog } from "../catalog/store";
import {
  backend, confirm, contextFlags, objectFacts, openInContext, patchView,
  useCluster, usePaneContext, type ViewProps,
} from "../foundation";
import type { PodRef } from "../ipc/types";
import { docView } from "../table/drill";
import { addSample, EMPTY, peerLabel } from "../traffic/model";
import { EmptyState } from "../ui";
import { cleanUntrusted } from "../ui/untrusted";
import { useDocUi, type DocUi } from "../views/doc/session";
import { ListPane } from "../views/tools/ListPane";
import type { ItemRow, ListRow } from "../views/tools/list-model";
import { onRefresh } from "./index";
import { type Finding, type Report, apiReason, core } from "./model";
import { promote } from "./promote";
import { scalable } from "./scenario";
import { whatIf } from "./whatif";
import "./impact.css";

async function sample(pod: PodRef, context: string): Promise<Finding[]> {
  const group = "Observed connections";
  const ref = { context, gvr: core("pods"), namespace: pod.namespace, name: pod.name };
  try {
    const result = await backend.trafficSample({ ref, namespaces: fallbackNamespaces(context) });
    const traffic = addSample(EMPTY, result, Date.now());
    const rows: Finding[] = [{
      group, level: "info", title: `${result.connections.length} socket records`,
      detail: `${pod.name} · ${result.at}. These observations do not establish which Service the traffic used.`,
    }];
    for (const flow of traffic.flows.values()) {
      rows.push({ group, level: "info", title: (flow.direction === "in" ? "From " : "To ") + peerLabel(flow.peer, pod.namespace),
        detail: `${flow.open} × ${flow.port}/${flow.proto} · ${flow.states.join(", ")}` });
    }
    for (const note of traffic.notes) rows.push({ group, level: "unknown", title: "Coverage", detail: note });
    return rows;
  } catch (e) {
    return [{ group, level: "unknown", title: pod.name, detail: apiReason(e) }];
  }
}

export default function ImpactView({ pane, view, focused, visible }: ViewProps<"impact">) {
  const context = usePaneContext(pane);
  const contexts = useCluster((s) => s.contexts);
  const catalog = useCatalog((s) => s.catalog);
  // Cursor movement in Review changes its presentation state. Only the reviewed manifest,
  // dry-run result and identity should start a new round of reads.
  const review = useDocUi(view.draftPane ?? "", useShallow((s: DocUi) => {
    if (view.change !== "edit" || s.secret || !s.review) return null;
    const { target, before, after, dryRun } = s.review;
    return { target, before, after, dryRun };
  }));
  const [revision, refresh] = useState(0);
  const [current, setCurrent] = useState<ItemRow>();
  const onCurrent = useCallback((row?: ItemRow) => setCurrent(row), []);
  const [extra, setExtra] = useState<Finding[]>([]);
  const request = useMemo(() => ({ context, contexts, catalog, view, review, revision }), [context, contexts, catalog, view, review, revision]);
  const [loaded, setLoaded] = useState<{ request: typeof request; signal: AbortSignal; report?: Report; error?: string }>();
  useEffect(() => onRefresh(pane, () => refresh((n) => n + 1)), [pane]);

  useEffect(() => {
    if (!context || !visible) return;
    const controller = new AbortController();
    const { signal } = controller;
    setExtra([]);
    setLoaded(undefined);
    // Skip StrictMode's abandoned mount before starting cluster reads.
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return view.mode === "promote"
        ? promote(backend, view, context, contexts, catalog, signal)
        : whatIf(backend, view, context, fallbackNamespaces(context), review, signal);
    }).then((report) => {
      if (signal.aborted) return;
      setLoaded({ request, signal, report });
    }, (e: unknown) => {
      if (signal.aborted) return;
      setLoaded({ request, signal, error: e instanceof Error ? cleanUntrusted(e.message) : apiReason(e) });
    });
    return () => controller.abort();
  }, [request, context, visible, view, contexts, catalog, review]);

  const report = loaded?.request === request ? loaded.report : undefined;
  const rows = useMemo(() => {
    const list: ListRow[] = [];
    if (!report || !loaded) return list;
    const { signal } = loaded;
    const inspect = async (pod: PodRef) => {
      const ok = await confirm({
        tier: 1, title: "Sample this pod’s connections",
        body: "Runs cat /proc/net/tcp /proc/net/tcp6 /proc/net/udp /proc/net/udp6 once inside the pod.",
        facts: objectFacts({ kind: "Pod", name: pod.name, namespace: pod.namespace, context, protected: contextFlags(context).protected }),
        confirmLabel: "Read once",
      });
      if (!ok || signal.aborted) return;
      setExtra([{ group: "Observed connections", level: "info", title: pod.name, detail: "Reading sockets…" }]);
      const result = await sample(pod, context);
      if (!signal.aborted) setExtra(result);
    };
    const groups = new Map<string, Finding[]>();
    for (const f of [...report.findings, ...extra]) {
      if (!groups.has(f.group)) groups.set(f.group, []);
      groups.get(f.group)!.push(f);
    }
    for (const [group, findings] of groups) {
      list.push({ type: "group", key: "g" + group, label: cleanUntrusted(group) });
      for (const [i, f] of findings.entries()) {
        const jump = f.jump;
        const title = cleanUntrusted(f.title), detail = cleanUntrusted(f.detail, 1400);
        list.push({
          type: "item", key: group + "/" + i, cells: [title, detail], title: `${title} · ${detail}`,
          search: [group, f.level, title, detail].join(" "), value: f.level,
          glyph: f.level === "risk" ? "error" : f.level === "ok" ? "ok" : f.level === "review" ? "warn" : undefined,
          open: jump ? (newPane) => {
            if (signal.aborted) return;
            if ("sample" in jump) return void inspect(jump.sample);
            if ("object" in jump) {
              const { context, ...ref } = jump.object;
              openInContext(docView(ref, "describe"), context, { pane, newPane });
            } else openInContext(jump.view, jump.context ?? context, { pane, newPane });
          } : undefined,
        });
      }
    }
    return list;
  }, [report, context, pane, extra, loaded]);

  if (loaded?.request === request && loaded.error) return <EmptyState compact title="Preview unavailable">{loaded.error}</EmptyState>;
  if (!report) return <EmptyState compact><span role="status">Checking {view.mode === "promote" ? "environments" : "dependencies"}…</span></EmptyState>;
  const count = (level: Finding["level"]) => [...report.findings, ...extra].filter((f) => f.level === level).length;
  return (
    <section className="impact" data-mode={view.mode} aria-label={view.mode === "promote" ? "Promotion check" : "Impact preview"}>
      <header className="impact-head t-ui">
        <div className="impact-title t-cell">{cleanUntrusted(report.title)}</div>
        <div className="impact-summary" role="status">
          <span>{cleanUntrusted(report.subtitle)}</span>
          <span className="impact-counts">
            <span data-alert={count("risk") || undefined}>{count("risk")} risk</span>
            <span data-review={count("review") || undefined}>{count("review")} review</span>
            <span>{count("unknown")} unknown</span>
          </span>
        </div>
        {view.mode === "whatif" && view.ref && scalable(view.ref) && (
          <form className="impact-options" onSubmit={(e) => {
            e.preventDefault();
            const replicas = Number(new FormData(e.currentTarget).get("replicas"));
            patchView(pane, "impact", { change: "scale", replicas });
          }}>
            <label>Replicas <input name="replicas" type="number" required min={0} max={2147483647} step={1} defaultValue={view.replicas ?? 0} /></label>
            <button type="submit">Preview scale</button>
            <button type="button" disabled={view.change === "delete"} onClick={() => patchView(pane, "impact", { change: "delete", replicas: undefined })}>Preview deletion</button>
            {view.draftPane && <button type="button" disabled={view.change === "edit"} onClick={() => patchView(pane, "impact", { change: "edit", replicas: undefined })}>Preview draft</button>}
          </form>
        )}
      </header>
      <ListPane pane={pane} focused={focused} name="deploys" rows={rows} empty={<EmptyState compact>No checks available for this selection</EmptyState>} onCurrent={onCurrent} />
      <footer className="impact-detail t-ui" aria-live="polite">
        {current && <><span className="t-cell">{current.cells[0]}</span><span>{current.cells[1]}</span></>}
      </footer>
    </section>
  );
}
