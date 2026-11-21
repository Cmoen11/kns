// The virtualized grid shared by resource tables and the containers view (docs/ux.md §11.2,
// §11.3, §12). Rows are fixed height and absolutely positioned; the column header is sticky
// inside the same scroller, so it follows horizontal scroll (wide mode) for free.
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { engine, PaneSlot, setSelection } from "../foundation";
import { useSettings } from "../store/settings";
import { EmptyState, FilterChip, Keys } from "../ui";
import { ColumnMenu } from "./ColumnMenu";
import { FilterBar } from "./FilterBar";
import { chipOf } from "./filter";
import { Header } from "./Header";
import { HEADER_H, type GridSource, type TableModel } from "./model";
import { usePrefs } from "./prefs";
import { attachModel, detachModel } from "./registry";
import { TableRow } from "./Row";
import "./table.css";

const OVERSCAN = 10;
/** §11.10: the full empty state needs 320×240; smaller panes get the text line only */
const EMPTY_MIN_W = 320;
const EMPTY_MIN_H = 240;

export interface GridProps {
  model: TableModel;
  source: GridSource;
  focused: boolean;
  visible: boolean;
}

function rowIndexOf(target: EventTarget | null): number {
  const el = target instanceof Element ? target.closest("[data-index]") : null;
  return el ? Number(el.getAttribute("data-index")) : -1;
}

