// A search is one pass over live snapshots, then lists for missing kinds with a scoped retry.
// It has no background index. Closing the palette or leaving free text cancels the whole pass.
import { tableScopes } from "../actions/scopes";
import { canWhy } from "../diag/why-model";
import type { ApiResource, Row, TableQuery } from "../ipc/types";
import { gvrKey } from "../store/aliases";
import type { Tables, TablesOptions } from "../store/tables";

export type ReadIntent = "logs" | "why";
export const OBJECT_QUERY_MIN = 2;

export function objectQuery(text: string) {
  const words = text.trim().split(/\s+/);
  const read = (word: string): word is ReadIntent => word === "logs" || word === "why";
  let intent: ReadIntent | undefined;
  if (words.length > 1) {
    const first = words[0].toLowerCase();
    const last = words[words.length - 1].toLowerCase();
    if (read(first)) {
      intent = first;
      words.shift();
    } else if (read(last)) {
      intent = last;
      words.pop();
    }
  }
  const path = words.find((word) => word.includes("/"));
  const namespace = path?.split("/")[0].toLowerCase();
  return {
    intent, target: words.join(" "), enabled: text.trim().length >= OBJECT_QUERY_MIN,
    namespace: namespace && /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/.test(namespace) ? namespace : undefined,
  };
}

export function supports(r: ApiResource, intent?: ReadIntent): boolean {
  if (intent === "why") return canWhy(r.gvr);
  if (intent === "logs") return tableScopes({ resource: r.gvr.resource, namespaced: r.namespaced }).includes("can.logs");
  return true;
}

/** An exact name is unambiguous even if longer pod names also match it. A potentially
 * incomplete list must not implicitly choose a target for a direct read. */
export function needsChoice(rows: readonly { label: string }[], target: string, pending: boolean): boolean {
  if (pending || rows.length <= 1) return pending;
  const terms = target.toLowerCase().split(/\s+/).map((term) => term.slice(term.lastIndexOf("/") + 1));
  const exact = (row: { label: string }) => terms.includes(row.label.toLowerCase());
  return !exact(rows[0]) || rows.some((row, i) => i > 0 && exact(row));
}

interface SearchInput {
  context: string;
  namespace?: string;
  fallback: string[];
  local: ReturnType<Tables["live"]>;
  limited: (r: ApiResource) => boolean;
}

export interface KindResult {
  resource: ApiResource;
  rows: readonly Row[];
  query?: TableQuery;
  limited: boolean;
  problem?: "forbidden" | "error";
}

/** A local selector is useful immediately but cannot rule out other hits. */
export function planKind(r: ApiResource, input: SearchInput): KindResult {
  const { context, namespace, fallback, local } = input;
  const limited = r.namespaced && !namespace && fallback.length > 0 && input.limited(r);
  const desired = namespace ? [namespace] : limited ? fallback : [];
  const query: TableQuery = { context, gvr: r.gvr };
  if (desired.length === 1) query.namespace = desired[0];
  else if (desired.length > 1) query.namespaces = desired;
  const rows = new Map<string, Row>();
  const covered = new Set<string>();
  let all = false;
  for (const { query: q, snapshot } of local) {
    if (q.context !== context || gvrKey(q.gvr) !== gvrKey(r.gvr)) continue;
    for (const row of snapshot.rows) rows.set(row.uid, row);
    if (q.labelSelector || q.fieldSelector) continue;
    if (q.namespace) covered.add(q.namespace);
    else if (q.namespaces?.length) q.namespaces.forEach((n) => covered.add(n));
    else all = true;
  }
  const complete = all || (desired.length > 0 && desired.every((n) => covered.has(n)));
  const restrict = namespace || (limited && !all);
  const visible = [...rows.values()].filter((row) => !restrict || desired.includes(row.namespace ?? ""));
  return { resource: r, rows: visible, limited: limited && !all, query: complete ? undefined : query };
}

/** First snapshot only, including synchronous backends. After a refusal, retry only in the
 * same context's team/history namespaces. A failed kind must not hide successful ones. */
