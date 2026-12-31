import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useKnownNamespaces } from "../catalog/namespaces";
import {
  ActionButton, actionTip, BarInput, engine, Glyph, keepFocus, LAYERS, openInContext, patchView, runAction,
  setSelection, tip, useCluster, usePaneContext, useScopeLayer, useSettings, type ViewProps,
} from "../foundation";
import type { FaultsView as View, ViewState } from "../types";
import { cleanUntrusted as clean } from "../ui/untrusted";
import { compare, groupByOwner, KIND, KINDS, matching, noPrevious, type GroupMember } from "./fault-model";
import { useBaseline, useFaultSources } from "./fault-sources";
import { setFaultController, type Preview } from "./faults";
import { FaultPreview } from "./FaultPreview";
import "./faults.css";

const levels = ["all", "error", "warn"] as const;
const kinds = ["all", ...KINDS] as const;
const labels = { all: "All", error: "Failing", warn: "Warnings" };

function pick<T extends string>(values: readonly T[], current: string, requested?: string): T {
  return values.find((v) => v === requested) ?? values[(values.findIndex((v) => v === current) + 1) % values.length];
}

function Filter({ draft, change }: { draft: string; change: (value: string) => void }) {
  useScopeLayer(LAYERS.filterInput);
  const ref = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => ref.current?.focus(), []);
  return <BarInput ref={ref} label="FILTER" aria-label="Filter faults" value={draft} onChange={(e) => change(e.target.value)} />;
}

function Access({ context, limited }: { context: string; limited?: readonly string[] | null }) {
  const known = useKnownNamespaces(context);
  const initial = useCluster((s) => s.contexts.find((c) => c.name === context)?.namespace);
  const names = limited ?? [...new Set([...(initial ? [initial] : []), ...known.shown.map((ns) => ns.name)])];
  return (
    <div className="fq-toolbar fq-warning">
      <span>Limited access{limited && ` · ${limited.length} namespace${limited.length === 1 ? "" : "s"} in scope`}</span>
      <ActionButton action="namespace.pick" label="Choose namespace" showKeys />
      {!names.length && <span className="t-ui">Type a namespace you can access in the picker.</span>}
      {names.slice(0, 4).map((ns) => <ActionButton key={ns} action="namespace.pick" label={clean(ns)} args={[ns]} />)}
    </div>
  );
}

