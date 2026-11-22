// Fetches what each diff side shows (lazy, with the view). Revisions of one owner are fetched once
// per load, so `:diff prev` costs one list call.
import { backend, toObjRef } from "../foundation";
import type { Revision } from "../ipc/types";
import type { DiffSide, ObjectRef } from "../types";
import { APPLIED } from "./args";
import type { SideData } from "./model";

export async function loadSides(left: DiffSide, right: DiffSide, context: string): Promise<[SideData, SideData]> {
  const revs = new Map<string, Promise<Revision[]>>();
  const revisionsOf = (owner: ObjectRef): Promise<Revision[]> => {
    const key = `${owner.gvr.group}/${owner.gvr.resource}/${owner.namespace ?? ""}/${owner.name}`;
    let p = revs.get(key);
    if (!p) revs.set(key, (p = backend.revisions(toObjRef(owner, context))));
    return p;
  };
  const one = async (s: DiffSide): Promise<SideData> => {
    if ("ref" in s) return { by: "object", ref: s.ref, obj: await backend.getJson(toObjRef(s.ref, context)) };
    const { owner, id } = s.revision;
    if (id === APPLIED) return { by: "applied", owner, live: await backend.getJson(toObjRef(owner, context)) };
    const rev = (await revisionsOf(owner)).find((r) => r.id === id);
    if (!rev) throw `Revision ${id} of ${owner.name} no longer exists`;
    return { by: "revision", owner, rev };
  };
  return Promise.all([one(left), one(right)]);
}
