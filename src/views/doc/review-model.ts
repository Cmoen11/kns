import type { Catalog } from "../../ipc/types";
import { systemOfNamespace } from "../../catalog/model";
import type { ReviewState } from "./session";

type Owner = Pick<ReviewState, "argo" | "flux">;

export function ownerWarning({ argo, flux }: Owner): string | null {
  if (flux) return "Flux may revert this change at the next reconciliation.";
  if (argo) return "Argo CD may revert this change at the next sync. Self-heal can revert it immediately.";
  return null;
}

/** An application label or a YAML annotation isn't permission to follow a link. Only use the
 * namespace's unambiguous GitOps repository from the catalog. Rust checks the URL again. */
export function gitRepository(catalog: Catalog | null, namespace: string | undefined, { argo, flux }: Owner) {
  const tool = flux ? "flux" : argo ? "argocd" : undefined;
  if (!tool) return undefined;
  const system = systemOfNamespace(catalog, namespace);
  const matches = system?.components.filter((c) => c.gitops?.tool.toLowerCase() === tool && c.repo);
  return matches?.length === 1 ? matches[0].repo : undefined;
}

export function changeIndex(current: number, count: number, dir: 1 | -1) {
  if (!count) return -1;
  if (current < 0) return dir === 1 ? 0 : count - 1;
  return (current + count + dir) % count;
}
