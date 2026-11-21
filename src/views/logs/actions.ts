// Logs actions (docs/ux.md §5.4, logs rows). Small and eager: keys work before the view chunk has
// loaded; every handler reaches the focused pane's session through ./sessions.
// res.logs / res.logsPrevious are not here: the table feature registers them for its own view
// kinds (it owns the cursor row) and opens the LogsView state this view renders.
import { flash, patchView, registerActions, registerViewActions, showOverlay, toast, toasts, type ActionContext } from "../../foundation";
import type { LogSince, LogsView } from "../../types";
import { nextMode } from "./match";
import { focusedLogs, type FocusedLogs } from "./sessions";
import { defaultContainer, SINCE_BY_DIGIT } from "./targets";

export const CONTAINER_OVERLAY = "logs.containers";

const NOT_READY = "the logs view is still loading";

/** Wraps a handler so it only applies to a focused, mounted logs pane. */
const logs = (run: (f: FocusedLogs, ctx: ActionContext) => void | Promise<void>, enabled?: (f: FocusedLogs) => boolean | string) => ({
  when: () => focusedLogs() !== null,
  enabled: () => {
    const f = focusedLogs();
    return f ? (enabled ? enabled(f) : true) : NOT_READY;
  },
  run: (ctx: ActionContext) => {
    const f = focusedLogs();
    if (f) return run(f, ctx);
  },
});

const patch = (f: FocusedLogs, p: Partial<LogsView>) => patchView(f.pane, "logs", p);
const setSince = (since: LogSince) => logs((f) => patch(f, { since }));

// ── search ───────────────────────────────────────────────────────────────────

/** Enter / Shift+Enter in the search input: the draft becomes the view's search. */
function commitSearch(f: FocusedLogs, filterLines?: boolean): void {
  const s = f.pl.session;
  const d = s.draft;
  const match = d.text === "" ? undefined : { mode: d.mode, text: d.text };
  const filter = match ? (filterLines ?? f.view.filterLines) : false;
  patch(f, { match, filterLines: filter });
  // the session learns the applied search before the input closes, so the old one never flashes back
  s.setApplied(match ?? null, filter);
  s.closeSearch();
}

async function copy(f: FocusedLogs): Promise<void> {
  const s = f.pl.session;
  const { text, lines } = s.copyText({ timestamps: f.view.timestamps });
  if (lines === 0) {
    flash("nothing to copy");
    return;
  }
  if (await writeClipboard(text)) {
    toast({ kind: "ok", text: `Copied ${lines} ${lines === 1 ? "line" : "lines"}` });
    s.clearSelection();
  } else toasts.error("Could not write to the clipboard");
}

/** The async clipboard API, with the legacy command as a fallback for webviews that refuse it. */
async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.className = "sr-only";
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    area.remove();
    prev?.focus({ preventScroll: true });
    return ok;
  }
}

