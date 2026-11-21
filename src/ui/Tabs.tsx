// Tab strip (docs/ux.md §11.10): fold and zoom. Items are "index + last crumb"; the active item
// has --k-text and a 2px accent underline. Keys are the registry's (leader + index, F6); a click
// selects a tab and, with onClose, each tab has a close button.
import { memo } from "react";
import { keepFocus } from "./action-state";
import { Icon } from "./Glyph";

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
  /** adds a close button to every tab */
  onClose?: (id: string) => void;
  /** tooltip of the close buttons, e.g. "close pane  Ctrl+W" */
  closeTitle?: string;
  /** accessible name of the strip */
  label: string;
}

export const Tabs = memo(function Tabs({ items, active, onSelect, onClose, closeTitle = "Close", label }: TabsProps) {
  return (
    <div className="k-tabs" role="tablist" aria-label={label}>
      {items.map((it) => (
        <span key={it.id} className="k-tab-wrap" data-selected={it.id === active || undefined}>
          <button
            type="button"
            role="tab"
            className="k-tab t-ui"
            aria-selected={it.id === active}
            title={it.label}
            // one tab stop for the strip; pane focus moves with the registry's keys
            tabIndex={-1}
            onMouseDown={keepFocus}
            onClick={() => onSelect(it.id)}
          >
            {it.index !== undefined && <span>{it.index}</span>}
            <span className="k-tab-label">{it.label}</span>
          </button>
          {onClose && (
            <button type="button" className="k-abtn k-tab-close" tabIndex={-1} title={closeTitle} aria-label={`${closeTitle}: ${it.label}`} onMouseDown={keepFocus} onClick={() => onClose(it.id)}>
              <Icon name="close" />
            </button>
          )}
        </span>
      ))}
    </div>
  );
});
