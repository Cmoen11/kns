// The picker takes a snapshot on each step. Expensive high-cardinality values (e.g. trace IDs)
// are counted for one requested field only, never on the stream's hot path.
import { LINE, type LogSession } from "./session";
import { chipPredicate, effectiveLevel, facetOf, sourceValue, threshold, valueOf, type Facet } from "./structured";

export const SOURCES = ["pod", "container", "namespace"] as const;

function count<K>(map: Map<K, number>, key: K) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

/** Number of visible lines containing each parsed key, including keys with active filters. */
export function fieldCounts(s: LogSession): Map<Facet, number> {
  const fields = new Map<Facet, number>();
  const seen = new Set<string>();
  for (const f of s.fieldFilters) if (f.kind === "field") fields.set(facetOf(f), 0);
  for (let row = 0; row < s.rowCount; row++) {
    const e = s.entryAtRow(row);
    if (!e || (!e.fields && e.msg === undefined)) continue;
    seen.clear();
    if (e.msg !== undefined) {
      count(fields, ".msg");
      seen.add("msg");
    }
    for (const [key] of e.fields ?? []) {
      if (!seen.has(key)) count(fields, `.${key}`);
      seen.add(key);
    }
  }
  return fields;
}

/** The cursor's value stays within reach even among thousands of unique trace IDs. */
export function cursorValues(s: LogSession): Map<Facet, string> {
  const values = new Map<Facet, string>();
  const e = s.cursor === null ? undefined : s.ring.get(s.cursor);
  if (e?.kind !== LINE) return values;
  const src = s.sources[e.src];
  if (src) for (const key of SOURCES) values.set(key, sourceValue(src, key));
  values.set("level", effectiveLevel(e) ?? "none");
  if (e.msg !== undefined) values.set(".msg", e.msg);
  for (const [k, v] of e.fields ?? []) values.set(`.${k}`, v);
  return values;
}

/** Ignore just this facet's exact choices so the next value can widen the selection.
 * Highlight-only searches don't constrain the counts. Count a repeated pair once per line. */
export function valueCounts(s: LogSession, facet: Facet): Map<string, number> {
  const counts = new Map<string, number>();
  for (const f of s.fieldFilters) if (facetOf(f) === facet && !threshold(f)) counts.set(valueOf(f), 0);
  if (facet === "level") {
    for (const [level, n] of s.levelCounts) counts.set(level, n);
    return counts;
  }
  const other = chipPredicate(s.fieldFilters.filter((f) => facetOf(f) !== facet));
  const seen = new Set<string>();
  const key = facet.slice(1);
  s.ring.forEach((e) => {
    if (e.kind !== LINE) return;
    const src = s.sources[e.src];
    if (other && !other(e, src)) return;
    if (s.filtering && !s.matcher?.test(e.text)) return;
    if (facet === "pod" || facet === "container" || facet === "namespace") {
      if (src) count(counts, sourceValue(src, facet));
      return;
    }
    seen.clear();
    for (const [k, v] of e.fields ?? []) {
      if (k !== key || seen.has(v)) continue;
      count(counts, v);
      seen.add(v);
    }
    if (/^(msg|message)$/i.test(key) && e.msg !== undefined && !seen.has(e.msg)) count(counts, e.msg);
  });
  return counts;
}

/** Cursor first, then most frequent. Stable ties avoid sorting thousands of one-off IDs by text. */
export function rankedValues(s: LogSession, facet: Facet, pinned?: string): [string, number][] {
  const values = [...valueCounts(s, facet)];
  return values.sort(([a, n], [b, m]) => Number(b === pinned) - Number(a === pinned) || m - n);
}
