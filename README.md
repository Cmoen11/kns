# kns

A graphical k9s: a keyboard-first Kubernetes desktop app for Windows and macOS.
Tauri 2, Rust backend (kube-rs), React 19 + TypeScript frontend.

- Requirements: `docs/requirements.md`
- UX and visual spec: `docs/ux.md`
- Architecture: `docs/architecture.md`
- Frontend extension contract and integration status: `docs/frontend.md`

## Develop

```sh
pnpm install
pnpm dev          # frontend only, in a browser, against the in-memory mock backend (port 1420)
pnpm tauri dev    # the desktop app against a real cluster
pnpm typecheck && pnpm test && pnpm build
```

## Status

Checked with `pnpm typecheck`, `pnpm test` and `pnpm build`, by walking the journeys of `docs/ux.md` §19 in a browser against the mock backend, and in the Windows release build (WebView2) against a real k3s cluster.

- **Verified in the Windows app against a real cluster:** tables with metrics, sort, filter, describe, YAML, logs, shell, palette, port-forward, both side panels, row buttons and right-click menus, scale, restart, edit → review (server dry run) → conflict → rebase → apply, delete with confirm, strict CSP.
- **Verified against the mock only:** open beside, palette object search, vim mode, most side-panel and pointer interactions.
- **Not verified:** macOS (built unsigned in CI, never run by hand), clipboard, forbidden / reconnect states.

An action that is not built has no handler: it is absent from hints, palette, help and menus, and its key does nothing.

### Built (P0)

- **Panes:** split, focus, move, resize (keys, MOVE and RESIZE modes, divider drag), zoom, equalize, flip, fold to tabs, close and reopen, history per pane, follow links, persisted workspace per context.
- **Keys:** one registry with rebindable defaults, scopes and layers, leader with which-key panel, `+` new-pane prefix, hint row, `?` help, context menu (`Shift+F10`, right-click), k9s-mode preset, keymap editor in settings.
- **Tables:** virtualized rows, server columns with width tiers, wide toggle, sort, `/` filter (regex, inverse, label, fuzzy, chips), faults-only, marks, copy, column menu, drill-down, containers view, pod CPU/MEM.
- **Palette and commands:** `Ctrl/⌘+K` palette, `:` command bar with completion, namespace and context pickers, namespace slots `0`–`9`, protected and read-only contexts.
- **Favourites:** saved views on `Ctrl/⌘+1..9`, saved layouts on `Alt+1..9`, the `'` picker with rename, delete and slot move.
- **Documents:** describe, YAML, JSON and secrets in CodeMirror; search, line and character selection, folding; edit with diff gutter and multi-cursor; review with server dry run, apply, three-way rebase; drafts.
- **Logs:** follow, pause, wrap, timestamps, since/tail/head, previous, all containers or one, search and filter-lines, marks, copy, reconnect with gap marker.
- **Shell and port-forwards:** xterm shell with container picker, copy mode, search, reconnect; port-forward dialog and manager.
- **Operations:** delete with confirm tiers, kill (behind the kill switch), scale, restart, CronJob trigger and suspend, Flux reconcile (with source) and suspend/resume, undo toasts, RBAC-aware disabling, owner / node / replicasets jumps.
- **Tool views:** home, settings, aliases, messages.
- **Side panels:** context sidebar (contexts, namespaces, favourites) and activity panel (port-forwards, shells, log streams, operations, connection).
- **Mouse:** pane header buttons, view toolbars, row hover bar, right-click menus, click-to-sort, mark checkboxes, clickable titlebar and hint row.
- **Editor:** optional vim mode. **Detail views** open in a pane beside the list by default. UI zoom 85–150 % on a 1.2x base scale.

### Built (P1)

`pod.attach`, `node.cordon`, `node.uncordon`.

### Not built

| What | Tier |
|---|---|
| Parked workspaces and `Alt+0` (previous layout): a layout recall replaces the workspace | P0 |
| `:flux` and `:flux!` (all Flux kinds / everything not ready in one table) | P0 |
| Merged logs of several marked rows | P0 |
| `FAV n` label in the pane header; Layouts section on home | P0 |
| Dry run and uid precondition on delete (needs an IPC contract change) | P0 |
| Keyboard scrolling in REVIEW | P0 |
| Save to file, fit pane to table, editor replace, set image, rollback, drain, transfer, sanitize, Flux trace, used-by, layout mini-map | P1 |
| Warp | P2 |

### Known gaps

- Clipboard actions (copy name/cell, log and doc copy, terminal copy/paste) are untested in the webview.
- Forbidden, error and reconnect states were not exercised: the mock backend cannot produce them.
- No drag to move panes. macOS has no Alt+h/j/k/l pane focus.
- Opening a forward in the browser is a pointer-only button and needs the `opener:allow-open-url` capability in `src-tauri`.
- More detail per feature: `docs/frontend.md` §16.
