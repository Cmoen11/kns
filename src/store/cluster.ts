// Cluster state: contexts, the window's context (§8.2), connection health, discovery per context,
// the alias map and the namespace list (a shared table subscription).
import { useMemo } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { backend } from "../ipc";
import type { ApiResource, BackendError, ClusterInfo, ContextInfo, Gvr, TableQuery } from "../ipc/types";
import { buildAliases, gvrKey, resolveAlias, type AliasMap } from "./aliases";
import { layoutStore, liveSessions, setLayoutContext } from "./layout";
import { setActiveContext } from "./settings";
import { initTables, tables, useTable, type Lease } from "./tables";
import { CORE_NAMESPACES } from "./workspace";
import { confirm } from "../ui/confirm";

export type ConnectionStatus = "idle" | "connecting" | "connected" | "offline";

export interface ClusterState {
  contexts: readonly ContextInfo[];
  /** kubeconfig files that were read */
  files: readonly string[];
  /** kubeconfig's current-context */
  kubeCurrent?: string;
  /** the window's context (§8.2); null until contexts are known and nothing was persisted */
  context: string | null;
  status: ConnectionStatus;
  info: ClusterInfo | null;
  error: BackendError | null;
  /** when the next automatic connect attempt runs (ms epoch), while offline */
  retryAt: number | null;
  /** discovery of the window's context; empty until it arrives */
  resources: readonly ApiResource[];
  discovered: boolean;
  aliases: AliasMap;
}

const NO_ALIASES = buildAliases([]);

export const clusterStore = createStore<ClusterState>(() => ({
  contexts: [], files: [], context: null, status: "idle", info: null, error: null, retryAt: null,
  resources: [], discovered: false, aliases: NO_ALIASES,
}));

/** Narrow selector: useCluster((s) => s.context). */
export function useCluster<T>(select: (s: ClusterState) => T): T {
  return useStore(clusterStore, select);
}
export const getCluster = (): ClusterState => clusterStore.getState();
/** The window's kube context ("" before it is known). */
export const currentContext = (): string => clusterStore.getState().context ?? "";

const discovery = new Map<string, { resources: ApiResource[]; aliases: AliasMap }>();
const BACKOFF_MS = [1000, 2000, 5000, 10000, 30000];
let attempt = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let generation = 0;
let nsLease: Lease | null = null;

const asError = (e: unknown): BackendError => {
  const b = e as Partial<BackendError> | null;
  return { code: typeof b?.code === "number" ? b.code : 0, reason: typeof b?.reason === "string" ? b.reason : "Error", message: typeof b?.message === "string" ? b.message : String(e) };
};

function namespacesQuery(context: string): TableQuery {
  return { context, gvr: CORE_NAMESPACES };
}

async function connect(context: string): Promise<void> {
  const gen = ++generation;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  clusterStore.setState({ status: "connecting", retryAt: null });
  try {
    const info = await backend.connect(context);
    if (gen !== generation) return;
    attempt = 0;
    clusterStore.setState({ status: "connected", info, error: null });
    // the namespace list is one shared watch; pickers and `:ns` read it
    nsLease?.release();
    nsLease = tables().acquire(namespacesQuery(context));
    const resources = await backend.discover(context);
    if (gen !== generation) return;
    const aliases = buildAliases(resources);
    discovery.set(context, { resources, aliases });
    clusterStore.setState({ resources, aliases, discovered: true });
  } catch (e) {
    if (gen !== generation) return;
    const wait = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
    attempt++;
    clusterStore.setState({ status: "offline", error: asError(e), retryAt: Date.now() + wait });
    // the app never exits on connection loss (§2.5): keep trying with backoff
    retryTimer = setTimeout(() => void connect(context), wait);
  }
}

function activate(context: string): void {
  const cached = discovery.get(context);
  clusterStore.setState({
    context, info: null, error: null,
    resources: cached?.resources ?? [], aliases: cached?.aliases ?? NO_ALIASES, discovered: !!cached,
  });
  setActiveContext(context);
  setLayoutContext(context);
  attempt = 0;
  void connect(context);
}

let started = false;
/**
 * Startup: paints the persisted workspace first (no cluster call), then lists contexts, connects
 * and discovers. Call once from main.tsx.
 */
