// Status glyphs and the nodelinje (docs/ux.md §9.5, §9.6). Filled shapes, whole pixels,
// currentColor. Shape carries the state; colour only adds warn and error.
import { memo } from "react";

export type GlyphState = "ok" | "progress" | "warn" | "error" | "suspended" | "done" | "terminating" | "unknown";

/**
 * Mount once near the root. <Glyph> references these symbols, so a table row costs one <use>.
 * Geometry at 8px: square 7x7, lines 8x2, circle Ø8, small square 4x4.
 */
export function GlyphSprite() {
  return (
    <svg width="0" height="0" style={{ position: "absolute" }} aria-hidden="true" focusable="false">
      <defs>
        <symbol id="k-g-ok" viewBox="0 0 8 8">
          <rect x="0" y="0" width="7" height="7" shapeRendering="crispEdges" />
        </symbol>
        <symbol id="k-g-progress" viewBox="0 0 8 8">
          <rect x="0" y="3" width="8" height="2" shapeRendering="crispEdges" />
        </symbol>
        <symbol id="k-g-warn" viewBox="0 0 8 8">
          <path d="M0 6.6 6.6 0 8 1.4 1.4 8Z" />
        </symbol>
        <symbol id="k-g-error" viewBox="0 0 8 8">
          <circle cx="4" cy="4" r="4" />
        </symbol>
        <symbol id="k-g-suspended" viewBox="0 0 8 8">
          <rect x="3" y="0" width="2" height="8" shapeRendering="crispEdges" />
        </symbol>
        <symbol id="k-g-done" viewBox="0 0 8 8">
          <rect x="2" y="2" width="4" height="4" shapeRendering="crispEdges" />
        </symbol>
      </defs>
    </svg>
  );
}

const SYMBOL: Record<GlyphState, string | null> = {
  ok: "k-g-ok",
  progress: "k-g-progress",
  warn: "k-g-warn",
  error: "k-g-error",
  suspended: "k-g-suspended",
  done: "k-g-done",
  terminating: "k-g-progress", // "in transit"; the row is muted and the word says Terminating
  unknown: null, // the absence of a node plus the word
};

/**
 * One status glyph, aria-hidden: always put the status word next to it.
 * Renders nothing for 'unknown'. Requires <GlyphSprite/> in the document.
 */
export const Glyph = memo(function Glyph({ state }: { state: GlyphState }) {
  const id = SYMBOL[state];
  if (!id) return null;
  return (
    <svg className="glyph" data-state={state} width="8" height="8" aria-hidden="true" focusable="false">
      <use href={`#${id}`} />
    </svg>
  );
});

export type NodelinjeState = "live" | "reconnecting" | "stale";

/**
 * The nodelinje: square, line, circle. size 4 is the watch / connection glyph (28px wide, 8px
 * gaps); size 8 is the empty-state block (16px gaps). Live shows all three, reconnecting drops
 * the line, stale / paused / offline keeps only the circle. Always pair it with a word.
 */
export const Nodelinje = memo(function Nodelinje({ size = 4, state = "live" }: { size?: 4 | 8; state?: NodelinjeState }) {
  const gap = size * 2;
  const sq = size === 8 ? 7 : 4;
  const th = size === 8 ? 2 : 1;
  const width = size * 3 + gap * 2;
  const x2 = size + gap;
  const x3 = x2 + size + gap;
  return (
    <svg className="k-nodelinje" data-state={state} width={width} height={size} aria-hidden="true" focusable="false">
      {state !== "stale" && <rect x="0" y="0" width={sq} height={sq} shapeRendering="crispEdges" />}
      {state === "live" && (
        <rect x={x2} y={Math.floor((size - th) / 2)} width={size} height={th} shapeRendering="crispEdges" />
      )}
      <circle cx={x3 + size / 2} cy={size / 2} r={size / 2} />
    </svg>
  );
});
