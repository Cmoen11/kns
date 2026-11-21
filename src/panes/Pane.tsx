// One pane: header (§11.1) + the registered view for its current history entry. Memoized on
// primitives, so resizing, focusing another pane or data in another pane never re-renders it.
import { Component, Fragment, memo, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import { useEngineValue } from "../keys";
import { focusPane, navEpoch, openView, usePaneView, useWorkspace } from "../store/layout";
import { leafIds } from "../store/layout-tree";
import { usePaneStatus, type PaneWatch } from "../store/pane-status";
import type { PaneId, ViewState } from "../types";
import { EmptyState, Nodelinje, type NodelinjeState } from "../ui";
import { crumbsOf, subscribeViews, viewComponent, viewRegistryVersion, type Crumb } from "../views/registry";
import { PaneSlotContext, type PaneSlots } from "./slots";

const WATCH: Record<PaneWatch, { glyph: NodelinjeState; word: string }> = {
  live: { glyph: "live", word: "live" },
  syncing: { glyph: "reconnecting", word: "syncing" },
  reconnecting: { glyph: "reconnecting", word: "reconnecting" },
  stale: { glyph: "stale", word: "paused" },
  forbidden: { glyph: "stale", word: "forbidden" },
  error: { glyph: "stale", word: "error" },
};

/** A crashing view shows its error in the pane; the rest of the window keeps working. */
class ViewBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (this.state.error) return <EmptyState compact>This view failed: {this.state.error.message}</EmptyState>;
    return this.props.children;
  }
}

function Missing({ view }: { view: ViewState }) {
  return <EmptyState compact>No view is registered for "{view.kind}".</EmptyState>;
}

interface HeaderProps {
  id: PaneId;
  index: number;
  view: ViewState;
  zoomed: boolean;
  setChips: (el: HTMLElement | null) => void;
  setLabels: (el: HTMLElement | null) => void;
  setCount: (el: HTMLElement | null) => void;
}

const PaneHeader = memo(function PaneHeader({ id, index, view, zoomed, setChips, setLabels, setCount }: HeaderProps) {
  // the pane number shows only in PANE mode (§11.1)
  const leader = useEngineValue((e) => e.snapshot().leader);
  const link = useWorkspace((ws) => ws?.panes[id]?.link);
  const sourceIndex = useWorkspace((ws) => (ws && link?.source ? leafIds(ws.root).indexOf(link.source) + 1 : 0));
  const status = usePaneStatus(id);
  const crumbs = crumbsOf(view);
  const open = (c: Crumb, e: MouseEvent) => {
    if (!c.view) return;
    const beside = e.ctrlKey || e.metaKey ? (e.shiftKey ? "down" : "right") : null;
    openView(c.view, { pane: id, newPane: beside });
  };
  const watch = status.watch ? WATCH[status.watch] : null;
  return (
    <header className="pane-header">
      {leader && <span className="pane-index t-ui">{index}</span>}
      <nav className="pane-crumbs t-crumb" aria-label="Breadcrumbs">
        {crumbs.map((c, i) => (
          <Fragment key={i}>
            {i > 0 && <span className="pane-crumb-sep" aria-hidden="true">/</span>}
            {c.view ? (
              <button type="button" className="pane-crumb" tabIndex={-1} onClick={(e) => open(c, e)}>
                {c.label}
              </button>
            ) : (
              <span className="pane-crumb">{c.label}</span>
            )}
          </Fragment>
        ))}
      </nav>
      <span className="pane-slot pane-chips" ref={setChips} />
      <span className="pane-fill" />
      {zoomed && <span className="pane-tag t-label">ZOOM</span>}
      {sourceIndex > 0 && link && (
        <span className="pane-link">
          <span className="t-ui">← {sourceIndex}</span>
          {link.follow && <span className="pane-tag t-label">FOLLOW</span>}
        </span>
      )}
      <span className="pane-slot pane-labels t-label" ref={setLabels} />
      <span className="pane-slot pane-count t-ui" ref={setCount} />
      {watch && (
        <span className="pane-watch" title={status.message ? `${watch.word}: ${status.message}` : watch.word}>
          <Nodelinje state={watch.glyph} />
          <span className="sr-only">{watch.word}</span>
        </span>
      )}
    </header>
  );
});

export interface PaneProps {
  id: PaneId;
  /** 1-based pane number */
  index: number;
  focused: boolean;
  /** false while folded away or zoomed out */
  visible: boolean;
  zoomed: boolean;
}

export const Pane = memo(function Pane({ id, index, focused, visible, zoomed }: PaneProps) {
  const view = usePaneView(id);
  useSyncExternalStore(subscribeViews, viewRegistryVersion);
  const el = useRef<HTMLElement>(null);
  const [chips, setChips] = useState<HTMLElement | null>(null);
  const [labels, setLabels] = useState<HTMLElement | null>(null);
  const [count, setCount] = useState<HTMLElement | null>(null);
  const slots = useMemo<PaneSlots>(() => ({ chips, labels, count }), [chips, labels, count]);

  // DOM focus follows pane focus, unless a view, input or dialog already holds it. Child effects
  // run first, so a view that focuses its own element (terminal, editor) wins.
  useEffect(() => {
    const node = el.current;
    if (!focused || !visible || !node) return;
    const a = document.activeElement;
    if (node.contains(a)) return;
    if (!a || a === document.body || a.closest(".pane")) node.focus({ preventScroll: true });
  }, [focused, visible]);

  if (!view) return null;
  const View = viewComponent(view.kind);
  const label = crumbsOf(view).map((c) => c.label).join(" / ");
  return (
    <section
      ref={el}
      className="pane"
      role="region"
      aria-label={`Pane ${index}: ${label}`}
      tabIndex={-1}
      data-focused={focused || undefined}
      onPointerDownCapture={focused ? undefined : () => focusPane(id)}
    >
      <PaneHeader id={id} index={index} view={view} zoomed={zoomed} setChips={setChips} setLabels={setLabels} setCount={setCount} />
      <div className="pane-body">
        <PaneSlotContext.Provider value={slots}>
          {/* remounted per history move (push, back, forward), not per edit of the entry */}
          <ViewBoundary key={`${view.kind}:${navEpoch(id)}`}>
            <Suspense fallback={null}>
              {View ? <View pane={id} view={view} focused={focused} visible={visible} /> : <Missing view={view} />}
            </Suspense>
          </ViewBoundary>
        </PaneSlotContext.Provider>
      </div>
    </section>
  );
});
