import type { DuelBackend, DuelRequest, DuelResult, Forward, Json } from "../ipc/types";

export const MAX_CASES = 20;
const MAX_DIFFS = 100;
export const MAX_IGNORED = 512;

export interface TestCase { path: string; ignore: string }
export interface Suites { cases: Record<string, TestCase[]> }
export interface Run extends TestCase { result?: DuelResult; error?: string }
export interface Change {
  field: string;
  cluster: string;
  local: string;
  /** JSON pointer that can be added to this case's exclusions directly. */
  pointer?: string;
}
export interface Comparison {
  outcome: "Match" | "Different" | "HTTP error" | "Unavailable" | "Partial";
  changes: Change[];
  count: number;
  ignored: number;
  redacted: number;
  unsafeNumber: boolean;
  json: boolean;
}

export function suiteKey(f: Pick<Forward, "context" | "target" | "remotePort">): string {
  const t = f.target;
  const kind = t.kind === "workload" ? [t.gvr.group, t.gvr.resource] : t.kind;
  // A service's suite survives restarting its forward with a different local port.
  return JSON.stringify([f.context, t.namespace, kind, t.name, f.remotePort]);
}

export function pathIssue(path: string): string | undefined {
  if (!/^\/(?!\/)[!-~]*$/.test(path) || path.includes("#") || path.length > 2048) {
    return "Use a path like /api/orders/123 with no host, spaces or fragment.";
  }
  let decoded: string;
  try { decoded = decodeURIComponent(path); }
  catch { return "Check the URL encoding in the path."; }
  if (decoded.startsWith("//") || /[\\\x00-\x1f\x7f-\x9f]/.test(decoded)) return "Use a valid HTTP path.";
  if (/[?&;][^=&;]*(password|passwd|token|secret|auth|credential|cookie|key|signature|\bsig)\b/i.test(decoded)) {
    return "Remove credentials from the test path.";
  }
  return undefined;
}

export function selectors(ignore: string): string[] {
  return [...new Set(ignore.split(",").map((v) => v.trim()).filter(Boolean))];
}

export function ignoreIssue(ignore: string): string | undefined {
  if (ignore.length > MAX_IGNORED || /[\x00-\x1f\x7f]/.test(ignore)) return "Shorten the ignored fields.";
  if (selectors(ignore).some((v) => v.startsWith("/") && /~(?![01])/.test(v))) {
    return "Escape ~ as ~0 and / as ~1 inside a JSON pointer segment.";
  }
  return undefined;
}

export function readSuites(data: unknown): Suites {
  const cases: Record<string, TestCase[]> = Object.create(null);
  if (!data || typeof data !== "object" || !("cases" in data) || !data.cases || typeof data.cases !== "object") return { cases };
  for (const [key, rows] of Object.entries(data.cases)) {
    if (!key.startsWith("[") || !Array.isArray(rows)) continue;
    const suite = new Map<string, TestCase>();
    for (const row of rows) {
      if (!row || typeof row.path !== "string" || typeof row.ignore !== "string" || pathIssue(row.path) || ignoreIssue(row.ignore)) continue;
      suite.set(row.path, { path: row.path, ignore: row.ignore });
      if (suite.size >= MAX_CASES) break;
    }
    if (suite.size) cases[key] = [...suite.values()];
  }
  return { cases };
}

export function updateSuite(state: Suites, key: string, test: TestCase, remove = false): Suites {
  const cases = { ...state.cases };
  const list = cases[key] ?? [];
  const i = list.findIndex((row) => row.path === test.path);
  if (remove) {
    cases[key] = list.filter((row) => row.path !== test.path);
    if (!cases[key].length) delete cases[key];
  } else {
    if (pathIssue(test.path) || ignoreIssue(test.ignore) || (i < 0 && list.length >= MAX_CASES)) return state;
    const safe = { path: test.path, ignore: test.ignore };
    cases[key] = i < 0 ? [...list, safe] : list.map((row, index) => i === index ? safe : row);
  }
  return { cases };
}

