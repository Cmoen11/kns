// The doc view (docs/ux.md §13.1, §13.2): one CodeMirror editor for describe, YAML, JSON and
// secrets in view, edit and review. This module is the lazy chunk; everything CodeMirror lives
// behind it. React renders only the chrome around the editor; the document never enters React.
import { useEffect, useMemo, useRef, type RefObject } from "react";
import { LAYERS } from "../../actions";
import { PaneSlot, useScopeLayer, useWorkspace, type ViewProps } from "../../foundation";
import type { DocView as DocViewState, PaneId } from "../../types";
import { ActionButton, ActionHint, BarInput, Button, EmptyState, FilterChip, Glyph, Toolbar, runAction, type ToolbarItem } from "../../ui";
import { useOwners } from "../../diff/owners-state";
import { Controller } from "./controller";
import { Review } from "./Review";
import { useCatalog } from "../../catalog/store";
import { gitRepository, ownerWarning } from "./review-model";
import { controllers, useDocUi, type ReviewState } from "./session";
import "./doc.css";

function SearchBar({ pane }: { pane: PaneId }) {
  useScopeLayer(LAYERS.searchInput);
  const query = useDocUi(pane, (s) => s.query);
  const mode = useDocUi(pane, (s) => s.searchMode);
  const error = useDocUi(pane, (s) => s.searchError);
  return (
    <BarInput
      label="Search"
      autoFocus
      value={query}
      chip={<FilterChip mode={mode === "re" ? "RE" : "TEXT"} />}
      error={error ?? undefined}
      onChange={(e) => controllers.get(pane)?.setQuery(e.currentTarget.value)}
      onBlur={() => controllers.get(pane)?.applySearch()}
    />
  );
}

/** §13.2 step 7. Its keys are editor.discardConfirm / editor.stay in the dialog.discard scope. */
function DiscardDialog({ pane, secret }: { pane: PaneId; secret: boolean }) {
  useScopeLayer(LAYERS.dialogDiscard);
  const stay = useRef<HTMLButtonElement>(null);
  // focus leaves the editor, or typed keys would still reach the buffer behind the dialog
  useEffect(() => stay.current?.focus(), []);
  return (
    <div className="k-scrim doc-scrim">
      <div className="k-dialog k-overlay" role="alertdialog" aria-modal="true" aria-label="Discard changes">
        <h2 className="k-dialog-title t-dialog-title">Discard changes?</h2>
        <div className="k-dialog-body t-body">
          {secret ? "The edited secret values are not saved anywhere." : "The edit and its draft are dropped."}
        </div>
        <div className="k-dialog-footer">
          <Button variant="tertiary" action="editor.discardConfirm" onClick={() => runAction("editor.discardConfirm", { pane })}>
            Discard
          </Button>
          <Button ref={stay} variant="primary" action="editor.stay" onClick={() => runAction("editor.stay", { pane })}>
            Keep editing
          </Button>
        </div>
      </div>
    </div>
  );
}

function ReviewLines({ review, messages }: { review: ReviewState; messages: RefObject<HTMLDivElement | null> }) {
  const { dryRun, message, warnings, conflict, flux, argo, applying, target, details, position } = review;
  const repo = useCatalog((s) => gitRepository(s.catalog, target.namespace, review));
  const warning = ownerWarning(review);
  const owner = flux ? `${flux.resource === "kustomizations" ? "Kustomization" : "HelmRelease"} ${flux.namespace}/${flux.name}` : argo;
  useEffect(() => {
    if (messages.current) messages.current.scrollTop = 0;
  }, [messages, details, message]);
  return (
    <div className="doc-lines doc-result t-ui-multi" data-details={details || undefined}>
      <div ref={messages} className="doc-messages selectable" role="status">
        <div className="doc-line doc-target">
          <span>{[target.context, target.namespace, `${target.kind} ${target.name}`].filter(Boolean).join(" / ")}</span>
          <span className="doc-outcome">
            {!applying && dryRun !== "running" && <Glyph state={dryRun === "ok" ? "ok" : "error"} />}
            {applying ? "Applying…" : dryRun === "running" ? "Dry run…" : dryRun === "ok" ? "Dry run OK" : "Failed"}
          </span>
        </div>
        {warning && (
          <div className="doc-line" data-state="warn">
            <Glyph state="warn" />
            <span className="doc-line-text">
              {warning} {repo ? <ActionButton action="review.git" label="Change in Git" icon="open" showLabel showKeys /> : "Change it in Git to keep it."}
            </span>
          </div>
        )}
        {details && owner && <div className="doc-line"><span className="doc-line-text">Managed by {owner}{repo && ` · ${repo}`}</span></div>}
        {details && !warnings.length && dryRun === "ok" && <div className="doc-line">The server returned no warnings.</div>}
        {flux && <div className="doc-line"><ActionHint action="review.suspendFlux" label="suspend Flux first" /></div>}
        {conflict && (
          <div className="doc-line doc-conflict" data-state="warn">
            <Glyph state="warn" />
            <span className="doc-line-text">
              {conflict === "version" ? (
                <>The object changed on the server. Nothing was applied. <ActionHint action="review.rebase" label="rebase onto the new version" /></>
              ) : (
                <>Another field manager owns fields this edit changes. <ActionHint action="review.apply" label="take them over (asks first)" /></>
              )}
            </span>
          </div>
        )}
        {dryRun === "error" && (
          <div className="doc-line" data-state="error">
            <Glyph state="error" />
            <span className="doc-line-text">{message ?? "Dry run failed"}</span>
          </div>
        )}
        {warnings.map((w, i) => (
          <div className="doc-line" data-state="warn" key={i}>
            <Glyph state="warn" />
            <span className="doc-line-text">{w}</span>
          </div>
        ))}
      </div>
      <div className="doc-line doc-review-acts">
        <ActionButton action="review.apply" className="doc-act" icon="check" label={conflict === "fieldManager" ? "Force apply…" : "Apply"} showLabel showKeys keep />
        <ActionButton action="review.back" className="doc-act" icon="back" label="Back to edit" showLabel showKeys keep />
        <ActionButton action="review.details" className="doc-act" label="Details" active={!!details} showLabel showKeys keep />
        <span className="doc-change-nav">
          <span role="status">{position}</span>
          <ActionButton action="review.previousChange" className="doc-act" icon="up" showKeys keep />
          <ActionButton action="review.nextChange" className="doc-act" icon="caret" showKeys keep />
        </span>
      </div>
    </div>
  );
}

