// Pure logic of the dev-set and env views (docs/plan-features.md §3 B-dev). No DOM, no stores.
import type { Dependency, DevForward, DevSet, DevSetDraft, EnvReport, EnvRow, EnvSpec, Forward, ForwardTarget, Gvr, Rewrite } from "../ipc/types";
import { cleanUntrusted } from "../ui/untrusted";

// ── env view ──

/** Match env::valid_key. Field refs and unreadable ConfigMaps have no exportable value. */
const validKey = (key: string) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key);
export function unavailable(r: EnvRow): string | null {
  if (r.source === "field" || r.source === "resourceField") return "A field reference exists only in the pod";
  if (!validKey(r.key)) return "This key is not a valid shell variable";
  if (r.unavailable || (r.source !== "secret" && r.value === undefined)) return "The value is unavailable";
  return null;
}
export const exportable = (r: EnvRow): boolean => unavailable(r) === null;

/** Manual exports require a named opt-in, including old sets with no secret selection. */
export function initialIncluded(report: EnvReport, spec?: EnvSpec): Set<string> {
  const secrets = new Set(spec?.includeSecrets ?? []);
  return new Set(
    report.rows
      .filter(exportable)
      .filter((r) => (!spec?.include || spec.include.includes(r.key)) && !spec?.exclude?.includes(r.key))
      .filter((r) => r.source !== "secret" || secrets.has(r.key))
      .map((r) => r.key),
  );
}

/** A refresh must not promote an already-ticked literal to a Secret, or carry a reveal across sources. */
export function refreshedSelection(report: EnvReport, old: EnvReport, included: ReadonlySet<string>): Set<string> {
  const secrets = new Map(old.rows.filter((r) => r.source === "secret").map((r) => [r.key, r.from]));
  return new Set(report.rows.filter(exportable).filter((r) => included.has(r.key)
    && (r.source !== "secret" || (secrets.has(r.key) && secrets.get(r.key) === r.from))).map((r) => r.key));
}

/** A saved set's overrides are authoritative (even an empty list). Rust inserts overrides last,
 * so leave out a suggestion for a row the user unticked, but keep standalone literal overrides. */
