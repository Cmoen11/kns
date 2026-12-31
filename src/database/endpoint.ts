import type { DataStoreProvider, DbVia } from "../ipc/types";

/** The provider describes the endpoint. Client write permissions are session-specific. */
export function endpointRole(provider: DataStoreProvider): "Writer" | "Reader" | null {
  return provider === "aurora" ? "Writer" : provider === "auroraReader" ? "Reader" : null;
}

export function connectionEffect(via: DbVia | undefined, namespace: string): string {
  if (!via) return "Choose a connection method";
  if (via === "relay") return `Creates a relay pod in ${namespace}`;
  return via === "direct" ? "Direct connection · no pod created" : "Port-forward · no pod created";
}
