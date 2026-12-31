// Structured mode (docs/plan-features.md §3 E, `J`): a parsed line (level / msg / fields from the
// backend's parser) shows as `LEVEL message  k=v k=v`; Enter expands it into an aligned key/value
// block. Field chips (`level>=warn`, `.traceId=abc`) hide the lines that do not pass. Pure: no DOM.
import type { LogLevel } from "../../ipc/types";
import { cleanUntrusted } from "../../ui/untrusted";
import type { AnsiSpan } from "./ansi";
import { detectLevel, type LevelHit } from "./level";

export const LEVELS: readonly LogLevel[] = ["trace", "debug", "info", "warn", "error", "fatal"];
const RANK: Record<LogLevel, number> = { trace: 0, debug: 1, info: 2, warn: 3, error: 4, fatal: 5 };
export const levelRank = (l: LogLevel): number => RANK[l];

/** Words accepted after `level>=`, as the parser normalises them. */
const ALIASES: Record<string, LogLevel> = {
  trace: "trace", trc: "trace", debug: "debug", dbg: "debug", info: "info", inf: "info",
  warn: "warn", warning: "warn", wrn: "warn", error: "error", err: "error", fatal: "fatal", crit: "fatal", critical: "fatal", panic: "fatal",
};
export const levelOf = (word: string): LogLevel | undefined => {
  const key = word.toLowerCase();
  return Object.prototype.hasOwnProperty.call(ALIASES, key) ? ALIASES[key] : undefined;
};

/** What a line carries for structured mode (a subset of the session's Entry). */
export interface ParsedLine {
  text: string;
  /** the backend parser's level */
  plevel?: LogLevel;
  msg?: string;
  fields?: readonly (readonly [string, string])[];
  /** tint detection on the raw text, for lines the parser gave no level */
  level?: LevelHit | null;
}

export const isParsed = (e: ParsedLine): boolean => e.plevel !== undefined || e.msg !== undefined || (e.fields?.length ?? 0) > 0;

/** The level a chip compares: the parsed one, else warn / error from the tint detection. */
export const effectiveLevel = (e: ParsedLine): LogLevel | undefined =>
  e.plevel ?? (e.level === undefined ? detectLevel(e.text)?.level : e.level?.level);

// ── display ─────────────────────────────────────────────────────────────────

/** keys in an expanded block are padded to the widest, at most this */
const KEY_PAD_MAX = 24;
/** a field value shown inline is cut to this many characters */
const INLINE_VALUE_MAX = 80;
const LEVEL_WIDTH = 5;

export interface Display {
  /** one line: `WARN  slow query  table=orders` */
  text: string;
  /** tones for buildSegments: fields muted, a quiet level muted */
  spans: AnsiSpan[];
  /** the level word, tinted when it is warn or above */
  level: LevelHit | null;
}

const clean = (s: string, max: number) => cleanUntrusted(s, max);

/** The collapsed line of a parsed entry. Text is cleaned (cluster text, shown as text only). */
export function displayLine(e: ParsedLine): Display {
  const lv = e.plevel ? e.plevel.toUpperCase().padEnd(LEVEL_WIDTH) : "";
  const msg = clean(e.msg ?? (e.fields?.length ? "" : e.text), 4000);
  const spans: AnsiSpan[] = [];
  let level: LevelHit | null = null;
  let text = "";
  if (lv) {
    const word = e.plevel!.length;
    // only warn and above get a hue (ux §13.3); the quiet levels are muted
    if (levelRank(e.plevel!) >= RANK.warn) level = { start: 0, end: word, level: e.plevel === "warn" ? "warn" : "error" };
    else spans.push({ start: 0, end: word, tone: "muted", underline: false });
    text = `${lv} `;
  }
  text += msg;
  for (const [k, v] of e.fields ?? []) {
    text += "  ";
    const start = text.length;
    text += `${clean(k, 64)}=`;
    spans.push({ start, end: text.length, tone: "muted", underline: false });
    text += clean(v, INLINE_VALUE_MAX);
  }
  return { text, spans, level };
}

/** Visual lines of an expanded parsed entry: the collapsed head without fields, then one per field. */
export function expandedLines(e: ParsedLine): { head: Display; rows: { key: string; value: string }[]; pad: number } {
  const head = displayLine({ ...e, fields: undefined, msg: e.msg ?? (e.fields?.length ? "" : e.text) });
  const rows = (e.fields ?? []).map(([k, v]) => ({ key: clean(k, 64), value: clean(v, 1024) }));
  const pad = Math.min(KEY_PAD_MAX, rows.reduce((w, r) => Math.max(w, r.key.length), 0));
  return { head, rows, pad };
}

/** Rows an expanded parsed entry takes. */
export const expandedUnits = (e: ParsedLine): number => 1 + (e.fields?.length ?? 0);

