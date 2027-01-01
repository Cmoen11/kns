import type { TraceIndex } from "./trace-search";

// A trace can query only an explicitly selected, already open index in the same context.
// Closing or switching an OpenSearch pane drops its entry. Never open a connection here.
const active = new Set<TraceIndex>();
export function exposeTraceIndex(index: TraceIndex) {
  active.add(index);
  return () => { active.delete(index); };
}

export function traceIndices(context: string): TraceIndex[] {
  return [...active].filter((i) => i.context === context);
}
