import type { DuelBackend } from "../contract/duel";
import { call } from "./call";

export const duelTauri: DuelBackend = {
  duelGet: (req) => call("duel_get", { req }),
  duelSave: (req, ignore, remove) => call("duel_save", { req, ignore, remove }),
};
