// The context menu (docs/ux.md §11.10): the list component, 240 wide, holding the actions of the
// hint row with their key chips. Opened by menu.open at the focused pane.
import { useEffect, useMemo, useRef, useState } from "react";
import { LAYERS } from "../actions";
import { zoomFactor, type ActionId, type OverlayProps } from "../foundation";
import { currentSnapshot, dismiss, runFromSnapshot, useOverlaySession, type ListController, type NewPane } from "./session";
import { first, ListBox, step, type ListRow } from "./ui/ListBox";
import "./palette.css";

export default function Menu(_: OverlayProps) {
  const snapshot = currentSnapshot();
  const rows = useMemo<ListRow[]>(
    () => snapshot.hints.map((h) => ({ key: h.action.id, label: h.action.label, bindings: h.bindings })),
    [snapshot],
  );
  const [sel, setSel] = useState(() => first(rows));
  const box = useRef<HTMLDivElement>(null);

  // anchored at the focused pane's top-left corner, under its header
  const at = useMemo(() => {
    const r = document.querySelector(".pane[data-focused] > .pane-body")?.getBoundingClientRect();
    const z = zoomFactor();
    return r ? { left: r.left / z, top: r.top / z } : { left: 0, top: 0 };
  }, []);

  useEffect(() => box.current?.focus({ preventScroll: true }), []);

  const run = (i: number, newPane: NewPane) => {
    const h = snapshot.hints[i];
    if (!h) return;
    dismiss();
    runFromSnapshot(h.action.id as ActionId, { source: "menu", newPane: h.action.opens === "view" ? newPane : null });
  };
  const controller: ListController = {
    down: () => setSel((s) => step(rows, s, 1)),
    up: () => setSel((s) => step(rows, s, -1)),
    accept: (newPane) => run(sel, newPane),
    close: dismiss,
  };
  useOverlaySession(LAYERS.menu, controller);

  return (
    <div
      className="pal-menu-scrim"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) dismiss();
      }}
    >
      <div ref={box} className="pal pal-menu k-overlay" role="menu" aria-label="Actions" tabIndex={-1} style={at}>
        {rows.length > 0 ? <ListBox rows={rows} selected={sel} onPick={run} id="pal-menu" label="Actions" /> : <div className="pal-empty t-row">No actions here</div>}
      </div>
    </div>
  );
}
