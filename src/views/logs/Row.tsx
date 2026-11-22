// One row of the log list. The outer element only carries the position, so a shift of the whole
// list (head dropped, follow) re-renders no line content; RowBody is memoized on primitives.
import { memo, type ReactNode } from "react";
import { CLIP_DELAY, tip } from "../../ui";
import { detectLevel } from "./level";
import type { Matcher } from "./match";
import { buildSegments, TRUNCATE_SLACK, wrapSegments, type Seg } from "./segments";
import { ERROR, GAP, LINE, MARK, type Entry } from "./session";
import { formatClock } from "./time";

export interface RowProps {
  entry: Entry;
  top: number;
  matcher: Matcher | null;
  /** hard-wrapped (wrap mode or expanded) */
  wrapped: boolean;
  cols: number;
  maxUnits: number;
  timestamps: boolean;
  /** pod/container gutter text; null = no gutter */
  label: string | null;
  /** full `pod/container`, for the gutter's tooltip */
  source: string | null;
  cursor: boolean;
  selected: boolean;
  current: boolean;
}

function segClass(s: Seg): string | undefined {
  if (s.hit) return "logs-hit";
  let c = "";
  if (s.level) c = `level level-${s.level}`;
  else if (s.tone) c = `tone-${s.tone}`;
  if (s.underline) c = c ? `${c} logs-ul` : "logs-ul";
  return c || undefined;
}

function renderSegs(segs: readonly Seg[]): ReactNode[] {
  return segs.map((s, i) => {
    const c = segClass(s);
    return c ? (
      <span key={i} className={c}>
        {s.text}
      </span>
    ) : (
      s.text
    );
  });
}

const NOTE_WORD: Record<number, string> = { [GAP]: "gap", [ERROR]: "error" };

const RowBody = memo(function RowBody({ entry, matcher, wrapped, cols, maxUnits, timestamps, label, source, cursor, selected, current }: Omit<RowProps, "top">) {
  if (entry.kind === MARK) {
    return (
      <div className="logs-mark" data-seq={entry.seq} data-cursor={cursor || undefined}>
        <span className="t-label">mark {formatClock(entry.ms, { millis: false })}</span>
      </div>
    );
  }
  if (entry.kind !== LINE) {
    return (
      <div className="logs-note" data-seq={entry.seq} data-kind={entry.kind === ERROR ? "error" : undefined} data-cursor={cursor || undefined}>
        <span className="logs-note-word t-label">{NOTE_WORD[entry.kind] ?? "note"}</span>
        <span className="logs-note-text t-ui truncate">
          {entry.text} · {formatClock(entry.ms, { millis: false })}
        </span>
      </div>
    );
  }

  if (entry.level === undefined) entry.level = detectLevel(entry.text);
  const hits = matcher?.highlights ? matcher.ranges(entry.text) : null;

  let text: ReactNode;
  if (wrapped && cols > 0) {
    const room = maxUnits * cols;
    const cut = entry.text.length > room;
    const segs = buildSegments(entry.text, entry.spans, entry.level, hits, cut ? room - 1 : room);
    const lines = wrapSegments(segs, cols);
    text = lines.map((l, i) => (
      <div className="logs-vline" key={i}>
        {renderSegs(l)}
        {cut && i === lines.length - 1 && <span className="tone-muted">…</span>}
      </div>
    ));
  } else {
    // a truncated line never puts more than the visible columns (plus slack) into the DOM
    const limit = cols > 0 ? cols + TRUNCATE_SLACK : 400;
    text = renderSegs(buildSegments(entry.text, entry.spans, entry.level, hits, limit));
  }

  return (
    <div
      className="logs-line line"
      data-seq={entry.seq}
      data-cursor={cursor || undefined}
      data-selected={selected || undefined}
      data-match-current={current || undefined}
      data-wrapped={wrapped || undefined}
    >
      {timestamps && <span className="logs-ts">{formatClock(entry.ms)}</span>}
      {label !== null && (
        <span className="logs-src" {...tip(source, { plain: true, delay: CLIP_DELAY })}>
          {label}
        </span>
      )}
      <span className="logs-text">{text}</span>
    </div>
  );
});

export const Row = memo(function Row({ top, ...body }: RowProps) {
  return (
    <div className="logs-row" style={{ transform: `translateY(${top}px)` }}>
      <RowBody {...body} />
    </div>
  );
});