export function Grid({ model, source, focused, visible }: GridProps) {
  useSyncExternalStore(model.subscribe, model.getVersion);
  const prefs = usePrefs(source.prefsKey);
  const rowH = useSettings((s) => s.rowHeight);
  const scroller = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [now, setNow] = useState(() => Date.now());

  model.rowH = rowH;
  model.viewH = Math.max(0, size.h - HEADER_H);
  const d = model.derive(source, prefs, size.w, now);
  const { order, fit } = d;

  // one ResizeObserver per pane, coalesced per frame (§12.1)
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    model.el = el;
    setSize({ w: el.clientWidth, h: el.clientHeight });
    let frame = 0;
    const ro = new ResizeObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        setSize((s) => (s.w === el.clientWidth && s.h === el.clientHeight ? s : { w: el.clientWidth, h: el.clientHeight }));
      });
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (frame) cancelAnimationFrame(frame);
      model.el = null;
    };
  }, [model]);

  useEffect(() => {
    attachModel(source.pane, model);
    return () => {
      detachModel(source.pane, model);
      setSelection(source.pane, null);
      model.dispose();
    };
  }, [model, source.pane]);

  // ages tick on a coarse shared clock: 1s while a row still shows seconds, else 30s
  const period = model.tickMs();
  useEffect(() => {
    if (!visible) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), period);
    return () => clearInterval(t);
  }, [period, visible]);

  const rangeExtractor = useCallback(
    (range: Range) => {
      const out = defaultRangeExtractor(range);
      // the cursor row stays mounted (§12.1)
      const c = model.cursorIndex;
      if (c >= 0 && c < range.count && out.length > 0) {
        if (c < out[0]) out.unshift(c);
        else if (c > out[out.length - 1]) out.push(c);
      }
      return out;
    },
    [model],
  );
  const estimateSize = useCallback(() => rowH, [rowH]);
  const virt = useVirtualizer({
    count: order.length,
    getScrollElement: () => scroller.current,
    estimateSize,
    overscan: OVERSCAN,
    scrollMargin: HEADER_H,
    rangeExtractor,
  });

  // anchoring (§12.3): rows that came or went above the anchor shift the scroll offset by the same
  // amount in the same frame, so the cursor row keeps its place on screen
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (model.pendingScroll !== 0) {
      el.scrollTop += model.pendingScroll;
      model.pendingScroll = 0;
      model.scrollTop = el.scrollTop;
    }
    if (model.ensureCursor) {
      model.ensureCursor = false;
      model.ensureVisible(model.cursorIndex);
    }
  });

  const cursorRow = d.cursor ? d.rows.get(d.cursor) : undefined;
  useEffect(() => model.publish(), [model, d.cursor, cursorRow?.name, cursorRow?.namespace, model.marksVersion, order]);

  // predicates of the hint row (`when`, `enabled`) read this state
  const hasRow = d.cursor !== null;
  const chips = source.filters.length + (source.faultsOnly ? 1 : 0);
  useEffect(() => engine.invalidate(), [hasRow, chips, model.filter.open]);

  const onClick = (e: ReactMouseEvent) => {
    const i = rowIndexOf(e.target);
    if (i < 0) return;
    model.setCursorIndex(i);
    if (e.ctrlKey || e.metaKey) void model.open("drill", e.shiftKey ? "down" : "right");
  };
  const onDoubleClick = (e: ReactMouseEvent) => {
    if (rowIndexOf(e.target) >= 0 && !(e.ctrlKey || e.metaKey)) void model.open("drill", null);
  };
  const onAuxClick = (e: ReactMouseEvent) => {
    const i = rowIndexOf(e.target);
    if (e.button !== 1 || i < 0) return;
    model.setCursorIndex(i);
    void model.open("drill", "right");
  };

  const compact = size.w < EMPTY_MIN_W || size.h < EMPTY_MIN_H;
  const filtered = chips > 0 || model.filter.open;
  let empty: ReactNode = null;
  if (order.length === 0) {
    if (source.state === "forbidden") {
      empty = (
        <EmptyState compact={compact} title="Forbidden">
          {source.message || `You may not list ${source.resource} here.`}
        </EmptyState>
      );
    } else if (source.state === "error") {
      empty = (
        <EmptyState compact={compact} title="Watch failed">
          {source.message || "The watch could not start."} <Keys action="view.refresh" /> retries
        </EmptyState>
      );
    } else if (!source.synced) {
      // never "no resources" before the first snapshot (§11.10)
      empty = <div className="tbl-syncing t-cell">syncing</div>;
    } else if (filtered) {
      empty = (
        <EmptyState compact={compact} title="No matches">
          {d.total} {source.resource} hidden by the filter. <Keys action="filter.clear" /> removes the last chip
        </EmptyState>
      );
    } else {
      empty = (
        <EmptyState compact={compact} title={`No ${source.resource}`}>
          {source.emptyHint === "namespace" ? (
            <>
              Nothing in this namespace. <Keys action="namespace.all" /> shows all namespaces
            </>
          ) : (
            "Nothing here yet."
          )}
        </EmptyState>
      );
    }
  }

  const items = virt.getVirtualItems();
  const firstAppended = d.unsorted > 0 ? order.length - d.unsorted : -1;
  const width = Math.max(fit.total, size.w);
  const marks = model.marks;
  // marks on rows the filter hides are kept but not counted (the same rule as the selection store)
  const markedCount = marks.size > 0 ? model.markedRefs().length : 0;

  return (
    <div className="tbl" data-focused={focused || undefined} data-rows={rowH}>
      <PaneSlot name="chips">
        {model.filter.open ? (
          <FilterBar model={model} filters={source.filters} />
        ) : (
          <>
            {source.filters.map((f, i) => {
              const c = chipOf(f);
              return <FilterChip key={`${c.mode}:${c.value}`} mode={c.mode} value={c.value} onRemove={() => model.removeChip(i)} />;
            })}
            {source.faultsOnly && <FilterChip mode={source.resource === "events" ? "WARNING" : "FAULTS"} onRemove={() => source.setFaults(false)} />}
          </>
        )}
      </PaneSlot>
      <PaneSlot name="labels">
        {d.unsorted > 0 && <span className="tbl-label">UNSORTED {d.unsorted}</span>}
        {source.wide && <span className="tbl-label">WIDE</span>}
      </PaneSlot>
      <PaneSlot name="count">{markedCount > 0 ? `${markedCount} marked` : source.synced ? `${order.length}/${d.total}` : ""}</PaneSlot>

      <div
        className="tbl-scroll"
        ref={scroller}
        role="grid"
        aria-rowcount={order.length + 1}
        aria-multiselectable={source.marks}
        onScroll={(e) => {
          model.scrollTop = e.currentTarget.scrollTop;
        }}
      >
        {fit.cols.length > 0 && <Header model={model} cols={fit.cols} sort={d.sort} selected={model.selectedCol} width={width} />}
        {empty ? (
          <div className="tbl-empty">{empty}</div>
        ) : (
          <div className="tbl-body" style={{ height: order.length * rowH, width }} onClick={onClick} onDoubleClick={onDoubleClick} onAuxClick={onAuxClick}>
            {items.map((it) => {
              const uid = order[it.index];
              const row = uid === undefined ? undefined : d.rows.get(uid);
              if (!row) return null;
              return (
                <TableRow
                  key={uid}
                  row={row}
                  cols={fit.cols}
                  ctx={d.ctx}
                  matcher={d.matcher}
                  index={it.index}
                  top={it.index * rowH}
                  width={width}
                  cursor={uid === d.cursor}
                  marked={marks.has(uid)}
                  held={uid === d.held}
                  stale={source.stale}
                  appended={it.index === firstAppended}
                  delta={model.deltaOf(uid)}
                />
              );
            })}
          </div>
        )}
      </div>
      {model.columnsOpen && <ColumnMenu model={model} display={d} prefs={prefs} />}
    </div>
  );
}
