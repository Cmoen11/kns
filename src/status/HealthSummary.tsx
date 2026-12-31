import { engine } from "../keys";
import { useWorkspace } from "../store/layout";
import { actionTip, Glyph, keepFocus } from "../ui";
import { cleanUntrusted } from "../ui/untrusted";
import { useHealth } from "./health";

export function HealthSummary() {
  const { totals, snapshot, observedAt, limited } = useHealth((s) => s);
  const focused = useWorkspace((ws) => ws ? ws.panes[ws.focused]?.context ?? ws.context : null);
  if (!snapshot) return null;
  const { context, state } = snapshot;
  const note = state === "reconnecting" ? `Stale · ${observedAt ? new Date(observedAt).toLocaleTimeString() : "unknown"}`
    : state === "partial" ? "Partial"
    : state === "forbidden" ? "Limited access"
    : state === "error" ? "Unknown"
    : state === "syncing" ? "Syncing"
    : limited ? "Limited" : null;
  if (!note && totals.count === 0) return null;
  const info = [note, snapshot.message, limited?.join(", ")].filter(Boolean).join(" · ");
  function button(level: "error" | "warn" | "all", label: string, count?: number) {
    const text = `${count === undefined ? "" : count + " "}${label} · ${cleanUntrusted(context)}`;
    return (
      <button
        type="button"
        className="health-summary t-ui num"
        data-state={level === "all" ? state === "syncing" ? "progress" : "warn" : level}
        tabIndex={-1}
        onMouseDown={keepFocus}
        aria-label={`${text}. Show ${level === "all" ? "faults" : label}`}
        {...actionTip("health.faults", text, cleanUntrusted(info) || undefined)}
        onClick={(e) => engine.run("health.faults", { source: "pointer", args: ["*", level, context], newPane: e.ctrlKey || e.metaKey ? "right" : e.shiftKey ? "down" : null })}
      >
        {count === undefined ? label : <><Glyph state={level === "error" ? "error" : "warn"} />{count}<span className="health-word">{label}</span></>}
      </button>
    );
  }
  const warnings = totals.count - totals.failing;
  return (
    <div className="health-summary-group">
      {focused !== context && <span className="t-ui health-context">{cleanUntrusted(context)}</span>}
      {note && button("all", note)}
      {totals.failing > 0 && button("error", "failing", totals.failing)}
      {warnings > 0 && button("warn", warnings === 1 ? "warning" : "warnings", warnings)}
    </div>
  );
}
