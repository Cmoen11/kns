// L opens the pane's local filters. A second step keeps high-cardinality fields out of the
// initial list and lets the user search a single field without knowing any query syntax.
import { useLayoutEffect, useMemo, useState } from "react";
import { LAYERS, type OverlayProps } from "../../foundation";
import { dismiss, typedAhead, useOverlaySession } from "../../palette/session";
import { first, step, type ListRow } from "../../palette/ui/ListBox";
import { ListOverlay } from "../../palette/ui/ListOverlay";
import { Hint, keepFocus } from "../../ui";
import { cleanUntrusted } from "../../ui/untrusted";
import { cursorValues, fieldCounts, rankedValues, SOURCES } from "./facets";
import type { LogSession } from "./session";
import { exactFilter, facetOf, threshold, valueOf, type Facet } from "./structured";

const MAX_ROWS = 100;
const label = (key: Facet) => key.startsWith(".") ? cleanUntrusted(key.slice(1), 128) || "(empty key)" : key[0].toUpperCase() + key.slice(1);
const byCount = ([a, n]: [string, number], [b, m]: [string, number]) => m - n || a.localeCompare(b);

function fields(s: LogSession, line: Map<Facet, string>): ListRow[] {
  const row = (key: Facet, n?: number): ListRow => ({
    key, label: label(key), tag: n === undefined ? undefined : String(n),
    detail: line.has(key) ? cleanUntrusted(line.get(key)!, 80) || "(empty)" : undefined,
    labels: s.fieldFilters.some((f) => facetOf(f) === key) ? ["Filtered"] : undefined,
  });
  return [
    row("level"), ...SOURCES.map((key) => row(key)),
    ...[...fieldCounts(s)].sort(byCount).map(([key, n]) => row(key, n)),
  ];
}

export default function FilterPicker({ props }: OverlayProps<{ session: LogSession }>) {
  const s = props.session;
  const [facet, setFacet] = useState<Facet | null>(null);
  const [text, setText] = useState(typedAhead);
  // The lazy overlay can suspend between its first render and the input taking focus.
  useLayoutEffect(() => setText(typedAhead()), []);
  const [cursor, setCursor] = useState<number | null>(null);
  const line = useMemo(() => cursorValues(s), [s]);
  const choices = useMemo(() => fields(s, line), [s, line]);
  const values = useMemo(() => facet && rankedValues(s, facet, line.get(facet)), [s, facet, line]);
  const activeValues = useMemo(() => {
    const active = new Map<string, "included" | "excluded">();
    for (const f of s.fieldFilters) {
      if (facetOf(f) === facet && !threshold(f)) active.set(valueOf(f), f.exclude ? "excluded" : "included");
    }
    return active;
  }, [s, facet]);
  const query = text.trim().toLowerCase();
  const rows = useMemo((): ListRow[] => {
    if (!facet || !values) {
      const list = choices.filter((r) => r.label.toLowerCase().includes(query) || r.key.toLowerCase().includes(query));
      const i = list.findIndex((r) => r.key.startsWith("."));
      if (i >= 0) list.splice(i, 0, { group: true, key: "fields", label: "Fields · visible lines" });
      return list;
    }
    const list: ListRow[] = [];
    for (const [key, n] of values) {
      const name = facet === "level" && key === "none" ? "No level" : key || "(empty)";
      if (query && !name.toLowerCase().includes(query)) continue;
      const active = activeValues.get(key);
      const labels = line.get(facet) === key ? ["On line"] : [];
      if (active) labels.push(active);
      list.push({
        key, label: cleanUntrusted(name, 1024) || "(empty)", tag: String(n),
        labels,
        actions: [{ id: "exclude", icon: "clear", label: active === "excluded" ? "Remove exclusion" : "Exclude value" }],
      });
      if (list.length === MAX_ROWS) break;
    }
    return list;
  }, [choices, facet, values, query, activeValues, line]);
  const selected = cursor ?? first(rows);
  const active = activeValues.get(rows[selected]?.key);
  const change = (text: string) => { setCursor(null); setText(text); };
  const show = (key: Facet | null) => { setFacet(key); change(""); };
  const pick = (i: number, exclude = false) => {
    const row = rows[i];
    if (!row || row.group) return;
    if (!facet) return show(row.key as Facet);
    dismiss();
    s.addFieldFilter(exactFilter(facet, row.key, exclude), true);
  };
  const close = () => facet ? show(null) : dismiss();
  useOverlaySession(LAYERS.pickerLogs, {
    down: () => setCursor(step(rows, selected, 1)),
    up: () => setCursor(step(rows, selected, -1)),
    accept: () => pick(selected),
    complete: () => { if (rows[selected]) change(rows[selected].label); },
    close,
    extra: { exclude: facet ? () => pick(selected, true) : undefined },
  });

  const back = <button type="button" tabIndex={-1} onMouseDown={keepFocus} onClick={close}><Hint action="list.close" label={facet ? "back" : "close"} /></button>;
  return (
    <ListOverlay
      label={facet ? cleanUntrusted(facet, 24) : "Filter by"}
      size="palette"
      text={text}
      ghost={!text ? (facet ? "Search values…" : "Search fields…") : undefined}
      onText={change}
      rows={rows}
      selected={selected}
      onPick={(i) => pick(i)}
      onAction={(i) => pick(i, true)}
      onHover={setCursor}
      empty={<>{facet ? "No matching values" : "No matching fields"} {back}</>}
      footer={
        <>
          <Hint action="list.accept" label={!facet ? "values" : active === "included" ? "remove" : "include"} />
          {facet && <Hint action="picker.logExclude" label={active === "excluded" ? "remove" : "exclude"} />}
          {back}
          {facet && rows.length === MAX_ROWS && "Top 100 · type to narrow"}
        </>
      }
    />
  );
}
