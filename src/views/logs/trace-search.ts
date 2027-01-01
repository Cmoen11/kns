// One-shot reads. Keep only the exact matches in memory and release the watch or log stream
// as soon as its snapshot/end arrives, the dialog closes, or another search supersedes it.
import type { Backend, Row, Unsubscribe } from "../../ipc/types";
import { matchesId, type EvidenceLine, type TraceQuery } from "./investigation";
import { MAX_PODS, sourceKey, TAIL_LINES } from "./targets";
import { parseStamp } from "./time";

const PODS = { group: "", version: "v1", resource: "pods" };
const LIMIT = 500;
const TIMEOUT_MS = 6_000;

type Reader = Pick<Backend, "subscribeTable" | "podsFor" | "streamLogs">;

export interface TraceSearch {
  lines: EvidenceLine[];
  summary: string;
  issues: string[];
}

export const errorText = (e: unknown) => e && typeof e === "object" && "message" in e ? String(e.message) : String(e);

/** Handles a synchronous first event and an asynchronous unsubscribe on equal terms. */
function readOnce<T>(
  signal: AbortSignal, subscribe: (ok: (value: T) => void, fail: (reason: unknown) => void) => Unsubscribe | void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(new Error("Cancelled"));
    let done = false, stop: Unsubscribe | void;
    function finish() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      stop?.();
    }
    function abort() { finish(); reject(new Error("Cancelled")); }
    const timer = setTimeout(() => { finish(); reject(new Error("Timed out")); }, TIMEOUT_MS);
    signal.addEventListener("abort", abort);
    try {
      stop = subscribe((value) => { finish(); resolve(value); }, (reason) => { finish(); reject(reason); });
      if (done) stop?.();
    } catch (error) {
      finish();
      reject(error);
    }
  });
}

function group(r: Row): string {
  return r.labels?.["app.kubernetes.io/name"] || r.labels?.app || r.owners?.[0]?.name || r.name;
}

/** Prefer one pod of each workload before additional replicas. */
function candidates(rows: Row[], known: Set<string>): Row[] {
  const primary: Row[] = [], replicas: Row[] = [];
  const seen = new Set(rows.filter((r) => known.has(r.name)).map(group));
  for (const row of rows) {
    if (known.has(row.name) || row.deleting) continue;
    const name = group(row);
    (seen.has(name) ? replicas : primary).push(row);
    seen.add(name);
  }
  return primary.concat(replicas);
}

function matches(line: EvidenceLine, q: TraceQuery) {
  return matchesId(line, q.key, q.id) || matchesId(line, q.key, q.second);
}

