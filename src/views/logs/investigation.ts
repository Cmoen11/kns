// Read a bounded snapshot only when a tool opens. A status filter hiding the successful
// requests (or a level filter hiding the rest of a trace) must not remove the comparison group.
import type { LogLevel, PodRef } from "../../ipc/types";
import { LINE, type LogSession } from "./session";
import type { LogSource } from "./structured";

export interface EvidenceLine extends LogSource {
  seq?: number;
  ms: number;
  node?: string;
  service?: string;
  /** Set only for a hit from an existing OpenSearch connection. */
  document?: string;
  text: string;
  level?: LogLevel;
  msg?: string;
  fields?: [string, string][];
}

export interface LogSnapshot {
  lines: EvidenceLine[];
  selected?: EvidenceLine;
  skipped: number;
}

export function snapshotLogs(s: LogSession, pods: readonly PodRef[], maxEntries = 20_000): LogSnapshot {
  const nodes = new Map(pods.map((p) => [p.namespace + "/" + p.name, p.node]));
  const first = Math.max(s.ring.first, s.ring.nextSeq - maxEntries);
  const lines: EvidenceLine[] = [];
  let selected: EvidenceLine | undefined;
  function take(seq: number) {
    const e = s.ring.get(seq);
    if (!e || e.kind !== LINE) return;
    const source = s.sources[e.src];
    if (!source) return;
    const { namespace, pod, container } = source;
    const line: EvidenceLine = {
      seq, ms: e.ms, namespace, pod, container, node: nodes.get(namespace + "/" + pod),
      text: e.text, msg: e.msg, level: e.plevel, fields: e.fields,
    };
    if (seq === s.cursor) selected = line;
    lines.push(line);
  }
  if (s.cursor !== null && s.cursor < first) take(s.cursor);
  for (let seq = first; seq < s.ring.nextSeq; seq++) take(seq);
  return { lines, selected, skipped: s.bufferedLines - lines.length };
}

const keyOf = (k: string) => k.toLowerCase().replace(/[._-]/g, "");
const ID_KEYS = ["traceid", "correlationid", "requestid", "xrequestid", "orderid"];
const PRIVATE = /passw|passwd|credential|secret|token|signature|authorization|authkey|cookie|apikey|privatekey|session|email|headers?|body/i;
const STATUS = /^(?:status|statuscode|httpstatus|httpstatuscode|httpresponsestatuscode|responsestatus|responsestatuscode)$/;
const METHOD = /^(?:method|httpmethod|httprequestmethod|requestmethod)$/;
const PATH = /^(?:path|route|httproute|httppath|httptarget|urlpath|requestpath|requesturi|uri)$/;
const NOISE = /^(?:time|timestamp|@timestamp|ts|msg|message|duration.*|elapsed.*|latency.*|dur|level|error|stack.*|exception.*|id|spanid|parentid)$/;

function value(line: EvidenceLine, key: RegExp): string | undefined {
  return line.fields?.find(([k, v]) => v && key.test(keyOf(k)))?.[1];
}

export const serviceOf = (line: EvidenceLine): string =>
  value(line, /^(?:service|servicename|app|application)$/) || line.service || line.pod || line.document || "unknown";

export interface RequestLine {
  line: EvidenceLine;
  method: string;
  path: string;
  status: number;
}

