// Port-forward manager (docs/ux.md §13.5): NAME, NAMESPACE, TARGET, LOCAL, REMOTE, STATE, AGE.
// Keys are registry actions (./actions.ts): pf.stop, pf.copyAddress, pf.openBrowser, nav.*, nav.open,
// view.refresh. The row buttons run the same actions after moving the cursor to their row.
import { useVirtualizer } from "@tanstack/react-virtual";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { PaneSlot, type ViewProps } from "../../foundation";
import type { ActionId } from "../../actions";
import type { Forward } from "../../ipc/types";
import { useSettings } from "../../store/settings";
import { ActionHint, actionTitle, EmptyState, Glyph, Icon, keepFocus, runAction, useActionState, type IconName } from "../../ui";
import { cursorIndex, forgetCursor, forwardMeta, setCursor, useForwards, watchForwards } from "./forwards";
import { ageText, forwardHost } from "./ports";
import "./pf.css";

const AGE_TICK_MS = 10_000;

interface RowProps {
  pane: string;
  index: number;
  f: Forward;
  focus: boolean;
  top: number;
  now: number;
  /** tooltips of the row buttons (label + live key), computed once for the list */
  tips: Tips;
}

/** The row buttons: one per action of the cursor row, in the order of the keys' hints. */
const ROW_ACTIONS: readonly { action: ActionId; icon: IconName }[] = [
  { action: "pf.openBrowser", icon: "external" },
  { action: "pf.copyAddress", icon: "copy" },
  { action: "pf.stop", icon: "stop" },
];
type Tips = Readonly<Record<string, string>>;

const Row = memo(function Row({ pane, index, f, focus, top, now, tips }: RowProps) {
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
      onDoubleClick={() => runAction("nav.open", { pane, before: () => setCursor(pane, index) })}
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
      <span className="pf-cell pf-acts" role="cell">
        {/* plain buttons, not ActionButtons: a row must not subscribe to the engine (frontend.md §17) */}
        {ROW_ACTIONS.map(({ action, icon }) => (
          <button
            key={action}
            type="button"
            className="k-abtn"
            tabIndex={-1}
            title={tips[action]}
            aria-label={tips[action]}
            data-action={action}
            onMouseDown={keepFocus}
            onDoubleClick={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              runAction(action, { pane, before: () => setCursor(pane, index) });
            }}
          >
            <Icon name={icon} />
          </button>
        ))}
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

  const open = actionTitle(useActionState("pf.openBrowser", { pane }));
  const copy = actionTitle(useActionState("pf.copyAddress", { pane }));
  const stop = actionTitle(useActionState("pf.stop", { pane }));
  const tips = useMemo<Tips>(() => ({ "pf.openBrowser": open, "pf.copyAddress": copy, "pf.stop": stop }), [open, copy, stop]);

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
        <ActionHint action="pf.start" label="port-forward" /> on a pod, service or workload starts one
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
            return f ? <Row key={f.id} pane={pane} index={item.index} f={f} focus={item.index === cursor} top={item.start} now={now} tips={tips} /> : null;
          })}
        </div>
      </div>
    </div>
  );
}
