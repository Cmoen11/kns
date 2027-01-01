import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import type { Incident } from "../ipc/types";
import { cleanUntrusted } from "../ui/untrusted";

export interface Item {
  id: string;
  title: string;
  context: string;
  since: number;
  status: string;
  data?: Incident;
  stop?: () => void;
  error?: string;
}

const library = createStore<{ items: Item[] }>(() => ({ items: [] }));
export const items = () => library.getState().items;
export const useItems = () => useStore(library, (s) => s.items);
// A watch can finish long after newer imports. Evict by completion, while
// leaving pending captures and active breakpoints alone.
function publish(list: Item[]) {
  let finished = 0;
  library.setState({ items: list.filter((v) => (!v.data && v.error === undefined) || ++finished <= 8) });
}
export function add(title: string, context: string, status: string, data?: Incident) {
  const id = crypto.randomUUID();
  publish([{ id, title, context, status, since: Date.now(), data }, ...items()]);
  return id;
}
export function update(id: string, patch: Partial<Item>) {
  const list = items();
  const item = list.find((i) => i.id === id);
  if (!item) return;
  const next = { ...item, ...patch };
  if (patch.data || patch.error !== undefined) publish([next, ...list.filter((i) => i !== item)]);
  else publish(list.map((i) => i === item ? next : i));
}
export function forget(id: string) {
  items().find((r) => r.id === id)?.stop?.();
  library.setState({ items: items().filter((i) => i.id !== id) });
}
export function errorText(e: unknown) {
  return cleanUntrusted(e && typeof e === "object" && "message" in e ? String(e.message) : String(e));
}
