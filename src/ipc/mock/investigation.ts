// Browser-demo evidence only. No live backend, filesystem or workspace panels.
import type { IncidentPanel, Json, ObjRef } from "../types";
import type { MockCallResult } from "./agents";
import { mockBackend } from "../mock";
import { contrast, divergence, requestOf, serviceOf, timeline, type EvidenceLine } from "../../views/logs/investigation";

type Args = Record<string, unknown>;
const invalid = (message: string): MockCallResult => ({ ok: false, error: { code: "Invalid", message } });
const reply = (data: Args): MockCallResult => ({ ok: true, data: { simulated: true, ...data } as Json });

async function capture(refs: ObjRef[], tail: number, since: number): Promise<MockCallResult> {
  const [timelines, pack] = await Promise.all([
    Promise.all(refs.map((ref) => mockBackend.timeline(ref, since))),
    mockBackend.contextPack({ refs, logs: { tail, previous: false }, sections: ["diagnose", "logs"] }),
  ]);
  const at = Date.now();
  let filtered = 0;
  const panels: IncidentPanel[] = timelines.map((rows, i) => {
    const ref = refs[i];
    const allowed = rows.filter((row) => row.ref && row.ref.namespace === ref.namespace && row.ref.context === ref.context);
    filtered += rows.length - allowed.length;
    return {
      title: `Timeline · ${ref.namespace}/${ref.gvr.resource}/${ref.name}`, filter: `${since} min`,
      rows: allowed.map((row) => ({ at: Date.parse(row.at), source: row.source, body: row.what })),
    };
  });
  for (const part of pack.sections) {
    panels.push({ title: part.title, filter: "", rows: part.body.split("\n").filter(Boolean).map((body) => ({ at, source: "Snapshot", body })) });
  }
  const incident = await mockBackend.incidentMask({
    version: 1, title: `Simulated incident · ${refs.length} objects`, context: refs[0].context, at,
    redactions: pack.redactions.count, panels,
  });
  return reply({ incident, filtered, omittedTimelineRows: 0, unavailableTimelines: [], untrusted: ["incident.panels", "unavailableTimelines"] });
}

async function sample(refs: ObjRef[], tail: number) {
  const context = refs[0].context;
  const groups = await Promise.all(refs.map((ref) => mockBackend.podsFor(ref)));
  const pods = [...groups.map((g) => g[0]), ...groups.flatMap((g) => g.slice(1))].filter(Boolean);
  const selected = [...new Map(pods.map((p) => [`${p.namespace}/${p.name}`, p])).values()].slice(0, 8);
  const sources = selected.flatMap((p) => p.containers.slice(0, 2).map((container) => ({ namespace: p.namespace, pod: p.name, container })));
  const lines = (await Promise.all(sources.map((target) => new Promise<EvidenceLine[]>((resolve) => {
    const batch: EvidenceLine[] = [];
    mockBackend.streamLogs({ context, targets: [target], tailLines: tail, parse: true, follow: false }, (event) => {
      if (event.type === "lines") batch.push(...event.lines.map((l) => ({ ...l, namespace: target.namespace, ms: Date.parse(l.ts) })));
      else resolve(batch);
    });
  })))).flat();
  return { lines, meta: { context, tail, sources: sources.map((s) => ({ ...s, lines: tail })), lines: lines.length, skippedLines: 0, sampleLimited: true } };
}

export async function demoInvestigation(tool: string, args: Args, refs: ObjRef[]): Promise<MockCallResult> {
  const incident = tool === "capture_incident";
  const options = incident ? ["sinceMinutes"] : tool === "trace_request" ? ["id", "field", "compare"] : ["method", "path"];
  if (Object.keys(args).some((k) => !["refs", "tail", ...options].includes(k))) return invalid("unknown argument");
  const tail = args.tail ?? (incident ? 20 : 200);
  if (typeof tail !== "number" || !Number.isInteger(tail) || tail < 1 || tail > (incident ? 50 : 500)) return invalid("invalid tail");
  if (incident) {
    const since = args.sinceMinutes ?? 60;
    if (typeof since !== "number" || !Number.isInteger(since) || since < 1 || since > 1440) return invalid("invalid sinceMinutes");
    return capture(refs, tail, since);
  }
  if (tool === "contrast_logs") {
    const path = args.path ?? "", method = args.method ?? "";
    if (typeof path !== "string" || (path && !/^\/[^?#\s]{0,511}$/.test(path)) ||
        typeof method !== "string" || !/^[a-z]{0,16}$/i.test(method)) return invalid("invalid method or path");
    const { lines, meta } = await sample(refs, tail);
    const result = contrast(lines.flatMap((l) => requestOf(l) ?? []), path, method.toUpperCase());
    const differences = result.differences.slice(0, 25).map((d) => ({
      field: d.field, value: d.value, failed: d.bad, successful: d.good, gapPp: d.gap * 100,
    }));
    return reply({ ...meta, path, method: method.toUpperCase(), failed: result.bad, successful: result.good, redirects: result.other,
      differences, differenceCount: result.differences.length, capped: result.capped, untrusted: ["differences", "sources"] });
  }
  const field = args.field ?? "traceId", { id, compare } = args;
  const validId = (x: unknown): x is string => typeof x === "string" && /^[a-z0-9_./:-]{1,128}$/i.test(x);
  if (typeof field !== "string" || field.length > 32 || !/^(?:trace|request|xrequest|correlation|order|transaction|span)id$/i.test(field.replace(/[._-]/g, "")) ||
      !validId(id) || (compare != null && (!validId(compare) || compare === id))) return invalid("invalid field or identifiers");
  const { lines, meta } = await sample(refs, tail);
  const a = timeline(lines, field, id), b = compare ? timeline(lines, field, compare) : [];
  const diff = a.length && b.length ? divergence(a, b) : null;
  const events = (list: EvidenceLine[]) => list.slice(0, 40).map((l) => {
    const req = requestOf(l);
    return { ts: new Date(l.ms).toISOString(), namespace: l.namespace, pod: l.pod, container: l.container, service: serviceOf(l),
      operation: l.msg ?? "", method: req?.method ?? "", path: req?.path ?? "", status: req?.status ?? null, level: l.level ?? null, offsetMs: l.ms - list[0].ms };
  });
  return reply({ ...meta, field, id, compare: compare ?? null, events: events(a), comparisonEvents: events(b), eventCount: a.length,
    comparisonEventCount: b.length, eventsLimited: a.length > 40 || b.length > 40, firstDifference: diff == null ? null : diff + 1,
    missingTimestamp: 0, untrusted: ["events", "comparisonEvents", "sources"] });
}
