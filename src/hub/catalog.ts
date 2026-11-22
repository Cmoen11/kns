// The tools catalog (docs/plan-features.md §2.10): one entry per tool of the Tools hub, the basics
// included. Data only (no components): the hub (I), the palette's "Tools" source, `hub.open` and
// `hub.help` read it. Written by A2; owned by I afterwards.
//
// Keys and mouse paths are not written here: the hub derives them live from the keymap and the
// pointer registries (ROW_ACTIONS, ROW_MENU, BULK_ACTIONS, toolbars, WINDOW_MENU) through `actions`.
import { registry, type ActionId } from "../actions";
import type { ToolId, ViewKind } from "../types";
import type { IconName } from "../ui/Glyph";

export type { ToolId };

export type ToolGroup = "Basics" | "Debug" | "Logs" | "Diff" | "Local dev" | "Agents";
export const TOOL_GROUPS: readonly ToolGroup[] = ["Basics", "Debug", "Logs", "Diff", "Local dev", "Agents"];

/** What "Try it" needs from the current object (src/store/current.ts). */
export type TryNeeds = "row" | "twoMarks" | "pod" | "workload" | "logsPane" | "none";

export interface ToolEntry {
  id: ToolId;
  title: string;
  group: ToolGroup;
  /** one line, at most 80 characters */
  summary: string;
  /** structured help, rendered as DOM by the hub; at most 4 sentences each */
  help: { answers: string; notFor?: string; safety?: string; example?: string };
  /** the actions that start it, most direct first */
  actions: readonly ActionId[];
  /** `:` lines that start it (each parses in the `:` resolver; `<name>` is a placeholder) */
  commands: readonly string[];
  /** "Try it" on the current object; `writes`: only opens the action's own dialog */
  try?: { action: ActionId; needs: TryNeeds; writes?: boolean };
  /** docs/tools.md#<anchor> */
  doc: string;
  /** view kinds that belong to this tool (context-aware hub.open, hub.help) */
  kinds?: readonly ViewKind[];
  /** the glyph of its hub row (default: by group) */
  icon?: IconName;
  /** true once the tool works: its first action is built, or its feature called setToolBuilt */
  built: () => boolean;
}

// ── built state ────────────────────────────────────────────────────────────

const flagged = new Set<ToolId>();
const flagSubs = new Set<() => void>();
/**
 * For tools whose work has no action of their own (crash card, sparklines, merged logs, rollout
 * watch, names): the feature calls this from its register() once it is built.
 */
export function setToolBuilt(id: ToolId, built = true): void {
  if (built === flagged.has(id)) return;
  if (built) flagged.add(id);
  else flagged.delete(id);
  notify();
}
const notify = () => {
  for (const fn of [...flagSubs]) fn();
};
/** Fires when setToolBuilt, registerTool or registerToolStatus changes something (registry changes: registry.subscribe). */
export function subscribeToolBuilt(fn: () => void): () => void {
  flagSubs.add(fn);
  return () => flagSubs.delete(fn);
}

const byAction = (id: ActionId) => () => registry.get(id)?.built ?? false;
const byFlag = (id: ToolId) => () => flagged.has(id);

/** An entry as written: `doc` defaults to docs/tools.md#<id>, `built` to the first action (or the flag). */
export type ToolSpec = Omit<ToolEntry, "built" | "doc"> & { builtBy?: "flag"; doc?: string; built?: () => boolean };
function tool(s: ToolSpec): ToolEntry {
  const { builtBy, doc, built, ...rest } = s;
  const isBuilt = built ?? (builtBy === "flag" || s.actions.length === 0 ? byFlag(s.id) : byAction(s.actions[0]));
  return { ...rest, doc: doc ?? `docs/tools.md#${s.id}`, built: isBuilt };
}

// ── entries ────────────────────────────────────────────────────────────────