export async function initCluster(): Promise<void> {
  if (started) return;
  started = true;
  initTables(backend);
  await layoutStore.hydrated;
  const persisted = layoutStore.getState().current;
  if (persisted) {
    clusterStore.setState({ context: persisted });
    setActiveContext(persisted);
  }
  try {
    const list = await backend.listContexts();
    clusterStore.setState({ contexts: list.contexts, files: list.files, kubeCurrent: list.current });
    const names = list.contexts.map((c) => c.name);
    const pick = persisted && names.includes(persisted) ? persisted : list.current && names.includes(list.current) ? list.current : names[0];
    if (pick) activate(pick);
    else clusterStore.setState({ status: "offline", error: { code: 0, reason: "Config", message: "No kube context found" } });
  } catch (e) {
    clusterStore.setState({ status: "offline", error: asError(e) });
  }
}

/**
 * Switches the window's context (§8.2): the whole workspace swaps to that context's saved one.
 * Live sessions of the workspace left behind end (parking is not built), so they are confirmed.
 */
export async function switchContext(name: string): Promise<boolean> {
  const s = clusterStore.getState();
  if (!s.contexts.some((c) => c.name === name)) return false;
  if (s.context === name) return true;
  const ending = liveSessions().filter((l) => l.onClose === "ends").map((l) => l.label);
  if (ending.length > 0) {
    const ok = await confirm({ tier: 1, title: `Switch to ${name}`, body: "These sessions end.", items: ending, confirmLabel: "Switch", cancelLabel: "Stay" });
    if (!ok) return false;
  }
  activate(name);
  return true;
}

/** F5 / :reconnect: retries now, resets the backoff and re-opens every watch. */
export function reconnect(): void {
  const context = clusterStore.getState().context;
  if (!context) return;
  attempt = 0;
  tables().resyncAll();
  void connect(context);
}

/** Re-reads the kubeconfig contexts (context picker). */
export async function refreshContexts(): Promise<void> {
  const list = await backend.listContexts();
  clusterStore.setState({ contexts: list.contexts, files: list.files, kubeCurrent: list.current });
}

// ── discovery lookups ──────────────────────────────────────────────────────

/** Resolves a plural, singular, short name, kind or `name.group` to a resource. */
export const resolveResource = (name: string): ApiResource | undefined => resolveAlias(clusterStore.getState().aliases, name);
/** Discovery entry of a GVR (the version is ignored when it does not match exactly). */
export function resourceFor(gvr: Gvr): ApiResource | undefined {
  const a = clusterStore.getState().aliases;
  return a.byGvr.get(gvrKey(gvr)) ?? a.byAlias.get(gvr.group ? `${gvr.resource}.${gvr.group}` : gvr.resource);
}
/** Kind name for crumbs and dialogs; falls back to the plural. */
export const kindOf = (gvr: Gvr): string => resourceFor(gvr)?.kind ?? gvr.resource;
export const useResource = (gvr: Gvr): ApiResource | undefined =>
  useCluster((s) => s.aliases.byGvr.get(gvrKey(gvr)) ?? s.aliases.byAlias.get(gvr.group ? `${gvr.resource}.${gvr.group}` : gvr.resource));

// ── namespaces ─────────────────────────────────────────────────────────────

/** Namespace names of the window's context, live. Empty while syncing or when listing is forbidden. */
export function useNamespaces(): { names: readonly string[]; synced: boolean; forbidden: boolean } {
  const context = useCluster((s) => (s.status === "connected" ? s.context : null));
  const query = useMemo(() => (context ? namespacesQuery(context) : null), [context]);
  const snap = useTable(query);
  return useMemo(
    () => ({ names: snap.rows.map((r) => r.name).sort(), synced: snap.synced, forbidden: snap.state === "forbidden" }),
    [snap],
  );
}

/** Namespace names right now (for `:ns` completion outside React). */
export function namespaceNames(): string[] {
  const context = clusterStore.getState().context;
  if (!context || !nsLease) return [];
  return tables().get(nsLease.key).rows.map((r) => r.name).sort();
}

// ── connection health for the bottom row (§2.5) ────────────────────────────

export type Health = { state: "live" } | { state: "reconnecting"; retryAt: number | null } | { state: "offline"; retryAt: number | null; message?: string };

export function healthOf(s: ClusterState, watches: { reconnecting: number }): Health {
  if (s.status === "offline") return { state: "offline", retryAt: s.retryAt, message: s.error?.message };
  if (s.status !== "connected" || watches.reconnecting > 0) return { state: "reconnecting", retryAt: null };
  return { state: "live" };
}
