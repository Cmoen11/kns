// Column header (docs/ux.md §11.3): sticky, click sorts, the sorted column shows an arrow, the
// selected column (Shift+←/→) a 2px accent underline, and each column has a 6px resize handle.
import { memo, type PointerEvent as ReactPointerEvent } from "react";
import { zoomFactor } from "../foundation";
import type { Sort } from "../types";
import type { FitCol } from "./columns";
import type { TableModel } from "./model";

// Etikett S: 10px uppercase with 0.16em tracking, plus the cell padding
const titleWidth = (title: string): number => Math.ceil(title.length * 7.6) + 12;

export interface HeaderProps {
  model: TableModel;
  cols: readonly FitCol[];
  sort: Sort | null;
  selected: string | null;
  width: number;
}

export const Header = memo(function Header({ model, cols, sort, selected, width }: HeaderProps) {
  const startResize = (e: ReactPointerEvent<HTMLSpanElement>, col: FitCol) => {
    e.preventDefault();
    e.stopPropagation();
    const handle = e.currentTarget;
    const x0 = e.clientX;
    const w0 = col.width;
    handle.setPointerCapture(e.pointerId);
    let frame = 0;
    let last = x0;
    const move = (ev: PointerEvent) => {
      last = ev.clientX;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        // pointer coordinates are viewport px; widths are CSS px
        model.setColumnWidth(col.spec.id, w0 + (last - x0) / zoomFactor());
      });
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  };

  return (
    <div className="tbl-head" role="row" aria-rowindex={1} style={{ width }}>
      <span className="tbl-gutter" aria-hidden="true" />
      {cols.map((c) => {
        const s = c.spec;
        const sorted = sort?.column === s.id;
        const title = c.glyphOnly ? "" : s.short && c.width < titleWidth(s.title) ? s.short : s.title;
        return (
          <div
            key={s.id}
            className={s.numeric ? "tbl-hcell t-colhead num" : "tbl-hcell t-colhead"}
            role="columnheader"
            aria-sort={sorted ? (sort.desc ? "descending" : "ascending") : "none"}
            aria-label={s.title}
            data-sorted={sorted || undefined}
            data-selected={selected === s.id || undefined}
            style={{ width: c.width }}
            onClick={() => model.sortBy({ column: s.id })}
          >
            <span className="truncate">
              {title}
              {sorted && !c.glyphOnly ? (sort.desc ? " ↓" : " ↑") : ""}
            </span>
            {!c.glyphOnly && (
              <span className="tbl-resize" onPointerDown={(e) => startResize(e, c)} onClick={(e) => e.stopPropagation()} onDoubleClick={() => model.fitColumn(s.id)} />
            )}
          </div>
        );
      })}
    </div>
  );
});
