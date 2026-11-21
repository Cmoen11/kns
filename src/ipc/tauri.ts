// Real backend: Tauri commands + Channels. Command names and argument names
// must match src-tauri/src/commands/*.rs exactly (Tauri maps camelCase args to snake_case).
import { Channel, invoke } from "@tauri-apps/api/core";
import type {
  Backend,
  BackendError,
  ExecEvent,
  ExecSession,
  LogEvent,
  TableEvent,
  Unsubscribe,
} from "./types";

function toError(e: unknown): BackendError {
  if (e && typeof e === "object" && "message" in e) return e as BackendError;
  return { code: 0, reason: "Unknown", message: String(e) };
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw toError(e);
  }
}

/** Starts a backend stream that reports through a Channel and returns its stop function. */
function stream<E>(cmd: string, args: Record<string, unknown>, onEvent: (e: E) => void): Unsubscribe {
  const channel = new Channel<E>();
  let stopped = false;
  channel.onmessage = (e) => {
    if (!stopped) onEvent(e);
  };
  const id = invoke<string>(cmd, { ...args, channel });
  id.catch((e) => {
    if (!stopped) onEvent({ type: "state", state: "error", message: toError(e).message } as E);
  });
  return () => {
    if (stopped) return;
    stopped = true;
    id.then((streamId) => invoke("stop_stream", { id: streamId })).catch(() => {});
  };
}

export const tauriBackend: Backend = {
  listContexts: () => call("list_contexts"),
  connect: (context) => call("connect", { context }),
  discover: (context) => call("discover", { context }),

  subscribeTable: (query, onEvent) => stream<TableEvent>("subscribe_table", { query }, onEvent),

  getYaml: (objRef, opts) => call("get_yaml", { objRef, managedFields: opts?.managedFields ?? false }),
  getJson: (objRef) => call("get_json", { objRef }),
  listEvents: (q) => call("list_events", { context: q.context, namespace: q.namespace, objRef: q.ref }),
  podsFor: (objRef) => call("pods_for", { objRef }),

  applyYaml: (context, yaml, opts) => call("apply_yaml", { context, yaml, opts: opts ?? {} }),
  deleteObject: (objRef, opts) => call("delete_object", { objRef, opts: opts ?? {} }),
  patchObject: (objRef, patch, patchType, subresource) =>
    call("patch_object", { objRef, patch, patchType: patchType ?? "merge", subresource }),
  scale: (objRef, replicas) => call("scale", { objRef, replicas }),
  restart: (objRef) => call("restart", { objRef }),
  triggerCronJob: (objRef) => call("trigger_cron_job", { objRef }),
  decodeSecret: (objRef) => call("decode_secret", { objRef }),

  podMetrics: (context, namespace) => call("pod_metrics", { context, namespace }),
  nodeMetrics: (context) => call("node_metrics", { context }),

  streamLogs: (query, onEvent) => {
    const channel = new Channel<LogEvent>();
    let stopped = false;
    channel.onmessage = (e) => {
      if (!stopped) onEvent(e);
    };
    const id = invoke<string>("stream_logs", { query, channel });
    id.catch((e) => {
      if (!stopped) onEvent({ type: "error", pod: "", container: "", message: toError(e).message });
    });
    return () => {
      if (stopped) return;
      stopped = true;
      id.then((streamId) => invoke("stop_stream", { id: streamId })).catch(() => {});
    };
  },

  exec: async (query, onEvent): Promise<ExecSession> => {
    const channel = new Channel<ExecEvent>();
    let closed = false;
    channel.onmessage = (e) => {
      if (!closed) onEvent(e);
    };
    const id = await call<string>("exec_start", { query, channel });
    return {
      write: (data) => void invoke("exec_write", { id, data }).catch(() => {}),
      resize: (cols, rows) => void invoke("exec_resize", { id, cols, rows }).catch(() => {}),
      close: () => {
        if (closed) return;
        closed = true;
        void invoke("stop_stream", { id }).catch(() => {});
      },
    };
  },

  startForward: (query) => call("start_forward", { query }),
  listForwards: () => call("list_forwards"),
  stopForward: (id) => call("stop_forward", { id }),

  canI: (query) => call("can_i", { query }),

  loadState: (key) => call("load_state", { key }),
  saveState: (key, value) => call("save_state", { key, value }),
};