export function collect(
  initial: KindResult[],
  input: SearchInput,
  subscribe: TablesOptions["subscribe"],
  refused: (r: ApiResource) => void,
  update: (results: KindResult[]) => void,
): () => void {
  let results = initial;
  const pending = new Set<() => void>();
  function request(i: number, kind: KindResult) {
    const query = kind.query;
    if (!query) return;
    const cancel = () => {
      if (!pending.delete(cancel)) return;
      clearTimeout(timeout);
      stop?.();
    };
    const complete = (next: KindResult) => {
      if (!pending.has(cancel)) return;
      cancel();
      results = results.slice();
      results[i] = next;
      update(results);
      if (next.query) request(i, next);
    };
    let stop: (() => void) | undefined;
    pending.add(cancel);
    const timeout = setTimeout(() => complete({ ...kind, query: undefined, problem: "error" }), 8000);
    try {
      stop = subscribe(query, (e) => {
        if (!pending.has(cancel)) return;
        if (e.type === "snapshot") complete({ ...kind, query: undefined, rows: e.rows });
        if (e.type !== "state" || (e.state !== "forbidden" && e.state !== "error")) return;
        if (e.state === "forbidden" && kind.resource.namespaced && !query.namespace && !query.namespaces) {
          refused(kind.resource);
          if (input.fallback.length) return complete(planKind(kind.resource, { ...input, limited: () => true }));
        }
        complete({ ...kind, query: undefined, problem: e.state });
      });
      if (!pending.has(cancel)) stop();
    } catch {
      complete({ ...kind, query: undefined, problem: "error" });
    }
  }
  initial.forEach((kind, i) => request(i, kind));
  return () => pending.forEach((cancel) => cancel());
}

export function coverage(results: KindResult[], namespace: string | undefined, fallback: string[]): string {
  const limited = results.some((r) => r.limited);
  const denied = results.some((r) => r.problem === "forbidden");
  const failed = results.some((r) => r.problem === "error");
  const pending = results.some((r) => r.query);
  const scope = namespace || (limited ? (fallback.length === 1 ? fallback[0] : `${fallback.length} known namespaces`) : "");
  if (!results.length) return "Object search unavailable";
  if (!pending && results.every((r) => r.problem && !r.rows.length)) {
    return denied ? "No list access · Try namespace/name in a namespace you can access" : "Could not load objects";
  }
  const mixed = limited && results.some((r) => r.resource.namespaced && !r.limited && !r.problem);
  const parts = [mixed ? "Scope varies by kind" : scope ? `Searching ${scope} only` : "All namespaces"];
  if (pending) parts.push(scope ? "Loading…" : "Searching…");
  if (limited || denied) parts.push("Limited access");
  if (failed) parts.push("Some kinds unavailable");
  return parts.join(" · ");
}

/** Validate against the same namespace lease that the destination table will use. This also
 * catches a delete/recreate with the same name. No extra get permission or Secret body needed. */
export function checkTarget(hub: Tables, query: TableQuery, row: Row): Promise<string | null> {
  const lease = hub.acquire(query);
  return new Promise((resolve) => {
    const finish = (message: string | null) => {
      clearTimeout(timer);
      off();
      lease.release();
      resolve(message);
    };
    const check = () => {
      const snap = hub.get(lease.key);
      if (snap.stale) return;
      if (snap.state === "forbidden") return finish(`Access denied to ${query.gvr.resource} in ${query.namespace ?? query.context}.`);
      if (snap.state === "error") return finish(snap.message || `Could not verify ${row.name}.`);
      if (snap.state !== "live" || !snap.synced) return;
      // A permission change may have arrived since the last animation-frame snapshot.
      if (!hub.live(query.context).some((e) => e.snapshot.key === lease.key)) return;
      const current = hub.rowByUid(lease.key, row.uid);
      // A newly added row can exist in the mutable map a frame before the grid sees it.
      if (current && !snap.rows.some((r) => r.uid === row.uid)) return;
      finish(current && current.name === row.name && current.namespace === row.namespace ? null : `${row.name} is gone or was replaced. Search again.`);
    };
    const off = hub.subscribe(lease.key, check);
    const timer = setTimeout(() => finish(`Could not verify ${row.name}. Try again.`), 8000);
    check();
  });
}
