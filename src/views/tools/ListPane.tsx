// The list behind every tool view (docs/ux.md §11.10): virtualized 20px rows in sections, one
// cursor, `/` filter. Keys arrive as registry actions through the pane's controller; this
// component has no key handling of its own.
import { memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { LAYERS, PaneSlot, engine, useScopeLayer } from "../../foundation";
import { useSettings } from "../../store/settings";
import type { PaneId } from "../../types";
import { BarInput, EmptyState, FilterChip, Glyph, KeyChip } from "../../ui";
import { setController, type ListController } from "./controllers";
import { countItems, cursorIndex, filterRows, moveCursor, nearestItem, type ItemRow, type ListRow } from "./list-model";
import "./tools.css";

export interface ListPaneProps {
  pane: PaneId;
  focused: boolean;
  /** selects the column layout in tools.css */
  name: "home" | "aliases" | "messages" | "settings";
  rows: readonly ListRow[];
  /** column labels (aliases) */
  head?: readonly string[];
  /** shown instead of the list when there are no rows at all */
  empty: ReactNode;
  /** told when the cursor row or the filter input state changes */
  onCurrent?: (row: ItemRow | undefined, filtering: boolean) => void;
  /** the row the cursor starts on (`:keys` opens settings on the keymap section) */
  initialKey?: string;
}

const Row = memo(function Row({ row, index, top, focus }: { row: ListRow; index: number; top: number; focus: boolean }) {
  if (row.type === "group") {
    return (
      <div className="tl-row tl-group t-label" style={{ top }} data-index={index} role="presentation">
        {row.label}
      </div>
    );
  }
  return (
    <div className="tl-row row t-cell" style={{ top }} data-index={index} data-focus={focus || undefined} role="option" aria-selected={focus} title={row.title}>
      {row.glyph && <Glyph state={row.glyph} />}
      {row.cells.map((c, i) => (
        <span key={i} className={i === 0 ? "tl-cell" : "tl-cell muted"}>
          {c}
        </span>
      ))}
      {row.keys?.map((b, i) => <KeyChip key={i} binding={b as string[]} />)}
      {row.value !== undefined && <span className="tl-value">{row.value}</span>}
    </div>
  );
});

function FilterBar({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  // the input owns its keys through this layer: Enter applies, Esc cancels (filter.apply / filter.cancel)
  useScopeLayer(LAYERS.filterInput);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return <BarInput ref={ref} label="FILTER" value={value} onChange={(e) => onChange(e.target.value)} aria-label="Filter" />;
}

export function ListPane({ pane, focused, name, rows, head, empty, onCurrent, initialKey }: ListPaneProps) {
  const rowHeight = useSettings((s) => s.rowHeight);
  const [filter, setFilter] = useState("");
  const [filtering, setFiltering] = useState(false);
  const [cursorKey, setCursorKey] = useState<string | null>(initialKey ?? null);
  const scroll = useRef<HTMLDivElement>(null);
  const beforeFilter = useRef("");

  const shown = useMemo(() => filterRows(rows, filter), [rows, filter]);
  const index = useMemo(() => cursorIndex(shown, cursorKey), [shown, cursorKey]);
  const current = index >= 0 ? (shown[index] as ItemRow) : undefined;

  const virtualizer = useVirtualizer({
    count: shown.length,
    getScrollElement: () => scroll.current,
    estimateSize: () => rowHeight,
    overscan: 8,
  });
  useEffect(() => virtualizer.measure(), [rowHeight, virtualizer]);
  // a list opened on a given row (`:keys`) shows it, with its section label when that fits
  useEffect(() => {
    const i = initialKey ? shown.findIndex((r) => r.key === initialKey) : -1;
    if (i >= 0) virtualizer.scrollToIndex(Math.max(0, i - 1), { align: "start" });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // the handlers below run from actions, long after render: they read the latest state from here
  const live = useRef({ shown, index, current, filtering, filter });
  live.current = { shown, index, current, filtering, filter };

  const goTo = useCallback(
    (i: number) => {
      const row = live.current.shown[i];
      if (!row || row.type !== "item") return;
      setCursorKey(row.key);
      // a second key can arrive before the next render: keep the handlers' view of the cursor current
      live.current = { ...live.current, index: i, current: row };
      // keep the section label in view when the cursor reaches the first row under it
      const target = i > 0 && live.current.shown[i - 1].type === "group" ? i - 1 : i;
      virtualizer.scrollToIndex(target, { align: "auto" });
      if (target !== i) virtualizer.scrollToIndex(i, { align: "auto" });
    },
    [virtualizer],
  );

  useEffect(() => {
    const closeFilter = () => {
      setFiltering(false);
      // the input is gone: give focus back to the list so the pane keeps it
      scroll.current?.focus();
    };
    const c: ListController = {
      move: (delta) => goTo(moveCursor(live.current.shown, live.current.index, delta)),
      page: (dir) => {
        const page = Math.max(1, Math.floor((scroll.current?.clientHeight ?? rowHeight) / rowHeight) - 1);
        goTo(moveCursor(live.current.shown, live.current.index, dir * page));
      },
      top: () => goTo(nearestItem(live.current.shown, 0, 1)),
      bottom: () => goTo(nearestItem(live.current.shown, live.current.shown.length - 1, -1)),
      current: () => live.current.current,
      filterOpen: () => {
        beforeFilter.current = live.current.filter;
        setFiltering(true);
      },
      filterApply: closeFilter,
      filterCancel: () => {
        // Esc in the input drops the edit; Esc again (filter.clear) removes the filter
        setFilter(beforeFilter.current);
        closeFilter();
      },
      isFiltering: () => live.current.filtering,
      hasFilter: () => live.current.filter !== "",
      filterClear: () => setFilter(""),
    };
    return setController(pane, c);
  }, [pane, goTo, rowHeight]);

  // hints and `enabled` depend on what the cursor row can do, not on which row it is
  const abilities = `${current?.open ? "o" : ""}${current?.change ? "c" : ""}${current?.cycle ? "y" : ""}${current?.actionId ? "k" : ""}${filtering ? "f" : ""}${filter ? "x" : ""}`;
  useEffect(() => engine.invalidate(), [abilities]);
  useEffect(() => onCurrent?.(current, filtering), [current, filtering, onCurrent]);

  const rowAt = (e: MouseEvent): number => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-index]");
    return el ? Number(el.dataset.index) : -1;
  };
  const onClick = (e: MouseEvent) => goTo(rowAt(e));
  const onDoubleClick = (e: MouseEvent) => {
    const row = shown[rowAt(e)];
    if (row?.type !== "item") return;
    if (row.open) row.open(null);
    else row.change?.();
  };

  const total = useMemo(() => countItems(rows), [rows]);
  const matched = filter ? countItems(shown) : total;

  return (
    <div className="tl" data-view={name} data-active={focused || undefined}>
      <PaneSlot name="count">{filter ? `${matched}/${total}` : total}</PaneSlot>
      {/* the input lives in the pane header (§11.5), so the list never shifts */}
      {(filtering || filter) && (
        <PaneSlot name="chips">
          {filtering ? <FilterBar value={filter} onChange={setFilter} /> : <FilterChip mode="FILTER" value={filter} onRemove={() => setFilter("")} />}
        </PaneSlot>
      )}
      {head && (
        <div className="tl-head t-colhead">
          {head.map((h) => (
            <span key={h} className="tl-cell">
              {h}
            </span>
          ))}
        </div>
      )}
      {total === 0 ? (
        empty
      ) : matched === 0 ? (
        <EmptyState compact>Nothing matches “{filter}”</EmptyState>
      ) : (
        <div ref={scroll} className="tl-scroll" tabIndex={-1} role="listbox" onClick={onClick} onDoubleClick={onDoubleClick}>
          <div className="tl-inner" style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map((v) => (
              <Row key={shown[v.index].key} row={shown[v.index]} index={v.index} top={v.start} focus={v.index === index} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
