// Vim mode, the parts that need no CodeMirror: what vim is doing right now, read from the
// library's own state object, and what the app shows for it. Pure, so the key-routing rule is
// unit-tested without a DOM. The rule (docs/frontend.md §2, "Vim keys"):
//   - a doc editor with vim on and DOM focus pushes LAYERS.vim (below: "chords+esc"): plain and
//     named keys are vim's; Ctrl/Alt/Cmd chords, F-keys and the leader stay with the app;
//   - Esc is vim's while vimBusy() holds and always in EDIT (`vim.escape`; leaving an edit is :q);
//     from an idle normal mode in a read-only view it walks the pane's Esc ladder;
//   - vim's `:` and `/` prompt is a text input with its own strict layer (PROMPT_LAYER).
import { LAYERS, type ModeBadge, type ScopeLayer } from "../../actions/scopes";

/** The fields of the library's per-editor vim state that the app reads. */
export interface VimStateLike {
  insertMode?: boolean;
  visualMode?: boolean;
  /** "normal" | "insert" | "replace" | "visual" | "visual line" | "visual block" */
  mode?: string;
  /** keys typed so far of an unfinished command */
  status?: string;
  inputState?: {
    keyBuffer?: readonly unknown[];
    operator?: unknown;
    prefixRepeat?: readonly unknown[];
    motionRepeat?: readonly unknown[];
    registerName?: unknown;
  };
}

/**
 * True when Esc means something to vim: it is in insert, replace or visual mode, a command is
 * half typed (count, operator, register, multi-key), or a `/` search highlight is showing.
 * Then `vim.escape` takes Esc (in EDIT it always does); an idle normal mode of a read-only view leaves it to the app.
 */
export function vimBusy(vim: VimStateLike | null | undefined, highlight = false): boolean {
  if (!vim) return false;
  if (vim.insertMode || vim.visualMode || highlight) return true;
  const i = vim.inputState;
  if (!i) return false;
  return (
    (i.keyBuffer?.length ?? 0) > 0 || i.operator != null || (i.prefixRepeat?.length ?? 0) > 0 ||
    (i.motionRepeat?.length ?? 0) > 0 || i.registerName != null
  );
}

const BADGES: Record<string, ModeBadge> = {
  insert: "INSERT", replace: "REPLACE", visual: "VISUAL", "visual line": "V-LINE", "visual block": "V-BLOCK",
};

/** The bottom-row badge: vim's mode when it is not normal, else the pane's own (NORMAL or EDIT). */
export const vimBadge = (mode: string | undefined, base: ModeBadge): ModeBadge => BADGES[mode ?? ""] ?? base;

/** The layer of an editor that has focus. Its badge is fixed at push: push again when it changes. */
export const vimLayer = (mode: string | undefined, base: ModeBadge): ScopeLayer => ({ ...LAYERS.vim, mode: vimBadge(mode, base) });

/**
 * vim's command line owns every key but the global Ctrl/Alt/Cmd chords; Esc and Enter included.
 * The pane's own chords (Ctrl+S review, Ctrl+D next occurrence) do not act on the buffer behind it.
 */
export const PROMPT_LAYER: ScopeLayer = { scopes: [], below: "global-chords", mode: "COMMAND" };

/** `:q!` */
export const exBang = (argString: string | undefined): boolean => (argString ?? "").trim().startsWith("!");
