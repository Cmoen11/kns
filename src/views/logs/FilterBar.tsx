import { ActionButton, Icon, keepFocus, tip } from "../../ui";
import { cleanUntrusted } from "../../ui/untrusted";
import type { LogSession } from "./session";
import { exactFilter, filterLabel, type LevelValue } from "./structured";

const ORDER: LevelValue[] = ["fatal", "error", "warn", "info", "debug", "trace", "none"];

/** Keep the picker and clear action within reach even in a narrow split. Counts are
 * conditional on the other filters, so selecting Error doesn't hide Warn as an option. */
export function FilterBar({ session: s }: { session: LogSession }) {
  return (
    <div className="logs-filters t-ui" role="group" aria-label="Log filters">
      <ActionButton action="logs.filters" icon="filter" label="Filters" showLabel showKeys />
      <div className="logs-filter-items">
        {s.fieldFilters.map((f, i) => {
          if (f.kind === "level" && f.op === "=") return null;
          const label = cleanUntrusted(filterLabel(f), 1156);
          return (
            <button
              type="button" key={i} className="logs-chip" tabIndex={-1}
              aria-label={`Remove filter ${label}`} {...tip(label, { plain: true, reason: "Remove filter" })}
              onMouseDown={keepFocus} onClick={() => s.removeFieldFilter(i)}
            >
              <span className="truncate">{label}</span><Icon name="close" />
            </button>
          );
        })}
        <div className="logs-levels">
          {ORDER.map((level) => {
            const selected = s.fieldFilters.find((f) => f.kind === "level" && f.op === "=" && f.level === level);
            const count = s.levelCounts.get(level) ?? 0;
            if (!count && !selected) return null;
            const name = level === "none" ? "No level" : level;
            const action = selected ? "Remove" : "Include";
            return (
              <button
                type="button" key={level} tabIndex={-1} className="logs-level" data-level={level}
                aria-pressed={!!selected} data-excluded={selected?.exclude}
                aria-label={`${name}, ${count} lines${selected?.exclude ? ", excluded" : ""}`}
                {...tip(`${action} ${name}`, { reason: "Shift+click to exclude" })}
                onMouseDown={keepFocus}
                onClick={(e) => {
                  if (selected && !e.shiftKey) s.removeFieldFilter(s.fieldFilters.indexOf(selected));
                  else s.addFieldFilter(exactFilter("level", level, e.shiftKey), true);
                }}
              >
                <span className="t-label">{name}</span><span className="logs-level-count">{count}</span>
              </button>
            );
          })}
        </div>
      </div>
      {s.fieldFilters.length > 0 && <ActionButton action="logs.clearFilters" className="logs-clear" label="Clear filters" icon="close" showLabel />}
    </div>
  );
}