export function overridesFor(report: EnvReport, included: ReadonlySet<string>, set?: DevSet) {
  const known = new Set(report.rows.map((r) => r.key));
  return (set ? set.env?.overrides ?? [] : report.overrides)
    .filter((o) => validKey(o.key) && (!known.has(o.key) || included.has(o.key)));
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Names only. Count an override of an included key once, as env::export_entries does. */
export function exportPreview(report: EnvReport, included: ReadonlySet<string>, set?: DevSet) {
  const overrides = overridesFor(report, included, set);
  const rows = report.rows.filter((r) => exportable(r) && included.has(r.key));
  const count = new Set([...rows.map((r) => r.key), ...overrides.map((o) => o.key)]).size;
  const secrets = rows.filter((r) => r.source === "secret").map((r) => r.key);
  // The redactor may also mask sensitive literals and ConfigMap values. Rust exports the originals.
  const plaintext = rows.filter((r) => (r.masked || r.source === "secret") && !overrides.some((o) => o.key === r.key)).map((r) => r.key);
  const excluded = secretKeysOf(report).length - secrets.length;
  const parts = [plural(count, "key")];
  if (secrets.length) parts.push(`${plural(secrets.length, "secret")} included`);
  if (excluded) parts.push(`${plural(excluded, "secret")} excluded`);
  const summary = parts.join(" · ");
  const suggestions = report.overrides.filter((s) => !overrides.some((o) => o.key === s.key && o.value === s.value));
  const rewrites = set?.rewrites ?? report.deps.map((d) => d.suggestedRewrite);
  const forwards = set?.forwards ?? report.deps.map((d) => d.suggestedForward);
  const active = new Set<string>();
  for (const row of rows) {
    if (overrides.some((o) => o.key === row.key)) continue;
    for (const hit of row.hits) {
      const rw = rewrites.find((r) => matches(r, hit) && (!r.envKey || r.envKey === row.key));
      if (rw) active.add(rw.to.forward);
    }
  }
  const used = forwards.filter((f) => active.has(f.key));
  return { count, secrets, plaintext, summary, overrides, suggestions, used, forwards };
}

export function overrideText(report: EnvReport, o: EnvReport["overrides"][number], short = false): string {
  const row = report.rows.find((r) => r.key === o.key);
  const before = row?.masked || row?.source === "secret" ? undefined : row?.value;
  const name = short && /(^|_)CONSUMER_GROUP(_ID)?$/.test(o.key) ? "Consumer group" : o.key;
  return `${name}: ${before === undefined ? "" : before + " → "}${cleanUntrusted(o.value)}`;
}

type Address = Pick<Rewrite["match"], "service" | "namespace" | "port">;
const matches = (rw: Rewrite, hit: Address) => rw.match.service === hit.service && rw.match.namespace === hit.namespace && rw.match.port === hit.port;

export function forwardOf(dep: Dependency, set?: DevSet): DevForward | undefined {
  if (!set) return dep.suggestedForward;
  const rw = set.rewrites.find((r) => matches(r, dep.suggestedRewrite.match));
  return rw && set.forwards.find((f) => f.key === rw.to.forward);
}

/** The forward a rewrite of this hit points at, from the dependencies' suggestions (or the set's). */
function localFor(hit: Address, key: string, deps: readonly Dependency[], set?: DevSet): number | undefined {
  if (set) {
    const rw = set.rewrites.find((r) => matches(r, hit) && (!r.envKey || r.envKey === key));
    return rw ? set.forwards.find((f) => f.key === rw.to.forward)?.localPort : undefined;
  }
  return deps.find((d) => d.service.name === hit.service && d.service.namespace === hit.namespace && d.port === hit.port)?.suggestedForward.localPort;
}

/**
 * The value a local process would get, after the rewrites: spans of a shown value replaced by
 * `localhost:<p>`; a secret (no value, no span) shows where it would point. null: unchanged.
 */
export function rewrittenText(row: EnvRow, deps: readonly Dependency[], set?: DevSet): string | null {
  if (row.hits.length === 0) return null;
  if (row.value !== undefined && row.hits.every((h) => h.span)) {
    let out = row.value;
    let changed = false;
    for (const h of [...row.hits].sort((a, b) => (b.span?.[0] ?? 0) - (a.span?.[0] ?? 0))) {
      const p = localFor(h, row.key, deps, set);
      if (p === undefined || !h.span) continue;
      out = `${out.slice(0, h.span[0])}localhost:${p}${out.slice(h.span[1])}`;
      changed = true;
    }
    return changed ? out : null;
  }
  const targets = row.hits.map((h) => localFor(h, row.key, deps, set)).filter((p): p is number => p !== undefined);
  return targets.length > 0 ? targets.map((p) => `localhost:${p}`).join(", ") : null;
}

/** The env spec the view stands for: include list, ticked secrets, overrides. */
export function specOf(report: EnvReport, workload: { gvr: Gvr; namespace: string; name: string }, included: ReadonlySet<string>, format: EnvSpec["format"], overrides = overridesFor(report, included)): EnvSpec {
  const rows = report.rows.filter(exportable);
  const all = rows.every((r) => included.has(r.key));
  return {
    workload,
    container: report.container,
    include: all ? undefined : rows.filter((r) => included.has(r.key)).map((r) => r.key),
    includeSecrets: rows.filter((r) => r.source === "secret" && included.has(r.key)).map((r) => r.key),
    overrides: overrides.length > 0 ? overrides : undefined,
    format,
  };
}

/** A set from the env view: the suggested forwards and rewrites of every dependency (`s`). */
export function draftFromReport(name: string, context: string, report: EnvReport, spec: EnvSpec, autoStart: boolean, id?: string): DevSetDraft {
  return {
    id,
    name,
    context,
    forwards: report.deps.map((d) => d.suggestedForward),
    rewrites: report.deps.map((d) => d.suggestedRewrite),
    env: spec,
    autoStart,
  };
}

/** `s` in the env view of an existing set: only its env, name and start-with-kns change; its
 * forwards and rewrites (made by `:dev save`, ports adjusted) stay as they are. */
export function draftUpdate(set: DevSet, spec: EnvSpec, name: string, autoStart: boolean): DevSetDraft {
  return { id: set.id, name, context: set.context, forwards: set.forwards, rewrites: set.rewrites, env: spec, autoStart, connSecrets: set.connSecrets };
}

/** A set name from a workload name: `orders-dev`. */
export function suggestName(workload: string): string {
  const base = workload.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36);
  return `${base || "set"}-dev`;
}

export const validSetName = (s: string): boolean => /^[a-z0-9-]{1,40}$/.test(s);

/** `:dev save <name>`: the running forwards that belong to no set become one. */
export function draftFromForwards(name: string, context: string, forwards: readonly Forward[]): DevSetDraft {
  const taken = new Set<string>();
  const key = (f: Forward): string => {
    const base = (f.label ?? f.target.name).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36) || "fwd";
    let k = base;
    for (let i = 2; taken.has(k); i++) k = `${base}-${i}`;
    taken.add(k);
    return k;
  };
  return {
    name,
    context,
    forwards: forwards
      .filter((f) => f.context === context && f.devSet === undefined)
      .map((f): DevForward => ({ key: key(f), target: f.target, remotePort: f.remotePort, localPort: f.localPort, pin: true, label: f.label })),
    rewrites: [],
    autoStart: false,
  };
}

// ── dev sets ──

export const approved = (s: DevSet): boolean => s.approvedHash === s.hash;

