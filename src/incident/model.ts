import type { Incident, IncidentPanel, IncidentRow } from "../ipc/types";
import type { Entry, LogSession } from "../views/logs/session";
import { LINE } from "../views/logs/session";
import { parseFieldFilter, passes } from "../views/logs/structured";
import { cleanUntrusted } from "../ui/untrusted";

export function condition(input: string): (e: Entry) => boolean {
  const terms = input.trim().split(/\s+/);
  if (!input.trim() || input.length > 500 || terms.length > 8) throw new Error("Enter 1–8 conditions, up to 500 characters.");
  const tests = terms.map((term) => {
    if (term.startsWith("text=") && term.length > 5) return (e: Entry) => e.text.includes(term.slice(5));
    const filter = parseFieldFilter(/^(?:level|lvl)[!=>]|^\./i.test(term) ? term : "." + term);
    if (!filter || term.endsWith("=") || /[<>]=/.test(term) && filter.kind !== "level") {
      throw new Error("Use key=value, level>=warn or text=timeout. Separate conditions with spaces.");
    }
    return (e: Entry) => passes(filter, e);
  });
  return (e) => e.kind === LINE && tests.every((test) => test(e));
}

export function logRow(session: LogSession, e: Entry): IncidentRow {
  const src = session.sources[e.src];
  return { at: e.ms, source: src ? [src.namespace, src.pod, src.container].join("/") : "stream", body: e.text };
}

export function rowsInWindow(rows: IncidentRow[], hit: IncidentRow, seconds: number): IncidentRow[] {
  const span = seconds * 1000;
  const sorted = rows.filter((r) => r.at >= hit.at - span && r.at <= hit.at + span).sort((a,b) => a.at-b.at);
  return [...sorted.filter((r) => r.at < hit.at).slice(-600), hit, ...sorted.filter((r) => r !== hit && r.at >= hit.at).slice(0, 600)];
}

export function times(data: Incident): number[] {
  const ticks = new Set([data.at]);
  for (const p of data.panels) for (const r of p.rows) if (r.at) ticks.add(r.at);
  return [...ticks].sort((a, b) => a - b);
}

// Leave room for the enclosing JSON. Announce missing evidence instead of presenting a
// truncated capture as a complete record. Keep panel labels even when the budget runs out.
export function fitPanels(panels: IncidentPanel[]): IncidentPanel[] {
  let remaining = 5_000_000;
  let count = 5800;
  const encoder = new TextEncoder();
  const clip = (s: string, n: number) => cleanUntrusted(s, n, { multiline: true });
  return panels.slice(0, 32).map((p) => {
    const rows: IncidentRow[] = [];
    for (const r of p.rows) {
      if (count <= 0 || remaining <= 0) break;
      const row = { at: Number.isFinite(r.at) && r.at > 0 && r.at < 253402300799999 ? Math.round(r.at) : 0, source: clip(r.source, 250), body: clip(r.body, 64000) };
      const bytes = encoder.encode(JSON.stringify(row)).length;
      if (bytes > remaining) break;
      remaining -= bytes;
      count--;
      rows.push(row);
    }
    if (rows.length < p.rows.length) rows.push({ at: 0, source: "Limit", body: `${p.rows.length - rows.length} rows omitted` });
    return { title: clip(p.title, 250), filter: clip(p.filter, 1000), rows };
  });
}