export async function searchNamespace(
  b: Reader, context: string, namespace: string, q: TraceQuery, buffered: readonly EvidenceLine[], signal: AbortSignal,
): Promise<TraceSearch> {
  if (!context || !/^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/.test(namespace)) throw new Error("Choose a single namespace.");
  if (!q.key || !q.id) throw new Error("Enter a field and an ID.");
  const rows = await readOnce<Row[]>(signal, (ok, fail) => b.subscribeTable({ context, gvr: PODS, namespace }, (event) => {
    if (event.type === "snapshot") ok(event.rows.filter((r) => r.namespace === namespace));
    if (event.type === "state" && (event.state === "error" || event.state === "forbidden")) fail(event.message || event.state);
  }));
  const local = buffered.filter((l) => l.namespace === namespace);
  const known = new Set(local.map((l) => l.pod));
  const selected = candidates(rows, known);
  const chosen = selected.slice(0, MAX_PODS);
  const lines: EvidenceLine[] = [], issues: string[] = [];
  let checked = 0, scanned = 0, omitted = 0;
  if (chosen.length < selected.length) issues.push(`Sampled ${chosen.length} of ${selected.length} other pods. Open merged logs for specific pods.`);
  async function readPod(row: Row) {
    try {
      const pods = await readOnce<Awaited<ReturnType<Reader["podsFor"]>>>(signal, (ok, fail) => {
        b.podsFor({ context, gvr: PODS, namespace, name: row.name }, row.uid).then(ok, fail);
      });
      const pod = pods.find((p) => p.name === row.name && p.namespace === namespace && (!p.uid || p.uid === row.uid));
      if (!pod?.containers.length) throw new Error("No matching pod or regular containers");
      if (pod.containers.length > 2) issues.push(row.name + " · sampled the first two containers.");
      for (const container of pod.containers.slice(0, 2)) {
        const target = { namespace, pod: pod.name, container };
        try {
          await readOnce<void>(signal, (ok, fail) => b.streamLogs({
            context, targets: [target], follow: false, parse: true, tailLines: TAIL_LINES, sinceSeconds: 900,
          }, (e) => {
            if (signal.aborted) return;
            if (e.type === "end") return ok();
            if (e.type === "error") return fail(e.message);
            for (const l of e.lines) {
              if (l.pod !== target.pod || l.container !== target.container) continue;
              scanned++;
              const ms = parseStamp(l.ts)?.ms;
              const line = { ...l, namespace, ms: ms ?? 0, service: group(row), node: pod.node };
              if (!matches(line, q)) continue;
              if (ms === undefined || lines.length >= LIMIT) omitted++;
              else lines.push(line);
            }
          }));
          checked++;
        } catch (e) {
          if (!signal.aborted) issues.push(sourceKey(target) + " · " + errorText(e));
        }
      }
    } catch (e) {
      if (!signal.aborted) issues.push(row.name + " · " + errorText(e));
    }
  }
  // At most four reads in flight. One forbidden or terminated pod does not discard other evidence.
  for (let i = 0; i < chosen.length && !signal.aborted; i += 4) await Promise.all(chosen.slice(i, i + 4).map(readPod));
  if (omitted) issues.push(`${omitted} more matches exceeded the limit or lacked a timestamp.`);
  return { lines, summary: `${namespace} · ${scanned} lines read · ${checked} container reads completed · ${lines.length} matches`, issues };
}

export interface TraceIndex {
  context: string;
  session: string;
  name: string;
  index: string;
}

export async function searchIndex(
  b: Pick<Backend, "searchDocs">, context: string, target: TraceIndex, q: TraceQuery, signal: AbortSignal,
): Promise<TraceSearch> {
  if (!context || context !== target.context) throw new Error("Search context changed.");
  if (!q.id || !/^[a-zA-Z0-9_@][a-zA-Z0-9_.@-]{0,127}$/.test(q.key)) throw new Error("Enter an ID and a valid index field.");
  const keys = new Set([q.key, q.key.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase()), q.key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())]);
  const should = [...keys].flatMap((key) => [key, key + ".keyword"].flatMap((field) =>
    [q.id, q.second].filter(Boolean).map((v) => ({ term: { [field]: v } }))));
  const hits = await readOnce<Awaited<ReturnType<Backend["searchDocs"]>>>(signal, (ok, fail) => {
    b.searchDocs({
      session: target.session, index: target.index, dsl: JSON.stringify({ query: { bool: { should, minimum_should_match: 1 } } }),
      from: 0, size: 200, desc: false,
    }).then(ok, fail);
  });
  const lines: EvidenceLine[] = [], issues: string[] = [];
  for (const hit of hits.hits) {
    const fields: [string, string][] = [];
    hits.columns.forEach((key, i) => { const v = hit.values[i]; if (v != null) fields.push([key, v]); });
    const map = new Map(fields);
    const ms = parseStamp(map.get("@timestamp") || map.get("timestamp") || map.get("time") || "")?.ms;
    if (ms === undefined) continue;
    const line: EvidenceLine = {
      fields, ms, namespace: map.get("kubernetes.namespace_name") ?? "", pod: map.get("kubernetes.pod_name") ?? "",
      container: map.get("kubernetes.container_name") ?? "", msg: map.get("message") ?? map.get("msg"), text: hit.source,
      document: hit.index + "/" + hit.id,
    };
    if (matches(line, q)) lines.push(line);
  }
  if (!hits.totalExact || (hits.total ?? 0) > hits.hits.length) issues.push("Only the first page of search hits was read (up to 200).");
  if (lines.length < hits.hits.length) issues.push(`${hits.hits.length - lines.length} hits lacked an exact ID or a readable timestamp.`);
  return { lines, issues, summary: `${target.name} · ${target.index} · ${lines.length} matches` };
}