const FORMAT_SEGMENTS = [["describe", "Describe"], ["yaml", "YAML"], ["json", "JSON"]] as const;

/**
 * The pane-header toolbar (docs/frontend.md §17): every button is an action of the mode the pane
 * is in, so a click does what the key (and vim's :w / :q / :e) does. Pressed states are the
 * pane's own state.
 */
function DocToolbar({ pane, view }: { pane: PaneId; view: DocViewState }) {
  const hasQuery = useDocUi(pane, (s) => s.query !== "");
  const folded = useDocUi(pane, (s) => s.folded);
  const revealed = useDocUi(pane, (s) => s.revealed > 0);
  const diffGutter = useDocUi(pane, (s) => s.diffGutter);
  const reviewRevealed = useDocUi(pane, (s) => s.review?.revealed ?? false);
  const discardAsk = useDocUi(pane, (s) => s.discardAsk);
  const owners = useOwners(pane, (s) => s.on);
  const drift = useOwners(pane, (s) => s.drift);
  // 0 = no source pane, 1 = linked, 2 = following
  const link = useWorkspace((ws) => {
    const l = ws?.panes[pane]?.link;
    return ws && l && l.source !== null && ws.panes[l.source] ? (l.follow ? 2 : 1) : 0;
  });
  const { mode, format, wrap, managedFields } = view;

  const items = useMemo<ToolbarItem[]>(() => {
    if (discardAsk) return []; // the dialog is modal
    // Order = what a narrow pane keeps (the rest is in "more"): the way forward and the way out
    // first, then what is used most, the toggles after that. A toolbar's left end never moves:
    // optional buttons sit at the end of their group, labels do not change with the state.
    if (mode === "review") {
      return [
        { action: "review.apply", icon: "check", label: "Apply", showLabel: true },
        { action: "review.back", icon: "back", label: "Back", showLabel: true },
        "|",
        { action: "res.whatif", label: "Impact", showLabel: true },
        { action: "review.toggleSplit", icon: "columns" },
        { action: "editor.wrap", icon: "wrap", active: wrap },
        { action: "review.revealSecret", icon: "eye", active: reviewRevealed },
        "|",
        // only while there is a conflict / a Flux owner (their scopes): last, so nothing shifts
        "review.rebase",
        "review.suspendFlux",
      ];
    }
    if (mode === "edit") {
      return [
        { action: "editor.review", icon: "check", label: "Review", showLabel: true },
        // one label clean or dirty (the button must not change width while typing): dirty, it asks
        { action: "editor.leave", icon: "close", label: "Cancel", showLabel: true },
        "|",
        { action: "editor.find", icon: "search" },
        { action: "editor.copy", icon: "copy" },
        { action: "editor.diffGutter", icon: "diff", active: diffGutter },
        { action: "editor.wrap", icon: "wrap", active: wrap },
        { action: "editor.foldAll", icon: "fold", active: folded },
        ...(hasQuery ? (["|", { action: "editor.findNext", icon: "caret" }] as const) : []),
      ];
    }
    return [
      "res.edit",
      "|",
      { action: "filter.open", icon: "search", label: "search", active: hasQuery },
      "doc.copy",
      { action: "doc.wrap", active: wrap },
      { action: "doc.foldAll", icon: "fold", active: folded },
      // kept (disabled) outside YAML, so what follows never moves
      { action: "doc.managedFields", icon: "logs", active: managedFields, keep: true },
      // field owners (D): kept (disabled) outside YAML like managed fields
      { action: "doc.fieldOwners", icon: null, label: "Owners", active: owners, keep: true },
      { action: "doc.driftOnly", icon: null, label: "Drift", active: drift, keep: true },
      "|",
      // a secret has one view (its segments would be three dead buttons): reveal instead
      ...(format === "secret"
        ? [{ action: "secret.revealToggle", active: revealed } as const]
        : FORMAT_SEGMENTS.map(([f, label], i) => ({ action: "doc.format", icon: null, label, args: [f], active: format === f, join: i > 0 }) as const)),
      "|",
      "view.refresh",
      "hub.help",
      ...(link ? [{ action: "pane.followToggle", icon: "link", active: link === 2 } as const] : []),
      // stepping through the matches: only with a search, at the end
      ...(hasQuery ? (["|", { action: "search.previous", icon: "up" }, { action: "search.next", icon: "caret" }] as const) : []),
    ];
  }, [mode, format, wrap, managedFields, hasQuery, folded, revealed, diffGutter, reviewRevealed, discardAsk, link, owners, drift]);

  return (
    <PaneSlot name="toolbar">
      <Toolbar className={mode === "view" ? "doc-tb" : "doc-tb doc-tb-work"} label="Document" items={items} />
    </PaneSlot>
  );
}

