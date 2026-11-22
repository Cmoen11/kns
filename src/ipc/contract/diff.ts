// Field ownership and revisions (docs/plan-features.md §3 D). Owner D.
// Provisional shape written by A1; D refines it together with contract/diff.rs.
import type { ObjRef } from "../types";

export type ManagerClass = "flux" | "kns" | "kubectl" | "controller" | "other";

export interface FieldOwner {
  /** JSON pointer */
  path: string;
  manager: string;
  managerClass: ManagerClass;
  /** Apply | Update */
  operation: string;
  subresource?: string;
  /** RFC3339 */
  time?: string;
}

export interface Revision {
  id: string;
  revision: number;
  /** RFC3339 */
  createdAt: string;
  image?: string;
  ref: ObjRef;
}

export interface DiffBackend {
  fieldOwners(ref: ObjRef): Promise<FieldOwner[]>;
  revisions(ref: ObjRef): Promise<Revision[]>;
}
