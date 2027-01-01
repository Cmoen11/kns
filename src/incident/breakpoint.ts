import { backend, CORE_PODS, toast } from "../foundation";
import { LogSession, LINE } from "../views/logs/session";
import { StreamManager } from "../views/logs/streams";
import { objectsTarget } from "../views/logs/targets";
import type { IncidentRow } from "../ipc/types";
import { add, items, update, errorText } from "./store";
import { condition, fitPanels, logRow, rowsInWindow } from "./model";
import { facts, connections } from "./capture";
import type { Arm } from "./index";

export function arm({ context, refs, input }: Arm, seconds: number, sockets: boolean): string {
  if (items().filter((i) => i.stop).length >= 4) throw new Error("Four breakpoints are already active.");
  const matches = condition(input);
  const since = Date.now();
  const title = "Breakpoint · " + refs[0].name;
  const id = add(title, context, "Connecting");
  const session = new LogSession({ cap: 2400 });
  let next = 0;
  let hit: IncidentRow | undefined;
  let cancelled = false;
  let window: IncidentRow[] = [];
  let timer: ReturnType<typeof setTimeout>;
  const manager = new StreamManager(session, { backend, report: (report) => {
    if (hit || cancelled) return;
    const status = report.watch === "live" ? "Armed" : report.message || session.status.message || report.watch || "Waiting for pods";
    update(id, { status: status + " · " + input });
  } });
  const stop = () => {
    cancelled = true;
    clearTimeout(timer);
    unsubscribe();
    manager.detach();
  };
  function fail(e: unknown) {
    stop();
    update(id, { status: "Stopped", stop: undefined, error: errorText(e) });
    toast({ kind: "warn", text: title + " stopped · :incidents" });
  }
  function fire(trigger: IncidentRow, pod: string, namespace: string) {
    clearTimeout(timer);
    const sample = sockets ? connections({ context, namespace, name: pod, gvr: CORE_PODS }) : null;
    update(id, { status: `Matched · capturing ${seconds}s after the hit` });
    timer = setTimeout(async () => {
      session.flush();
      unsubscribe();
      manager.detach();
      const rows = rowsInWindow(window, trigger, seconds);
      window = [];
      update(id, { status: "Collecting events and masking evidence" });
      try {
        const [extra, traffic] = await Promise.all([facts({ context, refs: [...refs], panels: [] }, false), sample]);
        if (cancelled) return;
        const data = await backend.incidentMask({
          version: 1, at: trigger.at, title, context, redactions: extra.redactions,
          panels: fitPanels([{ title: "Log window", filter: `${input} · ±${seconds}s · up to 600 lines per side`, rows },
            ...(traffic ? [traffic] : []), ...extra.panels]),
        });
        if (cancelled) return;
        update(id, { status: "Matched", data, stop: undefined });
        toast({ kind: "ok", text: title + " captured · :incidents" });
      } catch (e) { if (!cancelled) fail(e); }
    }, seconds * 1000);
  }
  const unsubscribe = session.subscribe(() => {
    next = Math.max(next, session.ring.first);
    for (; next < session.ring.nextSeq; next++) {
      const entry = session.ring.get(next);
      if (!entry || entry.kind !== LINE) continue;
      const row = logRow(session, entry);
      // Backfill contributes to the before window but cannot fire the breakpoint.
      if (row.at < since - seconds * 1000) continue;
      if (hit) {
        if (window.length < 1201) window.push(row);
      } else if (row.at >= since && matches(entry)) {
        hit = row;
        const src = session.sources[entry.src];
        fire(hit, src.pod, src.namespace);
      } else {
        window.push(row);
        if (window.length > 600) window.shift();
      }
    }
  });
  timer = setTimeout(() => fail("No match in one hour."), 3600000);
  update(id, { stop });
  manager.configure({ context, target: refs.length === 1 ? { by: "object", ref: refs[0] } : objectsTarget(refs), container: "*", previous: false, since: "tail" });
  return id;
}
