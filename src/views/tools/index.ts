// Feature: tool views and the help overlay (docs/ux.md §11.10).
// View kinds: home, settings, aliases, messages. Overlays: help (`?`), the rebind dialog.
// Actions: home.open, settings.open, aliases.show, messages.open, help.overlay, settings.*,
// keymap.rebind/clear/reset/resetAll, and nav.* / nav.open / filter.open|apply|cancel for these kinds.
import { registerOverlay, registerView } from "../../foundation";
import { HELP_OVERLAY, REBIND_OVERLAY } from "./actions";

export function register(): void {
  // one registration per kind: each view is its own chunk
  registerView({ kinds: ["home"], component: () => import("./HomeView") });
  registerView({ kinds: ["settings"], component: () => import("./SettingsView") });
  registerView({ kinds: ["aliases"], component: () => import("./AliasesView") });
  registerView({ kinds: ["messages"], component: () => import("./MessagesView") });
  registerOverlay(HELP_OVERLAY, () => import("./HelpOverlay"));
  registerOverlay(REBIND_OVERLAY, () => import("./RebindDialog"));
}
