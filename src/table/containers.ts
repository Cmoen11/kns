// Rows of the containers view (docs/ux.md §12.5), built from the pod object's spec and status.
// Pure. Order is spec order: init, then containers, then ephemeral.
import type { Column, Json, Row } from "../ipc/types";

const col = (name: string, type = "string"): Column => ({ name, type, format: "", description: "", priority: 0 });

export const CONTAINER_COLUMNS: readonly Column[] = [
  col("Name"), col("State"), col("Ready", "boolean"), col("Restarts", "integer"), col("Type"), col("Image"), col("Ports"),
];

type Obj = { [k: string]: Json };
const obj = (v: Json | undefined): Obj | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? v : null);
const list = (v: Json | undefined): Obj[] => (Array.isArray(v) ? v.map(obj).filter((x): x is Obj => x !== null) : []);
const str = (v: Json | undefined): string | undefined => (typeof v === "string" ? v : undefined);

function stateOf(status: Obj | undefined): { word: string; since?: string } {
  const state = obj(status?.state);
  const running = obj(state?.running);
  if (running) return { word: "Running", since: str(running.startedAt) };
  const waiting = obj(state?.waiting);
  if (waiting) return { word: str(waiting.reason) ?? "Waiting" };
  const terminated = obj(state?.terminated);
  if (terminated) {
    const code = typeof terminated.exitCode === "number" ? terminated.exitCode : 0;
    return { word: code === 0 ? "Completed" : (str(terminated.reason) ?? "Error"), since: str(terminated.startedAt) };
  }
  return { word: "Waiting" };
}

function ports(c: Obj): string {
  return list(c.ports)
    .map((p) => (typeof p.containerPort === "number" ? `${p.containerPort}/${str(p.protocol) ?? "TCP"}` : ""))
    .filter(Boolean)
    .join(",");
}

/** One row per container of the pod. An unreadable object gives no rows. */
export function containerRows(pod: Json): Row[] {
  const p = obj(pod);
  const spec = obj(p?.spec);
  const status = obj(p?.status);
  const meta = obj(p?.metadata);
  if (!spec) return [];
  const namespace = str(meta?.namespace);
  const created = str(meta?.creationTimestamp);
  const out: Row[] = [];
  const add = (type: "init" | "ctr" | "eph", specs: Json | undefined, statuses: Json | undefined) => {
    const byName = new Map<string, Obj>();
    for (const s of list(statuses)) if (typeof s.name === "string") byName.set(s.name, s);
    for (const c of list(specs)) {
      const name = str(c.name);
      if (!name) continue;
      const s = byName.get(name);
      const state = stateOf(s);
      out.push({
        uid: `${type}/${name}`,
        name,
        namespace,
        created: state.since ?? created,
        cells: [name, state.word, s?.ready === true, typeof s?.restartCount === "number" ? s.restartCount : 0, type, str(c.image) ?? "", ports(c)],
      });
    }
  };
  add("init", spec.initContainers, status?.initContainerStatuses);
  add("ctr", spec.containers, status?.containerStatuses);
  add("eph", spec.ephemeralContainers, status?.ephemeralContainerStatuses);
  return out;
}
