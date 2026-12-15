// Built-in patterns for platform / cluster default namespaces (Rancher, k3s, Flux…).
// Used by the context sidebar, namespace picker and palette when "Hide system namespaces" is on.

/** Exact names that are almost always platform or cluster defaults. */
export const SYSTEM_NAMESPACE_EXACT: ReadonlySet<string> = new Set([
  "default",
  "local",
  "cert-manager",
  "ingress-nginx",
  "flux-system",
  "longhorn-system",
]);

/** Prefixes: name.startsWith(prefix). */
export const SYSTEM_NAMESPACE_PREFIXES: readonly string[] = [
  "kube-",
  "cattle-",
  "fleet-",
  "cluster-fleet-",
  "rancher-",
  "p-", // Rancher project namespaces
];

/** True when `name` is a typical system / platform namespace (never matches "*"). */
export function isSystemNamespace(name: string): boolean {
  if (name === "" || name === "*") return false;
  if (SYSTEM_NAMESPACE_EXACT.has(name)) return true;
  for (const prefix of SYSTEM_NAMESPACE_PREFIXES) {
    if (name.startsWith(prefix)) return true;
  }
  return false;
}

export type VisibleNamespacesOpts = {
  /** drop system namespaces when true */
  hideSystem: boolean;
  /** always keep this name even when it would be hidden (current namespace) */
  keep?: string | null;
  /**
   * when true (sidebar / picker search), do not hide — the user is looking for a name.
   * "all namespaces" / "*" is never filtered by the caller.
   */
  searching?: boolean;
};

/**
 * Namespaces to show in pickers and the context sidebar.
 * Does not include "*"; callers prepend "all namespaces" themselves.
 */
export function visibleNamespaces(names: readonly string[], opts: VisibleNamespacesOpts): string[] {
  if (!opts.hideSystem || opts.searching) return [...names];
  const keep = opts.keep && opts.keep !== "*" ? opts.keep : null;
  return names.filter((ns) => !isSystemNamespace(ns) || ns === keep);
}
