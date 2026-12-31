// Short, finite reads used by both fault and timeline previews. The full logs view
// owns following streams. A delayed response must never appear under a new target.
import { useEffect, useState } from "react";
import { backend } from "../ipc";
import type { LogLine, Unsubscribe } from "../ipc/types";
import { toObjRef } from "../store/selection";
import type { ObjectRef } from "../types";
import { cleanUntrusted } from "../ui/untrusted";
import { expandSources } from "../views/logs/targets";

interface Preview {
  lines: LogLine[];
  messages: string[];
  loading: boolean;
}
const WAITING: Preview = { lines: [], messages: [], loading: true };

export function useLogPreview(ref: ObjectRef, context: string, previous: boolean, aroundMs?: number): Preview {
  const { name, uid, namespace, gvr: { group, resource, version } } = ref;
  const key = JSON.stringify([context, group, version, resource, namespace, name, uid, previous, aroundMs]);
  const [result, set] = useState<{ key: string; value: Preview }>();
  useEffect(() => {
    let gone = false;
    let stop: Unsubscribe | undefined;
    const messages: string[] = [];
    let lines: LogLine[] = [];
    function publish(loading: boolean) {
      if (!gone) set({ key, value: { lines, messages: [...messages], loading } });
    }
    async function read() {
      const target = { gvr: { group, resource, version }, name, namespace, uid };
      const pods = await backend.podsFor(toObjRef(target, context), target.uid);
      if (gone) return;
      const { sources, skippedPods } = expandSources(pods, "*", 3);
      if (!sources.length) {
        messages.push("No containers found");
        publish(false);
        return;
      }
      const targets = sources.slice(0, 8);
      if (skippedPods || targets.length < sources.length) messages.push(`Preview limited to ${targets.length} streams`);
      const pending = new Set(targets.map((s) => `${s.pod}/${s.container}`));
      const from = aroundMs === undefined ? undefined : new Date(aroundMs - 120_000).toISOString();
      stop = backend.streamLogs({ context, targets, previous, follow: false, tailLines: from ? 500 : 24, sinceTime: from, parse: true }, (e) => {
        if (gone) return;
        if (e.type === "lines") {
          const incoming = aroundMs === undefined ? e.lines : e.lines.filter((line) => Math.abs(Date.parse(line.ts) - aroundMs) <= 120_000);
          const sorted = [...lines, ...incoming];
          if (aroundMs !== undefined) {
            const distance = (line: LogLine) => Math.abs(Date.parse(line.ts) - aroundMs);
            sorted.sort((a, b) => distance(a) - distance(b)).splice(80);
          }
          lines = sorted.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts)).slice(-80);
        } else {
          pending.delete(`${e.pod}/${e.container}`);
          if (e.type === "error") messages.push(cleanUntrusted(`${e.pod}/${e.container} · ${e.message}`));
        }
        publish(pending.size > 0);
      });
    }
    const timer = setTimeout(() => {
      void read().catch((e: unknown) => {
        messages.push(cleanUntrusted(String((e as Error)?.message ?? e)));
        publish(false);
      });
    }, 150);
    return () => { gone = true; clearTimeout(timer); stop?.(); };
  }, [key, context, group, version, resource, namespace, name, uid, previous, aroundMs]);
  return result?.key === key ? result.value : WAITING;
}
