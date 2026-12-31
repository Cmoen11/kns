// A Kubernetes name may already refer to a replacement by the time a pane opens.
// Only check references that actually came with a UID.
import { backend, type Backend } from "../ipc";
import type { ObjectRef } from "../types";
import { toObjRef } from "./selection";

export async function assertIdentity(ref: ObjectRef, context: string, client: Pick<Backend, "getJson"> = backend): Promise<void> {
  if (!ref.uid) return;
  const object = await client.getJson(toObjRef(ref, context));
  if ((object as { metadata?: { uid?: unknown } } | null)?.metadata?.uid !== ref.uid) {
    throw new Error(`${ref.namespace ?? context}/${ref.name} was replaced or is no longer available. Select it again.`);
  }
}