/** Stop between requests and drop late results when the pane goes away. No retries. */
export async function runCases(
  backend: DuelBackend, endpoints: Omit<DuelRequest, "path">, list: readonly TestCase[], signal: AbortSignal, onResult: (r: Run) => void,
): Promise<void> {
  for (const { path, ignore } of list.slice(0, MAX_CASES)) {
    if (signal.aborted) break;
    let row: Run;
    try {
      const result = await backend.duelGet({ ...endpoints, path });
      row = { path, ignore, result };
    } catch (e) {
      const error = e && typeof e === "object" && "message" in e ? String(e.message) : String(e);
      row = { path, ignore, error };
    }
    if (!signal.aborted) onResult(row);
    // A rejected command means the target is no longer valid. Per-side HTTP errors are results.
    if (row.error) break;
  }
}

const segment = (name: string) => name.replace(/~/g, "~0").replace(/\//g, "~1");
const preview = (v: Json | undefined): string => {
  if (v === undefined) return "— missing —";
  try {
    const s = JSON.stringify(v);
    return s.length > 512 ? s.slice(0, 512) + "…" : s;
  } catch {
    return "Nested value too deep to preview";
  }
};
const own = (obj: Record<string, Json>, key: string) => Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
const object = (v: Json | undefined): v is Record<string, Json> => !!v && typeof v === "object" && !Array.isArray(v);

export function compare(result: DuelResult, ignore: string): Comparison {
  const { cluster, local } = result;
  const out: Comparison = { outcome: "Unavailable", changes: [], count: 0, ignored: 0, redacted: 0, unsafeNumber: false, json: false };
  if ("error" in cluster || "error" in local) return out;
  out.redacted = cluster.redactions + local.redactions;
  const skip = new Set(selectors(ignore));
  const add = (field: string, a: Json | undefined, b: Json | undefined, pointer?: string) => {
    if (++out.count <= MAX_DIFFS) out.changes.push({ field, cluster: preview(a), local: preview(b), pointer });
  };
  if (cluster.status !== local.status) add("HTTP status", cluster.status, local.status);
  const visit = (a: Json | undefined, b: Json | undefined, path: string, depth = 0): void => {
    // A text/plain response can still parse as deeply nested JSON in the browser.
    if (depth > 128) {
      out.outcome = "Partial";
      return;
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const child = path + "/" + i;
        if (skip.has(child)) out.ignored++;
        else visit(a[i], b[i], child, depth + 1);
      }
    } else if (object(a) && object(b)) {
      for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
        const child = path + "/" + segment(key);
        if ((!key.startsWith("/") && skip.has(key)) || skip.has(child)) out.ignored++;
        else visit(own(a, key), own(b, key), child, depth + 1);
      }
    } else {
      if ([a, b].some((v) => typeof v === "number" && (!Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v))))) {
        out.unsafeNumber = true;
      }
      if (a !== b) add(path || "Body", a, b, path && !path.includes(",") && path === path.trim() ? path : undefined);
    }
  };
  let pair: [Json, Json] | undefined;
  try { pair = [JSON.parse(cluster.body), JSON.parse(local.body)]; }
  catch { /* Text response on either side. */ }
  if (pair) {
    out.json = true;
    visit(pair[0], pair[1], "");
  } else if (cluster.body !== local.body) {
    const a = cluster.body.split("\n"), b = local.body.split("\n");
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (a[i] !== b[i]) add("Line " + (i + 1), a[i], b[i]);
    }
  }
  if (out.outcome === "Partial") return out;
  out.outcome = out.count ? "Different"
    : cluster.status < 200 || cluster.status >= 300 ? "HTTP error"
    : out.redacted || out.unsafeNumber ? "Partial" : "Match";
  return out;
}
