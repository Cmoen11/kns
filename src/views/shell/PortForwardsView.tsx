// Port-forward manager (docs/ux.md §13.5): NAME, NAMESPACE, TARGET, LOCAL, REMOTE, STATE, AGE.
// Keys are registry actions (./actions.ts): pf.stop, pf.copyAddress, nav.*, nav.open, view.refresh.
import { useVirtualizer } from "@tanstack/react-virtual";
import { memo, useEffect, useRef, useState } from "react";
import { engine, PaneSlot, type ViewProps } from "../../foundation";
import type { Forward } from "../../ipc/types";
import { useSettings } from "../../store/settings";
import { EmptyState, Glyph, Keys } from "../../ui";
import { cursorIndex, forgetCursor, forwardMeta, openExternal, setCursor, useForwards, watchForwards } from "./forwards";
import { ageText, forwardHost, forwardUrl } from "./ports";
import "./pf.css";

const AGE_TICK_MS = 10_000;

interface RowProps {
  pane: string;
  index: number;
  f: Forward;
  focus: boolean;
  top: number;
  now: number;
}

const Row = memo(function Row({ pane, index, f, focus, top, now }: RowProps) {
  const m = forwardMeta(f.id);
  const broken = f.status === "error";
  return (
    <div
      className="pf-row t-cell"
      role="row"
      aria-selected={focus}
      data-focus={focus || undefined}
      style={{ transform: `translateY(${top}px)` }}
      onMouseDown={() => setCursor(pane, index)}
      onDoubleClick={() => engine.run("nav.open", { source: "pointer" })}
    >
      <span className="pf-cell pf-name truncate" role="cell">{f.pod}</span>
      <span className="pf-cell truncate" role="cell">{f.namespace}</span>
      <span className="pf-cell truncate" role="cell">{m?.origin ?? `pod/${f.pod}`}</span>
      <span className="pf-cell truncate" role="cell">{forwardHost(f)}</span>
      <span className="pf-cell num" role="cell">{f.remotePort}</span>
      <span className="pf-cell pf-state truncate" role="cell" title={broken ? f.message : undefined}>
        <Glyph state={broken ? "warn" : "ok"} />
        <span className={broken ? "status-word pf-broken" : "status-word"}>{broken ? "Error" : "Active"}</span>
      </span>
      <span className="pf-cell pf-age muted num" role="cell">{m ? ageText(now - m.at) : ""}</span>
      <span className="pf-cell pf-open" role="cell">
        {/* pointer-only: the keymap has no action for "open in browser" yet */}
        <button type="button" className="t-ui" tabIndex={-1} title={forwardUrl(f)} onClick={() => void openExternal(forwardUrl(f))}>
          open
        </button>
      </span>
    </div>
  );
});

export default function PortForwardsView({ pane, focused, visible }: ViewProps<"portforwards">) {
  const list = useForwards((s) => s.list);
  const loaded = useForwards((s) => s.loaded);
  const error = useForwards((s) => s.error);
  const cursor = useForwards((s) => cursorIndex(s, pane));
  const rowHeight = useSettings((s) => s.rowHeight);
  const scroller = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(() => Date.now());

  // polled only while this pane is on screen
  useEffect(() => (visible ? watchForwards() : undefined), [visible]);
  useEffect(() => {
    if (!visible) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), AGE_TICK_MS);
    return () => clearInterval(t);
  }, [visible]);
  useEffect(() => () => forgetCursor(pane), [pane]);

  const virtual = useVirtualizer({
    count: list.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => rowHeight,
    overscan: 8,
  });
  useEffect(() => {
    virtual.measure();
  }, [rowHeight, virtual]);
  useEffect(() => {
    if (cursor >= 0) virtual.scrollToIndex(cursor, { align: "auto" });
  }, [cursor, virtual]);

  if (!loaded) return <EmptyState compact>syncing</EmptyState>;
  if (list.length === 0) {
    if (error) return <EmptyState compact>Could not list port-forwards: {error}</EmptyState>;
    return (
      <EmptyState title="No port-forwards">
        <Keys action="pf.start" /> on a pod, service or workload starts one
      </EmptyState>
    );
  }

  return (
    <div className="pf-view" role="table" aria-label="Port-forwards" aria-rowcount={list.length} data-pane-focused={focused || undefined}>
      <PaneSlot name="count">{list.length}</PaneSlot>
      <div className="pf-head t-colhead" role="row">
        <span role="columnheader">Name</span>
        <span role="columnheader">Namespace</span>
        <span role="columnheader">Target</span>
        <span role="columnheader">Local</span>
        <span role="columnheader" className="num">Remote</span>
        <span role="columnheader">State</span>
        <span role="columnheader" className="num">Age</span>
        <span role="columnheader" aria-hidden="true" />
      </div>
      {error && <div className="pf-error t-ui" role="status">listing failed: {error}</div>}
      <div className="pf-scroll" ref={scroller}>
        <div className="pf-rows" style={{ height: virtual.getTotalSize() }}>
          {virtual.getVirtualItems().map((item) => {
            const f = list[item.index];
            return f ? <Row key={f.id} pane={pane} index={item.index} f={f} focus={item.index === cursor} top={item.start} now={now} /> : null;
          })}
        </div>
      </div>
    </div>
  );
}
