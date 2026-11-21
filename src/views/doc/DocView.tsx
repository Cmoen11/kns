// The doc view (docs/ux.md §13.1, §13.2): one CodeMirror editor for describe, YAML, JSON and
// secrets in view, edit and review. This module is the lazy chunk; everything CodeMirror lives
// behind it. React renders only the chrome around the editor; the document never enters React.
import { useEffect, useRef } from "react";
import { LAYERS } from "../../actions";
import { PaneSlot, useScopeLayer, type ViewProps } from "../../foundation";
import type { PaneId } from "../../types";
import { BarInput, Button, EmptyState, FilterChip, Glyph, Keys } from "../../ui";
import { Controller } from "./controller";
import { Review } from "./Review";
import { controllers, useDocUi } from "./session";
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
          <Button variant="tertiary" action="editor.discardConfirm" onClick={() => controllers.get(pane)?.discard()}>
            Discard
          </Button>
          <Button ref={stay} variant="primary" action="editor.stay" onClick={() => controllers.get(pane)?.stay()}>
            Keep editing
          </Button>
        </div>
      </div>
    </div>
  );
}

function ReviewLines({ pane }: { pane: PaneId }) {
  const dryRun = useDocUi(pane, (s) => s.review?.dryRun);
  const message = useDocUi(pane, (s) => s.review?.message ?? null);
  const warnings = useDocUi(pane, (s) => s.review?.warnings);
  const conflict = useDocUi(pane, (s) => s.review?.conflict ?? null);
  const flux = useDocUi(pane, (s) => s.review?.flux ?? null);
  const applying = useDocUi(pane, (s) => s.review?.applying ?? false);
  return (
    <div className="doc-lines t-ui" role="status">
      {applying ? (
        <div className="doc-line">applying</div>
      ) : dryRun === "running" ? (
        <div className="doc-line">dry run running</div>
      ) : dryRun === "ok" ? (
        <div className="doc-line">
          <Glyph state="ok" />
          <span>dry run ok</span>
          <span className="doc-line-hint"><Keys action="review.apply" /> applies</span>
        </div>
      ) : (
        <div className="doc-line" data-state="error">
          <Glyph state="error" />
          <span className="doc-line-text">{message ?? "dry run failed"}</span>
        </div>
      )}
      {conflict === "version" && (
        <div className="doc-line">
          <span className="t-label">Conflict</span>
          <span>the object changed on the server</span>
          <span className="doc-line-hint"><Keys action="review.rebase" /> rebases</span>
        </div>
      )}
      {conflict === "fieldManager" && (
        <div className="doc-line">
          <span className="t-label">Conflict</span>
          <span>another field manager owns these fields</span>
          <span className="doc-line-hint"><Keys action="review.apply" /> forces after a confirm</span>
        </div>
      )}
      {warnings?.map((w, i) => (
        <div className="doc-line" data-state="warn" key={i}>
          <Glyph state="warn" />
          <span className="doc-line-text">{w}</span>
        </div>
      ))}
      {flux && (
        <div className="doc-line" data-state="warn">
          <Glyph state="warn" />
          <span className="doc-line-text">
            Managed by Flux ({flux.resource === "kustomizations" ? "Kustomization" : "HelmRelease"} {flux.namespace}/{flux.name}): this change will be reverted
          </span>
          <span className="doc-line-hint"><Keys action="review.suspendFlux" /> suspends it first</span>
        </div>
      )}
    </div>
  );
}

export default function DocView({ pane, view, focused, visible }: ViewProps<"doc">) {
  const host = useRef<HTMLDivElement>(null);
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
      <PaneSlot name="labels">
        {dirty && <span>Edited</span>}
        {inReview && review.conflict && <span>Conflict</span>}
        {diffGutter && <span>Diff</span>}
        {view.wrap && <span>Wrap</span>}
        {view.mode === "view" && view.format === "yaml" && view.managedFields && <span>Managed</span>}
        {revealed > 0 && <span>Revealed {revealed}</span>}
        {vim && !inReview && <span>{vimKeys ? `Vim ${vimKeys}` : "Vim"}</span>}
      </PaneSlot>
      <PaneSlot name="count">{query && !inReview ? `${matches === 0 ? 0 : current + 1}/${matches}` : null}</PaneSlot>

      {inReview && <ReviewLines pane={pane} />}
      {apiError && !inReview && (
        <div className="doc-lines t-ui" role="alert">
          <div className="doc-line" data-state="error">
            <Glyph state="error" />
            <span className="doc-line-text">{apiError}</span>
          </div>
        </div>
      )}
      <div className="doc-editor" ref={host} hidden={inReview || loadError !== null} />
      {inReview && <Review before={review.before} after={review.after} format={view.format} wrap={view.wrap} split={review.split} />}
      {loadError !== null && <EmptyState compact>{loadError}</EmptyState>}
      {loading && loadError === null && <div className="doc-loading t-ui">loading</div>}
      {discardAsk && <DiscardDialog pane={pane} secret={view.format === "secret"} />}
    </div>
  );
}
