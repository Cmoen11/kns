// The virtualized result list shared by the palette, the pickers, the menu and help
// (docs/ux.md §11.6): 20px rows, group labels, key chips right-aligned, matched characters
// underlined. Selection is one index owned by the parent; rows are memoized, so moving the
// selection re-renders two rows.
import { useVirtualizer } from "@tanstack/react-virtual";
import { memo, useEffect, useRef, type MouseEvent } from "react";
import type { Binding } from "../../types";
import { KeyChip } from "../../ui";
import { segments } from "../fuzzy";
import type { NewPane } from "../session";

export const ROW_HEIGHT = 20;

export interface ListRow {
  key: string;
  /** a group label: not selectable */
  group?: boolean;
  /** untrusted text; rendered as text */
  label: string;
  /** matched character indices in `label` */
  positions?: readonly number[];
  /** muted text after the label */
  detail?: string;
  /** right-aligned muted word (the kind of result, a state) */
  tag?: string;
  /** leading slot digit; "" keeps the column empty */
  slot?: string;
  /** gutter square: the current namespace or context */
  current?: boolean;
  /** Etikett labels: PROTECTED, READ ONLY, PIN */
  labels?: readonly string[];
  bindings?: readonly Binding[];
  disabled?: boolean;
  /** why it is disabled */
  reason?: string;
}

/** The next selectable row from `from` in direction `delta`; stays put at the ends. */
export function step(rows: readonly ListRow[], from: number, delta: 1 | -1): number {
  for (let i = from + delta; i >= 0 && i < rows.length; i += delta) if (!rows[i].group) return i;
  return from >= 0 && from < rows.length && !rows[from].group ? from : first(rows);
}
export const first = (rows: readonly ListRow[]): number => rows.findIndex((r) => !r.group);

export const paneFromClick = (e: MouseEvent): NewPane => (e.ctrlKey || e.metaKey ? (e.shiftKey ? "down" : "right") : e.altKey ? "down" : null);

interface RowProps {
  row: ListRow;
  index: number;
  top: number;
  selected: boolean;
  id: string;
  onPick: (index: number, newPane: NewPane) => void;
}

const Row = memo(function Row({ row, index, top, selected, id, onPick }: RowProps) {
  const style = { transform: `translateY(${top}px)` };
  if (row.group) {
    return (
      <div className="pal-group t-label" style={style} role="presentation">
        {row.label}
      </div>
    );
  }
  return (
    <div
      id={id}
      className="pal-row t-row"
      style={style}
      role="option"
      aria-selected={selected}
      aria-disabled={row.disabled || undefined}
      data-selected={selected || undefined}
      data-disabled={row.disabled || undefined}
      onClick={(e) => onPick(index, paneFromClick(e))}
    >
      <span className="pal-gutter" data-current={row.current || undefined} aria-hidden="true" />
      {row.slot !== undefined && <span className="pal-slot t-ui">{row.slot}</span>}
      <span className="pal-label">
        {segments(row.label, row.positions ?? []).map((s, i) =>
          s.hit ? (
            <span className="pal-hit" key={i}>
              {s.text}
            </span>
          ) : (
            s.text
          ),
        )}
      </span>
      {row.detail && <span className="pal-detail">{row.detail}</span>}
      <span className="pal-fill" />
      {row.reason && <span className="pal-reason t-ui">{row.reason}</span>}
      {row.labels?.map((l) => (
        <span className="pal-tag t-label" key={l}>
          {l}
        </span>
      ))}
      {row.tag && <span className="pal-kind t-ui">{row.tag}</span>}
      {row.bindings && row.bindings.length > 0 && <KeyChip binding={row.bindings[0] as Binding} disabled={row.disabled} />}
    </div>
  );
});

export interface ListBoxProps {
  rows: readonly ListRow[];
  selected: number;
  onPick: (index: number, newPane: NewPane) => void;
  /** id prefix for aria-activedescendant */
  id: string;
  /** rows visible before the list scrolls (§11.6: 14) */
  maxRows?: number;
  label: string;
}

export function ListBox({ rows, selected, onPick, id, maxRows = 14, label }: ListBoxProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 6,
  });

  useEffect(() => {
    if (selected < 0) return;
    // keep a leading group label in view with its first row
    if (selected <= 1) virtual.scrollToOffset(0);
    else virtual.scrollToIndex(selected, { align: "auto" });
  }, [selected, rows, virtual]);

  return (
    <div
      ref={scroller}
      className="pal-list"
      role="listbox"
      aria-label={label}
      style={{ height: Math.min(rows.length, maxRows) * ROW_HEIGHT }}
    >
      <div className="pal-list-inner" style={{ height: virtual.getTotalSize() }}>
        {virtual.getVirtualItems().map((v) => (
          <Row key={rows[v.index].key} row={rows[v.index]} index={v.index} top={v.start} selected={v.index === selected} id={`${id}-${v.index}`} onPick={onPick} />
        ))}
      </div>
    </div>
  );
}
