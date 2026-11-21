// Tab strip (docs/ux.md §11.10): fold and zoom. Items are "index + last crumb"; the active item
// has --k-text and a 2px accent underline. Keys are the registry's (leader + index, F6).
import { memo } from "react";

export interface TabItem {
  id: string;
  /** pane index shown before the label */
  index?: number;
  /** untrusted text, rendered as text */
  label: string;
}

export interface TabsProps {
  items: readonly TabItem[];
  active: string;
  onSelect: (id: string) => void;
  /** accessible name of the strip */
  label: string;
}

export const Tabs = memo(function Tabs({ items, active, onSelect, label }: TabsProps) {
  return (
    <div className="k-tabs" role="tablist" aria-label={label}>
      {items.map((it) => (
        <button
          key={it.id}
          type="button"
          role="tab"
          className="k-tab t-ui"
          aria-selected={it.id === active}
          // one tab stop for the strip; pane focus moves with the registry's keys
          tabIndex={-1}
          onClick={() => onSelect(it.id)}
        >
          {it.index !== undefined && <span>{it.index}</span>}
          <span className="k-tab-label">{it.label}</span>
        </button>
      ))}
    </div>
  );
});
