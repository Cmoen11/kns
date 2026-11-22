// Mock of LogsBackend (contract/logs.ts), moved from mock.ts by A1. Owner E (adds JSON/logfmt
// variants and a previous run).
import type { LogsBackend } from "../types";

export const LOG_LINES = [
  "GET /healthz 200 1ms",
  "\u001b[32mINFO\u001b[0m  request completed path=/api/items status=200 dur=12ms",
  "\u001b[33mWARN\u001b[0m  slow query took 812ms table=charge_sessions",
  "\u001b[31mERROR\u001b[0m failed to connect to kafka:9092: connection refused",
  '{"level":"info","msg":"consumer lag","topic":"energy.spot-prices","lag":3}',
  "DEBUG cache hit key=user:42",
];

let seed = 7;
const pick = <T>(a: T[]): T => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return a[Math.floor((seed / 4294967296) * a.length)];
};

export const logsMock: LogsBackend = {
  streamLogs: (query, onEvent) => {
    const mk = (i: number) => {
      const t = query.targets[i % query.targets.length];
      return { ts: new Date().toISOString(), pod: t.pod, container: t.container, text: pick(LOG_LINES) };
    };
    const n = Math.min(query.tailLines ?? 200, 2000);
    const first = setTimeout(() => onEvent({ type: "lines", lines: Array.from({ length: n }, (_, i) => mk(i)) }), 60);
    let i = 0;
    const timer = query.follow ? setInterval(() => onEvent({ type: "lines", lines: [mk(i++)] }), 400) : undefined;
    return () => {
      clearTimeout(first);
      if (timer) clearInterval(timer);
    };
  },
};
