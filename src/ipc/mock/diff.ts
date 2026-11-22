// Mock of DiffBackend (contract/diff.ts). Owner D.
import type { DiffBackend, FieldOwner } from "../types";
import { delay } from "./shared";

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const OWNERS: FieldOwner[] = [
  { path: "/metadata/labels/app", manager: "kustomize-controller", managerClass: "flux", operation: "Apply", time: ago(86_400_000) },
  { path: "/spec/template/spec/containers/0/image", manager: "kustomize-controller", managerClass: "flux", operation: "Apply", time: ago(86_400_000) },
  { path: "/spec/replicas", manager: "kubectl-scale", managerClass: "kubectl", operation: "Update", subresource: "scale", time: ago(3_600_000) },
  { path: "/spec/template/metadata/annotations/kubectl.kubernetes.io~1restartedAt", manager: "kns", managerClass: "kns", operation: "Update", time: ago(600_000) },
  { path: "/status/replicas", manager: "kube-controller-manager", managerClass: "controller", operation: "Update", subresource: "status", time: ago(60_000) },
];

export const diffMock: DiffBackend = {
  fieldOwners: () => delay(OWNERS),
  revisions: (ref) =>
    delay(
      [3, 2, 1].map((revision) => ({
        id: `${ref.name}-rev${revision}`,
        revision,
        createdAt: ago((4 - revision) * 86_400_000),
        image: `ghcr.io/example/${ref.name}:1.4.${revision}`,
        ref: { ...ref, gvr: { group: "apps", version: "v1", resource: "replicasets" }, name: `${ref.name}-${revision}a${revision}b` },
      })),
    ),
};