registerActions({
  "logs.autoscroll": logs((f) => f.pl.session.toggleFollow()),
  "logs.resumeFollow": logs((f) => f.pl.session.resume()),
  "logs.wrap": logs((f) => patch(f, { wrap: !f.view.wrap })),
  "logs.timestamps": logs((f) => patch(f, { timestamps: !f.view.timestamps })),
  "logs.tail": setSince("tail"),
  "logs.head": setSince("head"),
  // a digit key (2-6), or the preset by name from the toolbar's menu (`args[0]`: "5m")
  "logs.since": logs((f, ctx) => {
    const named = Object.values(SINCE_BY_DIGIT).find((v) => v === ctx.args[0]);
    const since = named ?? (ctx.digit === undefined ? undefined : SINCE_BY_DIGIT[ctx.digit]);
    if (since) patch(f, { since });
  }),
  "logs.previous": logs(
    (f) => patch(f, { previous: !f.view.previous }),
    (f) => f.view.target.by !== "paneSelection" || "no target yet",
  ),
  "logs.mark": logs((f) => f.pl.session.mark()),
  "logs.clear": logs((f) => f.pl.session.clear()),
  "logs.copy": logs(copy),
  "logs.allContainers": logs(
    (f) => {
      if (f.view.container !== "*") {
        f.pl.lastContainer = f.view.container;
        patch(f, { container: "*" });
        return;
      }
      const one = f.pl.lastContainer ?? defaultContainer(f.pl.streams.pods);
      if (one) patch(f, { container: one });
    },
    (f) => f.view.container !== "*" || f.pl.lastContainer !== undefined || f.pl.streams.pods.length > 0 || "containers are not resolved yet",
  ),
  "logs.containerPicker": logs(
    (f) => showOverlay(CONTAINER_OVERLAY, { pane: f.pane }),
    (f) => f.pl.streams.pods.length > 0 || "containers are not resolved yet",
  ),
  "logs.expandLine": logs(
    (f) => void f.pl.session.toggleExpand(),
    (f) => (f.pl.session.cursor === null ? "no cursor line (j / k)" : !f.view.wrap || "wrap is on"),
  ),
  // F in NORMAL toggles filter-lines on the current search; Shift+Enter in the input applies it as a filter
  "logs.filterLines": logs(
    (f) => {
      if (f.pl.session.searchOpen) commitSearch(f, true);
      else patch(f, { filterLines: !f.view.filterLines });
    },
    (f) => f.pl.session.searchOpen || f.view.match !== undefined || "no search to filter by (/)",
  ),
});

// ids that other views implement too: dispatched on the focused pane's view kind
registerViewActions(["logs"], {
  "nav.down": logs((f) => f.pl.session.moveCursor(1)),
  "nav.up": logs((f) => f.pl.session.moveCursor(-1)),
  "nav.top": logs((f) => f.pl.session.cursorTop()),
  "nav.pageDown": logs((f) => f.pl.session.moveCursor(f.pl.session.pageRows)),
  "nav.pageUp": logs((f) => f.pl.session.moveCursor(-f.pl.session.pageRows)),

  "filter.open": logs((f) => f.pl.session.openSearch()),
  "filter.apply": { when: () => focusedLogs()?.pl.session.searchOpen === true, run: () => void withLogs((f) => commitSearch(f)) },
  "filter.cancel": { when: () => focusedLogs()?.pl.session.searchOpen === true, run: () => void withLogs((f) => f.pl.session.closeSearch()) },
  "filter.cycleMode": {
    when: () => focusedLogs()?.pl.session.searchOpen === true,
    run: () => void withLogs((f) => f.pl.session.setDraft({ mode: nextMode(f.pl.session.draft.mode) })),
  },

  "search.next": {
    when: () => focusedLogs()?.pl.session.matcher?.highlights === true,
    enabled: () => (focusedLogs()?.pl.session.hits.length ?? 0) > 0 || "no matches",
    run: () => void withLogs((f) => step(f, 1)),
  },
  "search.previous": {
    when: () => focusedLogs()?.pl.session.matcher?.highlights === true,
    enabled: () => (focusedLogs()?.pl.session.hits.length ?? 0) > 0 || "no matches",
    run: () => void withLogs((f) => step(f, -1)),
  },
  // Esc ladder (§4.2): a search, then a selection, before the pane goes back
  "search.close": {
    when: () => {
      const f = focusedLogs();
      return !!f && !f.pl.session.searchOpen && f.view.match !== undefined;
    },
    run: () => void withLogs((f) => patch(f, { match: undefined, filterLines: false })),
  },
  "select.lines": logs(
    (f) => f.pl.session.startSelection(),
    (f) => f.pl.session.rowCount > 0 || "no lines",
  ),
  "select.clear": {
    when: () => focusedLogs()?.pl.session.anchor != null,
    run: () => void withLogs((f) => f.pl.session.clearSelection()),
  },
  "view.refresh": logs((f) => f.pl.streams.restart()),
});

function withLogs(fn: (f: FocusedLogs) => void): void {
  const f = focusedLogs();
  if (f) fn(f);
}

function step(f: FocusedLogs, dir: 1 | -1): void {
  if (f.pl.session.step(dir) === "wrapped") flash(dir > 0 ? "search wrapped to the top" : "search wrapped to the bottom");
}
