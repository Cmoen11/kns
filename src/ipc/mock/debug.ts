// Mock of DebugBackend (contract/debug.ts). Owner F. Writes are refused on `staging` (as canI says).
import type { DebugBackend, DebugPod } from "../types";
import { delay, fail, nowIso } from "./shared";

const pods: DebugPod[] = [];
const suffix = () => Math.random().toString(36).slice(2, 7);

export const debugMock: DebugBackend = {
  debugContainer: (req) => {
    if (req.ref.context === "staging") return fail("Forbidden", "pods/ephemeralcontainers is forbidden for user dev", 403);
    const container = `kns-debug-${suffix()}`;
    pods.push({ context: req.ref.context, namespace: req.ref.namespace ?? "default", name: req.ref.name, source: req.ref.name, kind: "ephemeral", container, createdAt: nowIso() });
    return delay(container, 300);
  },
  debugCopy: (ref) => {
    if (ref.context === "staging") return fail("Forbidden", "pods is forbidden for user dev", 403);
    const pod: DebugPod = { context: ref.context, namespace: ref.namespace ?? "default", name: `${ref.name}-debug-${suffix()}`, source: ref.name, kind: "copy", createdAt: nowIso() };
    pods.push(pod);
    return delay(pod, 300);
  },
  debugPodsList: (context) => delay(pods.filter((p) => p.context === context)),
};