const entries: ToolEntry[] = [
  // Basics: the features kns already has
  tool({
    id: "palette", title: "Command palette", group: "Basics",
    summary: "Find and run anything: resources, actions, favourites, contexts, panes",
    help: {
      answers: "Type part of a name to open a resource, run an action or jump to a pane. A `:` prefix takes commands, `>` lists actions with their keys.",
      example: "Ctrl+K, type `po`, Enter: the pods table.",
    },
    actions: ["palette.open", "command.open"],
    commands: [],
    try: { action: "palette.open", needs: "none" },
  }),
  tool({
    id: "panes", title: "Panes and layouts", group: "Basics",
    summary: "Split, zoom, move and close panes; open anything beside the current one",
    help: {
      answers: "Every view lives in a pane. Press `+` before a key to open its view beside the current pane instead of in place.",
      example: "`+ d` on a pod row: describe opens to the right and follows the cursor.",
    },
    actions: ["pane.splitRight", "pane.splitDown", "pane.zoom", "pane.close", "pane.closeOthers", "pane.moveMode"],
    commands: [":split r", ":split d", ":close", ":only"],
    try: { action: "pane.splitRight", needs: "none" },
  }),
  tool({
    id: "logs", title: "Logs", group: "Basics",
    summary: "Stream a pod's or a workload's logs, with search, time range and wrap",
    help: {
      answers: "Shows the logs of the row under the cursor, following new lines. `p` shows the previous container's logs after a restart.",
      example: "`l` on deploy/web, then `/` to search.",
    },
    actions: ["res.logs", "res.logsPrevious"],
    commands: [],
    try: { action: "res.logs", needs: "row" },
    kinds: ["logs"],
  }),
  tool({
    id: "shell", title: "Shell", group: "Basics",
    summary: "A terminal inside a container, in a pane",
    help: {
      answers: "Opens a shell in the pod under the cursor. The session lives as long as its pane.",
      safety: "Commands run in the container with its permissions; closing the pane ends the session after asking.",
    },
    actions: ["pod.shell", "pod.attach"],
    commands: [],
    try: { action: "pod.shell", needs: "pod" },
    kinds: ["shell", "attach"],
  }),
  tool({
    id: "describe-edit", title: "Describe, YAML and edit", group: "Basics",
    summary: "Read an object as describe text or YAML, edit it with a review before apply",
    help: {
      answers: "`d` describes, `y` shows YAML, `e` edits. Saving an edit shows a diff and a server dry run before anything is applied.",
      safety: "Apply is a cluster write: protected contexts ask for the name, read-only contexts refuse.",
    },
    actions: ["res.describe", "res.yaml", "res.edit"],
    commands: [],
    try: { action: "res.describe", needs: "row" },
    kinds: ["doc"],
  }),
  tool({
    id: "port-forward", title: "Port-forward", group: "Basics",
    summary: "Reach a pod or service port on localhost",
    help: {
      answers: "`F` forwards a local port to the row under the cursor. On a Service or workload the forward follows a ready pod and survives restarts and rollouts on the same local port (`waiting` while no pod is ready). Running forwards are in the activity panel and `:pf`; `o` opens one in the browser.",
      safety: "Forwards bind to loopback only; anything on your machine can use them while they run.",
    },
    actions: ["pf.start", "pf.open"],
    commands: [":pf"],
    try: { action: "pf.start", needs: "row" },
    kinds: ["portforwards"],
  }),
  tool({
    id: "favourites", title: "Favourites", group: "Basics",
    summary: "Save views and layouts, recall them by slot",
    help: {
      answers: "Saves the current table (or the whole layout) under a name and a slot. Ctrl+1..9 recalls a view, Alt+1..9 a layout.",
    },
    actions: ["fav.picker", "fav.saveView", "fav.saveLayout"],
    commands: [":layout save"],
    try: { action: "fav.picker", needs: "none" },
  }),
  tool({
    id: "filter", title: "Filter and faults", group: "Basics",
    summary: "Narrow a table by text, regex, labels; show only rows with problems",
    help: {
      answers: "`/` filters the rows of the focused table; Tab switches fuzzy, regex and label modes. `!` keeps only rows that are not healthy.",
    },
    actions: ["filter.open", "filter.faults"],
    commands: [],
    try: { action: "filter.open", needs: "row" },
  }),

  // Debug
  tool({
    id: "why", title: "Why is this broken?", group: "Debug",
    summary: "Findings with evidence for a pod, workload or Service, worst first",
    help: {
      answers: "Reads status, events, probes, endpoints and owners and explains what is wrong, each finding with the lines that prove it. Enter on a finding follows its evidence.",
      notFor: "Application bugs that leave Kubernetes healthy; read the logs for those.",
      example: "`W` on pod/crashy in kns-spike: CrashLoopBackOff, exit code 1, last log lines.",
    },
    actions: ["res.why"],
    commands: [":why"],
    try: { action: "res.why", needs: "row" },
    kinds: ["why"],
  }),
  tool({
    id: "crash", title: "Crash card", group: "Debug",
    summary: "Last exit code, reason and restarts per container, in the containers view",
    help: {
      answers: "The containers view shows why each container last stopped (exit code, OOMKilled, signal) and when, without opening describe.",
      example: "Enter on pod/oomy in kns-spike: OOMKilled, limit 32Mi.",
    },
    actions: [],
    commands: [],
    builtBy: "flag",
  }),
  tool({
    id: "timeline", title: "Timeline", group: "Debug",
    summary: "Events, restarts, rollouts and status changes of an object, in order",
    help: {
      answers: "Puts everything that happened to an object and what it owns on one time axis. `l` on a row opens the logs at that time.",
      notFor: "History from before kns was running needs the event journal turned on.",
    },
    actions: ["res.timeline"],
    commands: [":timeline"],
    try: { action: "res.timeline", needs: "row" },
    kinds: ["timeline"],
  }),
  tool({
    id: "journal", title: "Event journal", group: "Debug",
    summary: "Keep cluster events on disk per context, beyond the API's hour",
    help: {
      answers: "Records events while kns runs, so the timeline can show what happened yesterday. Off by default, on per context.",
      safety: "A watch costs a little network while kns is open; the journal is local and never leaves the machine.",
    },
    actions: ["journal.toggle"],
    commands: [":journal"],
  }),
  tool({
    id: "trap", title: "Trap", group: "Debug",
    summary: "Wait for a crash or a condition, capture logs and events when it happens",
    help: {
      answers: "Arms a watch on an object; when it fires kns saves an incident bundle (logs, events, describe, redacted) and notifies you.",
      safety: "Only runs while kns is open. Bundles are redacted but stay on this machine.",
    },
    actions: ["res.trap", "trap.list"],
    commands: [":trap", ":traps"],
    try: { action: "res.trap", needs: "row", writes: true },
    kinds: ["traps"],
  }),
  tool({
    id: "sparklines", title: "Sparklines", group: "Debug",
    summary: "CPU and memory of the last minutes as a small graph per pod",
    help: {
      answers: "The pods table shows a spark column from the samples kns collected since it started, so a climb is visible without opening anything.",
      notFor: "Long-term metrics; that is the job of your monitoring stack.",
    },
    actions: [],
    commands: [],
    builtBy: "flag",
  }),
  tool({
    id: "reach", title: "Can it reach?", group: "Debug",
    summary: "Can this pod talk to that Service: policies, ports, endpoints, a probe",
    help: {
      answers: "Checks NetworkPolicies, Service ports and ready endpoints between two objects, then optionally probes the connection from inside the pod.",
      safety: "The probe runs a fixed command in the pod (an exec) and asks first.",
    },
    actions: ["res.reach"],
    commands: [":reach"],
    try: { action: "res.reach", needs: "pod" },
    kinds: ["reach"],
  }),
  tool({
    id: "relations", title: "Relations", group: "Debug",
    summary: "What owns this object, what it owns, what selects and mounts it",
    help: {
      answers: "A tree from the object to its owners, children, Services, ConfigMaps, Secrets and Flux source. Enter opens a node.",
    },
    actions: ["res.relations"],
    commands: [":relations"],
    try: { action: "res.relations", needs: "row" },
    kinds: ["relations"],
  }),
  tool({
    id: "rollout", title: "Rollout watch", group: "Debug",
    summary: "Follow a rollout to the end: new pods, readiness, stuck steps",
    help: {
      answers: "After a restart, scale or image change kns follows the rollout in the activity panel and says when it is done or stuck.",
    },
    actions: [],
    commands: [],
    builtBy: "flag",
  }),
  tool({
    id: "debug", title: "Debug container", group: "Debug",
    summary: "Attach a debug container with tools to a running pod, or debug a copy",
    help: {
      answers: "Adds an ephemeral container (busybox, netshoot) to the pod and opens a shell in it, sharing the target's process namespace.",
      safety: "A cluster write; ephemeral containers cannot be removed until the pod is deleted. Needs patch on pods/ephemeralcontainers.",
      example: "`B` on pod/web in kns-spike, pick netshoot, then `curl localhost`.",
    },
    actions: ["pod.debug"],
    commands: [":debug", ":debug copy"],
    try: { action: "pod.debug", needs: "pod", writes: true },
  }),
  tool({
    id: "snippets", title: "Exec snippets", group: "Debug",
    summary: "Run saved commands in a pod (psql, redis-cli, kafka tools) and see the output",
    help: {
      answers: "Pick a snippet that fits the container and run it once; the output opens as text you can copy.",
      safety: "Snippets run as an exec in the container.",
    },
    actions: ["snippet.run"],
    commands: [":x"],
    try: { action: "snippet.run", needs: "pod" },
  }),
  tool({
    id: "kubectl", title: "Copy as kubectl", group: "Debug",
    summary: "The kubectl command for what you are looking at, on the clipboard",
    help: {
      answers: "Copies the kubectl command that shows the same thing (get, describe, logs) with the context and namespace spelled out.",
    },
    actions: ["res.kubectl"],
    commands: [":kubectl"],
    try: { action: "res.kubectl", needs: "row" },
  }),

  // Logs
  tool({
    id: "logs-merged", title: "Merged logs", group: "Logs",
    summary: "Logs of several marked objects in one pane, interleaved by time",
    help: {
      answers: "Mark rows with Space, then `l`: one logs pane over all of them, each line tagged with its pod. `O` on a line opens its pod.",
    },
    actions: ["res.logs", "logs.goToPod"],
    commands: [],
    try: { action: "res.logs", needs: "twoMarks" },
    builtBy: "flag",
  }),
  tool({
    id: "logs-structured", title: "Structured logs", group: "Logs",
    summary: "JSON and logfmt lines as columns: level, message, fields",
    help: {
      answers: "`J` in a logs pane parses JSON and logfmt lines into columns, so level and message line up. Plain lines stay as they are.",
    },
    actions: ["logs.structured"],
    commands: [],
    try: { action: "logs.structured", needs: "logsPane" },
  }),
  tool({
    id: "logs-patterns", title: "Log patterns", group: "Logs",
    summary: "Group similar log lines and count them, errors first",
    help: {
      answers: "`P` in a logs pane opens the patterns beside it: lines with the variable parts masked, counted. Enter filters the source logs to a pattern.",
      notFor: "Exact search; use `/` in the logs pane.",
    },
    actions: ["logs.patterns"],
    commands: [":patterns"],
    try: { action: "logs.patterns", needs: "logsPane" },
    kinds: ["patterns"],
  }),

  // Diff
  tool({
    id: "diff", title: "Diff anything", group: "Diff",
    summary: "Compare two objects, an object with its revisions, or live with last-applied",
    help: {
      answers: "Mark two rows and press `D`, or `:diff prev` for the previous revision and `:diff applied` for drift from the last kubectl apply. In the diff, `n`/`N` step through changes, `t` switches split/unified, `m` shows managed fields and metadata, Enter opens folded lines. Secret values are masked.",
      notFor: "Objects managed by Flux (server-side apply) have no last-applied; use field owners.",
    },
    actions: ["res.diff"],
    commands: [":diff", ":diff prev", ":diff applied"],
    try: { action: "res.diff", needs: "twoMarks" },
    kinds: ["diff"],
  }),
  tool({
    id: "owners", title: "Field owners", group: "Diff",
    summary: "Which manager (Flux, kubectl, a controller) owns each field of an object",
    help: {
      answers: "`O` in a YAML view marks every field with the manager that last set it, from managedFields. `:drift` shows only fields a human changed.",
    },
    actions: ["doc.fieldOwners", "doc.driftOnly"],
    commands: [":owners", ":drift"],
  }),

  // Local dev
  tool({
    id: "devsets", title: "Dev sets", group: "Local dev",
    summary: "Named groups of forwards (and an env file) you start and stop together",
    help: {
      answers: "A dev set brings up every forward a local run needs on stable ports, with one key. Sets are per context and can start with kns.",
      safety: "Starting a set opens local ports; a set saved by an agent shows you its full content before it starts.",
      example: "`:dev up envdemo-dev`.",
    },
    actions: ["dev.picker"],
    commands: [":dev", ":dev up <name>", ":dev down <name>"],
    try: { action: "dev.picker", needs: "none" },
    kinds: ["devsets"],
  }),
  tool({
    id: "env", title: "Dev from workload", group: "Local dev",
    summary: "A workload's env with in-cluster addresses rewritten to your forwards",
    help: {
      answers: "`E` on a workload lists its env, where each value comes from and what it talks to, and builds the forwards and a .env file to run it locally.",
      safety: "Secret values stay masked until you reveal or tick them; a written .env file holds what you ticked.",
      example: "`E` on deploy/envdemo in kns-spike, then `s` to save it as a dev set.",
    },
    actions: ["dev.fromWorkload"],
    commands: [":env"],
    try: { action: "dev.fromWorkload", needs: "workload" },
    kinds: ["env"],
  }),
  tool({
    id: "names", title: "Names on one port", group: "Local dev",
    summary: "Reach forwards by name (web.localhost) instead of by port",
    help: {
      answers: "A local proxy routes `http://<forward>.localhost:<port>` to the right forward, so links between local services keep working.",
      safety: "Listens on loopback only and refuses cross-site requests.",
    },
    actions: ["dev.picker"],
    commands: [":dev names on", ":dev names off"],
    builtBy: "flag",
  }),
  tool({
    id: "conn-string", title: "Connection string", group: "Local dev",
    summary: "Copy a ready connection URL for a forward (postgres://, redis://, kafka)",
    help: {
      answers: "`C` on a forward copies a connection string that points at the local port, with the user from the Secret you picked.",
      safety: "A password from a Secret is copied only when you chose that Secret; the clipboard is cleared after a while.",
    },
    actions: ["pf.copyUrl"],
    commands: [],
  }),
  tool({
    id: "mirrord", title: "mirrord command", group: "Local dev",
    summary: "Copy the mirrord command that runs your local process as this pod",
    help: {
      answers: "Copies `mirrord exec --target pod/<name> -- …` for the pod under the cursor. kns never runs mirrord itself.",
    },
    actions: ["pod.mirrord"],
    commands: [":mirrord"],
    try: { action: "pod.mirrord", needs: "pod" },
  }),

  // Agents
  tool({
    id: "pack", title: "Copy for an agent", group: "Agents",
    summary: "A compact, redacted bundle of objects, findings and logs for a coding agent",
    help: {
      answers: "Builds a markdown pack of the selected objects (YAML, why findings, recent events and log lines) with secrets masked, to paste into an agent.",
      safety: "Redaction is best effort: the preview says how many values were masked; read it before you paste.",
    },
    actions: ["res.pack"],
    commands: [":pack"],
    try: { action: "res.pack", needs: "row" },
  }),
  tool({
    id: "mcp", title: "MCP server", group: "Agents",
    summary: "Let a coding agent read the cluster through kns, with your approval for changes",
    help: {
      answers: "A local MCP server: agents read what kns shows (redacted) and propose changes, forwards and dev sets that you approve in this window.",
      safety: "Off by default, loopback only, one token per agent. The token does not protect against malware running as you.",
      example: "`:mcp setup`, then ask the agent to set up a dev config for envdemo.",
    },
    actions: ["mcp.command", "agents.open", "agents.connect"],
    commands: [":mcp", ":mcp setup", ":mcp on", ":mcp off", ":agents"],
    try: { action: "agents.open", needs: "none" },
    kinds: ["agents"],
  }),
  tool({
    id: "proposals", title: "Agent requests", group: "Agents",
    summary: "Review what an agent asks to do, approve or reject it",
    help: {
      answers: "An agent's change, forward or env export waits here as a request; each opens the same dialog as the manual action, with the agent's note marked as unverified.",
      safety: "Nothing an agent asks for runs without your approval; there is no batch or always-allow.",
    },
    actions: ["proposals.next"],
    commands: [":proposals"],
    try: { action: "proposals.next", needs: "none" },
  }),
];

