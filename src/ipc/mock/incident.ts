// Real browser download and import in demo mode, with the mock pack redactor.
import type { Incident, IncidentBackend } from "../types";
import { cleanUntrusted } from "../../ui/untrusted";
import { mockRedact } from "./pack";

const limit = 8 * 1024 * 1024;
const invalid = () => new Error("Expected a version 1 kns incident (up to 8 MiB, 32 panels and 6000 entries)");
export function maskIncident(input: Incident): Incident {
  let count = 0;
  let total = 0;
  function check(value: unknown, keys: string) {
    if (!value || typeof value !== "object" || Object.keys(value).sort().join(",") !== keys) throw invalid();
  }
  function stamp(value: number) {
    if (!Number.isSafeInteger(value) || value < 0 || value > 253402300799999) throw invalid();
    return value;
  }
  const encoder = new TextEncoder();
  function clean(value: string, max = 1024) {
    if (typeof value !== "string" || encoder.encode(value).length > max) throw invalid();
    const text = cleanUntrusted(value, max, { multiline: true }).replace(/("(?:password|token|secret|api[_-]?key)"\s*:\s*)"(?:\\.|[^"\\])*"/gi,
      (_, key: string) => { count++; return key + '"•••"'; });
    const redacted = mockRedact(text);
    count += redacted.redactions.count;
    return redacted.text;
  }
  check(input, "at,context,panels,redactions,title,version");
  if (input.version !== 1 || !Array.isArray(input.panels) || !input.panels.length || input.panels.length > 32 || stamp(input.redactions) > 4294967295) throw invalid();
  const output: Incident = {
    version: 1, title: clean(input.title), at: stamp(input.at), context: clean(input.context),
    panels: input.panels.map((p) => {
      check(p, "filter,rows,title");
      if (!Array.isArray(p.rows) || (total += p.rows.length) > 6000) throw invalid();
      return { title: clean(p.title), filter: clean(p.filter, 4096), rows: p.rows.map((e) => {
        check(e, "at,body,source");
        return { at: stamp(e.at), source: clean(e.source), body: clean(e.body, 262144) };
      }) };
    }),
    redactions: Math.min(4294967295, input.redactions + count),
  };
  if (encoder.encode(JSON.stringify(output)).length > limit) throw invalid();
  return output;
}

export const incidentMock: IncidentBackend = {
  incidentMask: async (data) => maskIncident(data),
  incidentOpen: () => new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".kns";
    input.oncancel = () => resolve(null);
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return resolve(null);
      try {
        if (file.size > limit) throw invalid();
        resolve(maskIncident(JSON.parse(await file.text())));
      } catch { reject(invalid()); }
    };
    input.click();
  }),
  incidentSave: async (data) => {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([JSON.stringify(maskIncident(data))], { type: "application/json" }));
    link.download = "incident.kns";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    return true;
  },
};
