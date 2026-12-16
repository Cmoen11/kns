// Settings → Toolbox: the Anthropic API key Claude Code can use in toolbox pods (:toolbox). The
// row only knows whether a key is stored (apikey.rs keeps it in the OS keychain); Enter opens the
// key dialog (src/debug/ApiKeyDialog.tsx).
import { showOverlay } from "../../shell/slots";
import type { ListRow } from "./list-model";

export const API_KEY_OVERLAY = "debug.apiKey";

/** `stored`: null while not asked yet (or the mock cannot say). */
export function toolboxRows(stored: boolean | null, refresh: () => void): ListRow[] {
  if (stored === null) return [];
  return [
    { type: "group", key: "g:toolbox", label: "Toolbox" },
    {
      type: "item", key: "toolbox:apiKey",
      cells: ["Claude Code API key", "for Claude Code in :toolbox pods instead of a login there; kept in the OS keychain, put in a Secret only for a toolbox you choose"],
      value: stored ? "stored" : "none",
      change: () => showOverlay(API_KEY_OVERLAY, { stored, done: refresh }),
    },
  ];
}