/** Every tool, in hub order. Live: registerTool edits it in place, so readers see new entries. */
export const TOOLS: readonly ToolEntry[] = entries;

const BY_ID = new Map<ToolId, ToolEntry>(entries.map((t) => [t.id, t]));

/**
 * A feature refines its own entry (better help once it is built) or adds a tool whose id it added
 * to ToolId. Same id: replaced in place, keeping its position. Call from register(). The hub
 * renders whatever TOOLS holds.
 */
export function registerTool(spec: ToolSpec): void {
  const t = tool(spec);
  const i = entries.findIndex((e) => e.id === t.id);
  if (i >= 0) entries[i] = t;
  else entries.push(t);
  BY_ID.set(t.id, t);
  notify();
}
export const toolById = (id: string): ToolEntry | undefined => BY_ID.get(id as ToolId);
export const isToolId = (id: string): id is ToolId => BY_ID.has(id as ToolId);

/** The tool a view kind belongs to (the first entry that lists it). */
export function toolForKind(kind: ViewKind): ToolEntry | undefined {
  return TOOLS.find((t) => t.kinds?.includes(kind));
}

// ── status hooks ───────────────────────────────────────────────────────────

export interface ToolStatus {
  text: string;
  state: "off" | "ok" | "warn" | "active";
}
export type ToolStatusHook = () => ToolStatus | null;