export default function DocView({ pane, view, focused, visible }: ViewProps<"doc">) {
  const host = useRef<HTMLDivElement>(null);
  const messages = useRef<HTMLDivElement>(null);
  const ctl = useRef<Controller | null>(null);
  const latest = useRef({ view, focused, visible });
  latest.current = { view, focused, visible };

  useEffect(() => {
    const now = latest.current;
    const c = new Controller(pane, host.current!, now.view, now.focused, now.visible);
    ctl.current = c;
    return () => {
      ctl.current = null;
      c.destroy();
    };
  }, [pane]);
  useEffect(() => ctl.current?.sync(view, focused, visible), [view, focused, visible]);

  const loading = useDocUi(pane, (s) => s.loading);
  const loadError = useDocUi(pane, (s) => s.loadError);
  const dirty = useDocUi(pane, (s) => s.dirty);
  const searchInput = useDocUi(pane, (s) => s.searchInput);
  const query = useDocUi(pane, (s) => s.query);
  const searchMode = useDocUi(pane, (s) => s.searchMode);
  const matches = useDocUi(pane, (s) => s.matches);
  const current = useDocUi(pane, (s) => s.current);
  const apiError = useDocUi(pane, (s) => s.apiError);
  const revealed = useDocUi(pane, (s) => s.revealed);
  const diffGutter = useDocUi(pane, (s) => s.diffGutter);
  const discardAsk = useDocUi(pane, (s) => s.discardAsk);
  const review = useDocUi(pane, (s) => s.review);
  const vim = useDocUi(pane, (s) => s.vim);
  const vimKeys = useDocUi(pane, (s) => s.vimKeys);
  const owners = useOwners(pane, (s) => (s.on ? (s.drift ? `Drift ${s.driftCount}` : "Owners") : null));
  const inReview = view.mode === "review" && review !== null;

  return (
    <div className="doc" data-focused={focused || undefined} data-mode={view.mode}>
      <PaneSlot name="chips">
        {searchInput ? (
          <SearchBar pane={pane} />
        ) : query ? (
          <FilterChip mode={searchMode === "re" ? "RE" : "TEXT"} value={query} onRemove={() => ctl.current?.closeSearch()} />
        ) : null}
      </PaneSlot>
      <DocToolbar pane={pane} view={view} />
      <PaneSlot name="labels">
        {dirty && <span>Edited</span>}
        {inReview && review.conflict && <span>Conflict</span>}
        {diffGutter && <span>Diff</span>}
        {view.wrap && <span>Wrap</span>}
        {view.mode === "view" && view.format === "yaml" && view.managedFields && <span>Managed</span>}
        {view.mode === "view" && view.format === "yaml" && owners && <span>{owners}</span>}
        {revealed > 0 && <span>Revealed {revealed}</span>}
        {vim && !inReview && <span>{vimKeys ? `Vim ${vimKeys}` : "Vim"}</span>}
      </PaneSlot>
      <PaneSlot name="count">{query && !inReview ? `${matches === 0 ? 0 : current + 1}/${matches}` : null}</PaneSlot>

      {inReview && <ReviewLines review={review} messages={messages} />}
      {apiError && !inReview && (
        <div className="doc-lines t-ui" role="alert">
          <div className="doc-line" data-state="error">
            <Glyph state="error" />
            <span className="doc-line-text">{apiError}</span>
          </div>
        </div>
      )}
      <div className="doc-editor" ref={host} hidden={inReview || loadError !== null} />
      {inReview && <Review pane={pane} messages={messages} before={review.before} after={review.after} format={view.format} wrap={view.wrap} split={review.split} />}
      {loadError !== null && <EmptyState compact>{loadError}</EmptyState>}
      {loading && loadError === null && <div className="doc-loading t-ui">loading</div>}
      {discardAsk && <DiscardDialog pane={pane} secret={view.format === "secret"} />}
    </div>
  );
}