/** `agent: claude-code · not approved`, `mine`. Agent names are untrusted. */
export function originText(s: DevSet): string {
  if (s.origin.by === "agent") return `agent: ${cleanUntrusted(s.origin.client, 40)}${approved(s) ? "" : " · not approved"}`;
  return approved(s) ? "mine" : "mine · not approved";
}

export function targetText(t: ForwardTarget): string {
  if (t.kind === "pod") return `pod/${t.name}`;
  if (t.kind === "service") return `svc/${t.name}`;
  return `${t.gvr.resource}/${t.name}`;
}

/** `svc/kafka:9094 → 127.0.0.1:9094 (pinned)`. */
export const forwardLine = (f: DevForward): string =>
  `${f.key}: ${targetText(f.target)}${f.target.kind === "pod" ? "" : `.${f.target.namespace}`}:${f.remotePort} → 127.0.0.1:${f.localPort}${f.pin ? " (pinned)" : ""}`;

/** `kafka.kafka:9092 → localhost:9094 (kafka)`. */
export function rewriteLine(r: Rewrite, forwards: readonly DevForward[]): string {
  const to = forwards.find((f) => f.key === r.to.forward);
  return `${r.match.service}.${r.match.namespace}:${r.match.port} → ${to ? `localhost:${to.localPort}` : "?"} (${r.to.forward})${r.envKey ? ` in ${r.envKey}` : ""}`;
}

/** What changed since the approved snapshot, as lines (`+ forward …`, `- rewrite …`, `~ env …`). */
export function diffLines(set: DevSet): string[] {
  const snap = set.approvedSnapshot;
  if (!snap || approved(set)) return [];
  const out: string[] = [];
  const fl = (fs: readonly DevForward[]) => fs.map(forwardLine);
  const rl = (s: Pick<DevSet, "rewrites" | "forwards">) => s.rewrites.map((r) => rewriteLine(r, s.forwards));
  const before = new Set([...fl(snap.forwards), ...rl(snap)]);
  const now = new Set([...fl(set.forwards), ...rl(set)]);
  for (const l of now) if (!before.has(l)) out.push(`+ ${l}`);
  for (const l of before) if (!now.has(l)) out.push(`- ${l}`);
  if (snap.context !== set.context) out.push(`~ context ${snap.context} → ${set.context}`);
  if (JSON.stringify(snap.env ?? null) !== JSON.stringify(set.env ?? null)) out.push("~ env spec changed");
  if (snap.autoStart !== set.autoStart) out.push(`~ start with kns: ${set.autoStart ? "on" : "off"}`);
  return out;
}

/** Secret-sourced keys an export of this set may include (by name, for the approval checkboxes). */
export function secretKeysOf(report: EnvReport | null): string[] {
  return report ? report.rows.filter((r) => r.source === "secret").map((r) => r.key) : [];
}

/** `orders-dev up · 3 forwards` for the status hook and the bottom row. */
export function statusText(sets: readonly DevSet[], running: readonly string[], forwards: readonly Forward[]): string | null {
  const up = sets.filter((s) => running.includes(s.id));
  if (up.length === 0) return null;
  if (up.length === 1) {
    const n = forwards.filter((f) => f.devSet === up[0].id).length;
    return `${up[0].name} up · ${n} forward${n === 1 ? "" : "s"}`;
  }
  return `${up.length} sets up`;
}

/** `:dev up|down|save <name>|names on|off` → what to do. */
export type DevCommand =
  | { kind: "picker" }
  | { kind: "up" | "down"; name?: string }
  | { kind: "save"; name?: string }
  /** `:dev names on [port]` / `:dev names off` (B2 name proxy) */
  | { kind: "names"; on: boolean; port?: number }
  | { kind: "error"; message: string };

export function parseDevCommand(args: readonly string[]): DevCommand {
  const [verb, arg, extra] = args;
  if (verb === undefined) return { kind: "picker" };
  if (verb === "names" && arg === "on" && extra !== undefined && args.length === 3) {
    const port = /^\d{1,5}$/.test(extra) ? Number(extra) : NaN;
    return port >= 1024 && port <= 65535 ? { kind: "names", on: true, port } : { kind: "error", message: `the name proxy port is 1024-65535, not "${extra}"` };
  }
  if (extra !== undefined) return { kind: "error", message: "usage: :dev up|down|save <name> | names on [port]|off" };
  if (verb === "up" || verb === "down") return { kind: verb, name: arg };
  if (verb === "save") return arg === undefined || validSetName(arg) ? { kind: "save", name: arg } : { kind: "error", message: `a set name is 1-40 of a-z 0-9 -, not "${arg}"` };
  if (verb === "names" && (arg === "on" || arg === "off")) return { kind: "names", on: arg === "on" };
  return { kind: "error", message: "usage: :dev up|down|save <name> | names on [port]|off" };
}