const statusHooks = new Map<ToolId, ToolStatusHook>();
/**
 * A tool's live status line ("on · 127.0.0.1:7099 · 1 client", "2 armed"). Register from the
 * feature's register(); `use` is a hook (it may read stores) and is called by the hub on render.
 * A later registration replaces an earlier one (the hub's own fallbacks are separate, src/hub/status.ts).
 */
export function registerToolStatus(id: ToolId, use: ToolStatusHook): void {
  statusHooks.set(id, use);
  notify();
}
export const toolStatusHook = (id: ToolId): ToolStatusHook | undefined => statusHooks.get(id);

/** Tools with nothing to report: they act once on what you point at. */
export const STATUSLESS: ReadonlySet<ToolId> = new Set<ToolId>([
  "palette", "panes", "describe-edit", "favourites", "filter",
  "why", "crash", "timeline", "sparklines", "reach", "relations",
  "logs-merged", "logs-structured", "logs-patterns", "snippets", "kubectl",
  "env", "conn-string", "mirrord", "pack",
]);

/**
 * Who registers the status of the other tools: the hub itself (src/hub/status.ts) or the package
 * that builds the tool, from its register(). Every ToolId is in STATUSLESS or here (test).
 */
export const STATUS_BY: Readonly<Partial<Record<ToolId, string>>> = {
  logs: "hub", shell: "hub", "port-forward": "hub", mcp: "H1 (hub fallback)",
  journal: "C2", trap: "C2", rollout: "C3", debug: "F",
  devsets: "B-dev", diff: "D", owners: "D", names: "B2", proposals: "H2",
};