function FaultList({ pane, rows, index, focused, filtering, grouped, select, empty }: {
  pane: string; rows: GroupMember[]; index: number; focused: boolean; filtering: boolean; grouped: boolean;
  select: (row: GroupMember) => void; empty: string;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const height = useSettings((s) => s.rowHeight) + (grouped ? 42 : 22);
  const virtualizer = useVirtualizer({
    count: rows.length, getScrollElement: () => scroll.current, estimateSize: () => height, overscan: 6,
    rangeExtractor: (range) => {
      const out = defaultRangeExtractor(range);
      if (index >= 0 && !out.includes(index)) out.push(index);
      return out;
    },
  });
  useLayoutEffect(() => virtualizer.measure(), [height, virtualizer]);
  useLayoutEffect(() => {
    if (index >= 0 && focused) virtualizer.scrollToIndex(index, { align: "auto" });
  }, [index, focused, virtualizer, height]);
  useEffect(() => {
    if (!focused || filtering) return;
    const active = document.activeElement;
    if (!active || active === document.body || active.closest(".pane")) scroll.current?.focus({ preventScroll: true });
  }, [focused, filtering]);
  const rowId = (uid: string) => `fault-${pane}-${uid}`;
  return (
    <div className="fq-scroll" role="listbox" ref={scroll} tabIndex={-1} aria-label="Affected objects"
      aria-activedescendant={index < 0 ? undefined : rowId(rows[index].entry.ref.uid)}>
      {!rows.length && <div className="fq-empty t-body">{empty}</div>}
      <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
        {virtualizer.getVirtualItems().map((v) => {
          const row = rows[v.index];
          const { reading, ref, resource, change, stale } = row.entry;
          const selected = index === v.index;
          const state = reading.state === "none" ? "unknown" : reading.state;
          return (
            <div key={ref.uid} role="option" id={rowId(ref.uid)} aria-selected={selected} aria-posinset={v.index + 1} aria-setsize={rows.length}
              className="fq-row row" data-focus={selected || undefined} data-tint={state}
              style={{ top: v.start, height: v.size }} onMouseDown={keepFocus}
              onClick={() => { select(row); scroll.current?.focus({ preventScroll: true }); }}
              onDoubleClick={() => runAction("nav.open", { pane })}>
              {grouped && <div className="fq-owner t-ui">
                <span>{clean(row.owner)}</span>
                {row.affected > 1 ? (
                  <button type="button" tabIndex={-1} aria-expanded={!row.folded} {...actionTip("faults.expand", row.folded ? "Expand group" : "Collapse group")}
                    onClick={(e) => { e.stopPropagation(); runAction("faults.expand", { pane, args: [row.entry.ref.uid] }); }}
                    onDoubleClick={(e) => e.stopPropagation()}>
                    {row.affected} affected · {row.folded ? "expand" : "collapse"}
                  </button>
                ) : <span>1 affected</span>}
              </div>}
              <div className="fq-row-body">
                <Glyph state={state} />
                <div className="fq-name">
                  <span className="t-cell" {...tip(clean(ref.name))}>{clean(ref.name)}</span>
                  <span className="fq-meta t-ui">{KIND[resource]} · {clean(ref.namespace)}</span>
                </div>
                <div className="fq-reason">
                  <span className="t-cell status-word" data-state={state}>{clean(reading.word)}</span>
                  <span className="fq-meta t-ui num">{stale ? "Stale" : change ? `${change} · ` : ""}
                    {!stale && (reading.restarts === null ? `${clean(reading.ready ?? "—")} ready` : `${reading.restarts} restarts`)}
                  </span>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Queue({ pane, view, context, focused, visible }: ViewProps<"faults"> & { context: string }) {
  const { namespace, level, resource, grouped = false, query = "", cursorUid } = view;
  const data = useFaultSources(pane, context, namespace, visible, grouped);
  const { baseline, save } = useBaseline(data.scope);
  const [compareOn, setCompareOn] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [mode, setMode] = useState<Preview>("why");
  const [inspect, setInspect] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const comparing = compareOn && !!baseline;
  const filter = draft ?? query;
  const results = useMemo(() => compare(data.items, comparing ? baseline : undefined), [data.items, comparing, baseline]);
  const { counts, kinds: byKind, shown } = useMemo(() => matching(results.rows, { level, resource }, filter), [results.rows, level, resource, filter]);
  const rows = useMemo<GroupMember[]>(() => grouped ? groupByOwner(shown, data.replicas ?? [], expanded, cursorUid)
    : shown.map((entry) => ({ entry, key: entry.ref.uid, owner: "", affected: 1, folded: false })), [grouped, shown, data.replicas, expanded, cursorUid]);
  const index = draft === null && cursorUid ? rows.findIndex((row) => row.entry.ref.uid === cursorUid) : rows.length ? 0 : -1;
  const current = rows[index];
  const selected = current?.entry;
  const selectedUid = selected?.ref.uid;
  const canPreview = !selected ? "choose a listed object" : selected.stale ? "waiting for live data" : true;
  const canOpen = mode === "previous" && selected && noPrevious(selected) ? "no previous pod run recorded" : canPreview;
  const canExpand = grouped && current?.affected > 1;
  const canClear = mode !== "why" || !!query || !!resource || comparing;
  const patch = (value: Partial<View>) => patchView(pane, "faults", value);
  const select = (row: GroupMember) => {
    if (!row) return;
    patch({ cursorUid: row.entry.ref.uid, ...(draft === null ? {} : { query: draft }) });
    setDraft(null);
  };
  // Anchor the very first row too. A re-sort or replacement can never move a
  // pending Enter to another UID without an explicit cursor or filter change.
  useEffect(() => {
    if (!cursorUid && selectedUid && draft === null && !data.loading) patchView(pane, "faults", { cursorUid: selectedUid });
  }, [cursorUid, selectedUid, pane, draft, data.loading]);
  useEffect(() => {
    if (!focused) setDraft(null);
  }, [focused]);
  useLayoutEffect(() => {
    setSelection(pane, { focused: selected && !selected.stale ? selected.ref : null, marked: [] });
  }, [pane, selected]);
  useLayoutEffect(() => () => setSelection(pane, null), [pane]);
  useLayoutEffect(() => setFaultController(pane, {
    canOpen, canPreview, canClear, canExpand, canCapture: data.live, hasBaseline: !!baseline,
    move(delta) {
      const from = index === -1 && delta < 0 ? rows.length : index;
      select(rows[Math.max(0, Math.min(rows.length - 1, from + delta))]);
    },
    open(newPane) {
      if (!selected || canOpen !== true) return;
      const ref = selected.ref;
      const next: ViewState = mode === "why" ? { kind: "why", ref }
        : mode === "timeline" ? { kind: "timeline", ref, sinceMinutes: 60 }
        : { kind: "logs", target: { by: "object", ref }, container: "*", since: "tail", previous: mode === "previous", wrap: true, timestamps: true, filterLines: false };
      openInContext(next, context, { pane, newPane, follow: false });
    },
    preview(value) { setInspect(true); setMode(value); },
    inspect() { setInspect(!inspect); setMode("why"); },
    refresh() { data.refresh(); setRefresh((n) => n + 1); },
    filter(action) {
      if (action === "open") setDraft(query);
      if (action === "cancel") setDraft(null);
      if (action === "clearText") setDraft("");
      if (action === "apply") {
        patch({ query: draft?.trim() || undefined, cursorUid: selectedUid });
        setDraft(null);
      }
      if (action === "clear") {
        if (mode !== "why") setMode("why");
        else if (query || resource) patch({ query: undefined, resource: undefined, cursorUid: selectedUid });
        else if (comparing) { setCompareOn(false); patch({ cursorUid: undefined }); }
      }
    },
    group() { patch({ grouped: !grouped }); },
    expand(uid) {
      const row = uid ? rows.find((r) => r.entry.ref.uid === uid) : current;
      if (!row || row.affected < 2) return;
      if (uid) select(row);
      const next = new Set(expanded);
      if (next.has(row.key)) next.delete(row.key);
      else next.add(row.key);
      setExpanded(next);
    },
    level(value) { patch({ level: pick(levels, level, value), cursorUid: undefined }); },
    kind(value) {
      const choice = pick(kinds, resource ?? "all", value);
      patch({ resource: choice === "all" ? undefined : choice, cursorUid: undefined });
    },
    capture() {
      if (!data.live) return;
      save(data.items);
      setCompareOn(true);
      patch({ level: "all", resource: undefined, query: undefined, cursorUid: undefined });
    },
    changes() {
      setCompareOn(!comparing);
      patch({ level: "all", resource: undefined, query: undefined, cursorUid: undefined });
    },
  }));
  useLayoutEffect(() => engine.invalidate(), [canOpen, canPreview, canClear, canExpand, data.live, baseline, focused]);

  const unavailable = data.unavailable.size === KINDS.length;
  const count = (n: number) => unavailable ? "—" : n;
  const hasLostSelection = draft === null && !!cursorUid && !data.loading && !selected;
  const split = inspect && !unavailable && (!!selected || hasLostSelection);
  const empty = data.loading ? "Loading workloads…" : unavailable ? "Fault counts unavailable for this scope." : !data.live ? "No matches in currently available data."
    : query || level !== "all" || resource || draft !== null ? "No objects match these filters." : "No faults in this scope.";
  return (
    <div className="fq" data-focused={focused || undefined}>
      <div className="fq-toolbar fq-mainbar">
        {levels.map((l) => <ActionButton key={l} action="faults.level" args={[l]} active={l === level} label={`${labels[l]} ${count(counts[l])}`}>
          {l !== "all" && <Glyph state={l} />}<span className="t-ui">{labels[l]} {count(counts[l])}</span>
        </ActionButton>)}
        <ActionButton action="faults.group" label="Group by owner" active={grouped} showKeys />
        {grouped && <ActionButton action="faults.expand" label={current?.folded ? "Expand" : "Collapse"} showKeys />}
        <ActionButton action="faults.inspect" label="Preview" active={inspect} showKeys />
        <ActionButton action="faults.snapshot" label={baseline ? "Reset baseline" : "Capture baseline"} showKeys />
        {baseline && <ActionButton action="faults.changes" active={comparing} label={`Since ${new Date(baseline.at).toLocaleTimeString()}`} showKeys />}
      </div>
      {(data.limited || data.denied) && <Access context={context} limited={data.limited} />}
      {!data.live && <div className="fq-warning t-ui" {...tip(clean(data.details))}>{data.loading ? "Loading" : unavailable ? "Unavailable" : "Partial"} · {data.message}
        {data.confirmedAt && ` · Last complete snapshot ${new Date(data.confirmedAt).toLocaleTimeString()}`}{comparing && " · gaps unknown"}</div>}
      {grouped && !data.replicas && <div className="fq-warning t-ui">ReplicaSets {data.rsState} · showing immediate owners</div>}
      <div className="fq-layout" data-inspect={split || undefined}>
        <div className="fq-list">
          <div className="fq-toolbar">
            {kinds.map((kind) => <ActionButton key={kind} action="faults.kind" args={[kind]} active={kind === (resource ?? "all")}
              label={`${kind === "all" ? "All kinds" : KIND[kind] + "s"} ${kind !== "all" && data.unavailable.has(kind) ? "—" : count(byKind[kind])}`} />)}
          </div>
          {draft !== null && focused && <Filter draft={draft} change={setDraft} />}
          {query && draft === null && <div className="fq-toolbar"><ActionButton action="filter.open" label={clean(query)} showLabel /><ActionButton action="filter.clear" label={mode === "why" ? "Clear filters" : "Back to Why"} showKeys /></div>}
          <FaultList {...{ pane, rows, index, focused, grouped, select, empty }} filtering={draft !== null} />
          <div className="fq-toolbar fq-footer fq-meta t-ui">
            {unavailable ? "Unknown" : `${shown.length} of ${counts.all} ${comparing ? "tracked" : "affected"} objects`}{grouped && ` · ${new Set(rows.map((r) => r.key)).size} groups`}
            {comparing && results.unknown > 0 && ` · ${results.unknown} no longer listed, outcome unknown`}
            {!inspect && <ActionButton action="nav.open" label="Open diagnosis" showKeys />}
          </div>
        </div>
        {split && (selected && visible && !selected.stale
          ? <FaultPreview key={JSON.stringify([selectedUid, selected.reading, mode, refresh])} context={context} item={selected} mode={mode} />
          : <div className="fq-empty t-body">{selected?.stale ? "Preview paused until this object is live." : hasLostSelection
            ? "The selected object is no longer listed. Choose another row to continue." : empty}</div>)}
      </div>
    </div>
  );
}

export default function FaultsView(props: ViewProps<"faults">) {
  const context = usePaneContext(props.pane);
  return <Queue key={JSON.stringify([context, props.view.namespace])} {...props} context={context} />;
}