/** Also recognise common access logs, e.g. "GET /foo HTTP/1.1" 200 and GET /foo 200. */
export function requestOf(line: EvidenceLine): RequestLine | undefined {
  const raw = value(line, STATUS);
  const path = value(line, PATH);
  const method = value(line, METHOD);
  const http = raw && path ? null : /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/[^\s"]*)(?:\s+HTTP\/[.\d]+)?["']?\s+(\d{3})\b/i.exec(line.text.slice(0, 2048));
  const code = raw ?? http?.[3];
  if (!code || !/^[2-5]\d\d$/.test(code)) return;
  return {
    line, status: Number(code), method: (method ?? http?.[1] ?? "").toUpperCase(),
    path: (path ?? http?.[2] ?? "").split(/[?#]/, 1)[0],
  };
}

export const failed = (r: RequestLine): boolean => r.status >= 400;
export const successful = (r: RequestLine): boolean => r.status < 300;

export function pickRequest(requests: readonly RequestLine[], selected?: EvidenceLine): RequestLine | undefined {
  const current = selected && requests.find((r) => r.line === selected);
  if (current) return current;
  for (let i = requests.length - 1; i >= 0; i--) if (failed(requests[i])) return requests[i];
  return requests[requests.length - 1];
}

export interface Difference {
  field: string;
  value: string;
  bad: number;
  good: number;
  gap: number;
  example: RequestLine;
  control?: RequestLine;
}

function dimensions(line: EvidenceLine, add: (k: string, v: string) => void) {
  add("Pod", line.namespace + "/" + line.pod);
  add("Container", line.container);
  if (line.node) add("Node", line.node);
  for (const [k, v] of line.fields ?? []) {
    const key = keyOf(k);
    if (!v || v.length > 128 || k.length > 64 || PRIVATE.test(key) || NOISE.test(key) ||
      ID_KEYS.includes(key) || STATUS.test(key) || METHOD.test(key) || PATH.test(key)) continue;
    add("." + k, v);
  }
}

/** Percentage-point gaps, with explicit sample sizes. No independence or causal assumption.
 * Repeated fields count once per record. Drop entire high-cardinality dimensions. */
export function contrast(requests: readonly RequestLine[], path: string, method: string) {
  const groups = new Map<string, Map<string, Difference> | null>();
  let bad = 0, good = 0, other = 0, capped = false;
  let example: RequestLine | undefined, control: RequestLine | undefined;
  for (const r of requests) {
    if ((path && r.path !== path) || (method && r.method !== method)) continue;
    const isBad = failed(r);
    if (isBad) { bad++; example = r; }
    else if (successful(r)) { good++; control = r; }
    else { other++; continue; }
    dimensions(r.line, (field, v) => {
      let values = groups.get(field);
      if (values === null) return;
      if (!values) {
        if (groups.size === 96) { capped = true; return; }
        groups.set(field, values = new Map());
      }
      let d = values.get(v);
      if (!d) {
        if (values.size === 128) { groups.set(field, null); capped = true; return; }
        values.set(v, d = { field, value: v, bad: 0, good: 0, gap: 0, example: r });
      }
      if (isBad && (!d.bad || d.example !== r)) { d.bad++; d.example = r; }
      if (!isBad && d.control !== r) { d.good++; d.control = r; }
    });
  }
  const differences: Difference[] = [];
  if (bad && good) for (const values of groups.values()) {
    if (!values) continue;
    for (const d of values.values()) {
      d.gap = d.bad / bad - d.good / good;
      if (d.gap > 0) differences.push(d);
    }
  }
  differences.sort((a, b) => b.gap - a.gap || b.bad - a.bad || a.field.localeCompare(b.field));
  return { bad, good, other, example, control, differences, capped };
}

export interface TraceQuery {
  key: string;
  id: string;
  second: string;
}

export function idsOf(line?: EvidenceLine): [string, string][] {
  return (line?.fields ?? []).filter(([k, v]) => !!v && ID_KEYS.includes(keyOf(k)))
    .sort(([a], [b]) => ID_KEYS.indexOf(keyOf(a)) - ID_KEYS.indexOf(keyOf(b)));
}

/** Prefer an explicit field, then the cursor's ID field. Without a cursor, use the latest
 * failed request carrying an ID, or the latest ID. A bare argument means traceId. */
export function traceQuery(snap: LogSnapshot, args: readonly string[]): TraceQuery {
  const [a = "", second = ""] = args;
  const eq = a.indexOf("=");
  if (eq > 0) return { key: a.slice(0, eq).replace(/^\./, ""), id: a.slice(eq + 1), second };
  if (a) return { key: "traceId", id: a, second };
  let selected = idsOf(snap.selected)[0];
  if (!snap.selected) for (let i = snap.lines.length - 1; i >= 0; i--) {
    const line = snap.lines[i];
    const id = idsOf(line)[0];
    if (!id) continue;
    selected ??= id;
    const request = requestOf(line);
    if (request && failed(request)) { selected = id; break; }
  }
  return { key: selected?.[0] ?? "traceId", id: selected?.[1] ?? "", second };
}

export function matchesId(line: EvidenceLine, key: string, id: string): boolean {
  if (!key || !id) return false;
  const normalized = keyOf(key);
  return line.fields?.some(([k, v]) => v === id && keyOf(k) === normalized) ?? false;
}

/** Order by observed timestamps only. A tie retains input order. */
export function timeline(lines: readonly EvidenceLine[], key: string, id: string): EvidenceLine[] {
  return lines.filter((line) => matchesId(line, key, id)).sort((a, b) => a.ms - b.ms);
}

export function eventLabel(line: EvidenceLine): string {
  const req = requestOf(line);
  const action = value(line, /^(?:operation|operationname|event|spanname|action)$/) || line.msg;
  const http = req && [req.method, req.path, req.status].filter(Boolean).join(" ");
  return [action, http].filter(Boolean).join(" · ") || line.text;
}

/** The first observed difference in order, operation, path, status or severity. IDs and
 * elapsed times are expected to differ and are excluded from the comparison. */
export function divergence(a: readonly EvidenceLine[], b: readonly EvidenceLine[]): number | null {
  const signature = (l: EvidenceLine) => {
    const req = requestOf(l);
    const action = value(l, /^(?:operation|operationname|event|spanname|action)$/) || l.msg;
    return JSON.stringify([serviceOf(l), l.level, req?.method, req?.path, req?.status, action]);
  };
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (signature(a[i]) !== signature(b[i])) return i;
  return a.length === b.length ? null : Math.min(a.length, b.length);
}