// ── field chips ─────────────────────────────────────────────────────────────

export type SourceKey = "namespace" | "pod" | "container";
export type LogSource = Record<SourceKey, string>;
export type LevelValue = LogLevel | "none";
export type Facet = "level" | SourceKey | `.${string}`;

export type FieldFilter =
  | { kind: "level"; op: ">="; level: LogLevel; exclude?: never }
  | { kind: "level"; op: "="; level: LevelValue; exclude?: true }
  | { kind: "source"; key: SourceKey; value: string; exclude?: true }
  | { kind: "field"; key: string; value: string; exclude?: true };

/** Keep Kubernetes attributes separate from identically named fields in the payload. */
export function facetOf(f: FieldFilter): Facet {
  if (f.kind === "level") return "level";
  return f.kind === "source" ? f.key : `.${f.key}`;
}
export const valueOf = (f: FieldFilter): string => f.kind === "level" ? f.level : f.value;
export const threshold = (f: FieldFilter): boolean => f.kind === "level" && f.op === ">=";

export function exactFilter(facet: Facet, value: string, exclude = false): FieldFilter {
  const flag = exclude ? { exclude: true as const } : {};
  if (facet === "level") return { kind: "level", op: "=", level: value as LevelValue, ...flag };
  if (facet === "pod" || facet === "container" || facet === "namespace") return { kind: "source", key: facet, value, ...flag };
  return { kind: "field", key: facet.slice(1), value, ...flag };
}

/** A pod is namespaced, even when its name happens to be unique in the current buffer. */
export const sourceValue = (src: LogSource, key: SourceKey): string => key === "pod" ? `${src.namespace}/${src.pod}` : src[key];

/** A single chip typed into RE search. Ordinary searches (including logfmt text) stay searches. */
export function parseFieldFilter(text: string): FieldFilter | null {
  const t = text.trim();
  const lv = /^(?:level|lvl)\s*(>=|!=|=)\s*([A-Za-z]+)$/i.exec(t);
  if (lv) {
    const level = levelOf(lv[2]);
    if (lv[2].toLowerCase() === "none" && lv[1] !== ">=") return exactFilter("level", "none", lv[1] === "!=");
    if (!level) return null;
    return lv[1] === ">=" ? { kind: "level", op: ">=", level } : exactFilter("level", level, lv[1] === "!=");
  }
  const f = /^\.([A-Za-z0-9_@][A-Za-z0-9_.@/-]{0,127})\s*(!=|=)\s*(.*)$/.exec(t);
  return f ? exactFilter(`.${f[1]}`, f[3].replace(/^"(.*)"$/, "$1"), f[2] === "!=") : null;
}

export const filterLabel = (f: FieldFilter): string => `${facetOf(f)}${threshold(f) ? ">=" : f.exclude ? "!=" : "="}${valueOf(f)}`;

export const sameFilter = (a: FieldFilter, b: FieldFilter): boolean =>
  facetOf(a) === facetOf(b) && valueOf(a) === valueOf(b) && threshold(a) === threshold(b) && a.exclude === b.exclude;

function matches(f: FieldFilter, e: ParsedLine, src?: LogSource): boolean {
  if (f.kind === "level") {
    const l = effectiveLevel(e);
    return f.op === "=" ? (l ?? "none") === f.level : l !== undefined && RANK[l] >= RANK[f.level];
  }
  if (f.kind === "source") return !!src && sourceValue(src, f.key) === f.value;
  for (const [k, v] of e.fields ?? []) if (k === f.key && v === f.value) return true;
  return /^(msg|message)$/i.test(f.key) && e.msg === f.value;
}

/** Excluding a value keeps lines without that field. */
export const passes = (f: FieldFilter, e: ParsedLine, src?: LogSource): boolean => matches(f, e, src) !== !!f.exclude;

/** Alternatives within one facet, intersection across facets. Exclusions and thresholds always narrow. */
export function chipPredicate(filters: readonly FieldFilter[]): ((e: ParsedLine, src?: LogSource) => boolean) | null {
  if (!filters.length) return null;
  const includes = new Map<Facet, FieldFilter[]>();
  const required: FieldFilter[] = [];
  for (const f of filters) {
    if (f.exclude || threshold(f)) required.push(f);
    else {
      const facet = facetOf(f);
      const group = includes.get(facet);
      if (group) group.push(f);
      else includes.set(facet, [f]);
    }
  }
  const groups = [...includes.values()];
  return (e, src) => {
    for (const f of required) if (!passes(f, e, src)) return false;
    for (const group of groups) {
      let found = false;
      for (const f of group) if (matches(f, e, src)) { found = true; break; }
      if (!found) return false;
    }
    return true;
  };
}
