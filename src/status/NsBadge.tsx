// The health badge of one namespace row in the context sidebar (and the total on "all
// namespaces"): status glyph + count, quiet when healthy. A leaf with its own narrow subscription,
// so a health snapshot re-renders only the badges whose counts changed, never the row list.
// A click opens that namespace's faults view (health.nsFaults with the namespace as its arg); it
// never takes the focus and does not switch the namespace the way a row click does.
import { memo } from "react";
import { engine } from "../keys";
import { Glyph, actionTip } from "../ui";
import { useHealth } from "./health";
import { healthText, merged, nsCount, nsFailing, type Severity } from "./health-model";

export const NsBadge = memo(function NsBadge({ ns }: { ns: string }) {
  const context = useHealth((s) => s.snapshot?.context);
  const state = useHealth((s) => s.snapshot?.state);
  const one = useHealth((s) => (ns === "*" ? undefined : s.byNs.get(ns)));
  const all = useHealth((s) => (ns === "*" && s.totals.count > 0 ? s.snapshot : null));
  const h = ns === "*" ? merged(all) : one;
  const count = nsCount(h);
  if (!context || !h || count === 0) return null;
  const what = `${context} · ${healthText(h)}${state === "live" ? "" : ` · ${state}`}`;
  const failing = nsFailing(h);
  const badge = (level: Severity, n: number, label: string) => n > 0 && (
    <button
      type="button"
      className="ns-badge t-ui num"
      data-state={level}
      tabIndex={-1}
      aria-disabled={false}
      aria-label={`Show ${n} ${label} in ${ns === "*" ? "all namespaces" : ns} · ${context}`}
      {...actionTip("health.nsFaults", `Show ${n} ${label}`, what)}
      onMouseDown={(e) => {
        // the row's mousedown would move the cursor and its click switch the namespace
        e.preventDefault();
        e.stopPropagation();
      }}
      onClick={(e) => {
        e.stopPropagation();
        engine.run("health.nsFaults", { source: "pointer", args: [ns, context, level], newPane: e.ctrlKey || e.metaKey ? "right" : e.shiftKey ? "down" : null });
      }}
    >
      <Glyph state={level} />
      {n}
    </button>
  );
  return <span className="ns-badges">{badge("error", failing, "failing")}{badge("warn", count - failing, count - failing === 1 ? "warning" : "warnings")}</span>;
});
