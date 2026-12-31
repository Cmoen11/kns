// REVIEW (docs/ux.md §13.2 step 3): the diff of the server version against the edit, split when
// the pane is at least 720 wide, else unified. Read-only; keys are the review.* actions.
import { getChunks, MergeView, unifiedMergeView } from "@codemirror/merge";
import { EditorState } from "@codemirror/state";
import { EditorView, highlightActiveLine } from "@codemirror/view";
import { useEffect, useRef, useState, type RefObject } from "react";
import type { PaneId } from "../../types";
import { changeIndex } from "./review-model";
import { getUi, patchReview, reviewControllers } from "./session";
import { reviewExtensions, type DocFormat } from "./cm";
import { SPLIT_MIN } from "./controller";

export interface ReviewProps {
  pane: PaneId;
  messages: RefObject<HTMLDivElement | null>;
  before: string;
  after: string;
  format: DocFormat;
  wrap: boolean;
  /** user override; null = by width */
  split: boolean | null;
}

const COLLAPSE = { margin: 3, minSize: 6 };

export function Review({ pane, messages, before, after, format, wrap, split }: ReviewProps) {
  const host = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(true);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    // clientWidth is CSS px, so this holds under zoom
    const measure = () => setWide(el.clientWidth >= SPLIT_MIN);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const sideBySide = split ?? wide;
  useEffect(() => {
    const parent = host.current;
    if (!parent) return;
    const ext = reviewExtensions(format, wrap);
    const merge = sideBySide ? new MergeView({
      parent,
      a: { doc: before, extensions: ext },
      b: { doc: after, extensions: [ext, highlightActiveLine()] },
      gutter: true,
      highlightChanges: true,
      collapseUnchanged: COLLAPSE,
    }) : null;
    const view = merge?.b ?? new EditorView({
      parent,
      state: EditorState.create({
        doc: after,
        extensions: [ext, highlightActiveLine(), unifiedMergeView({ original: before, mergeControls: false, gutter: true, highlightChanges: true, collapseUnchanged: COLLAPSE })],
      }),
    });
    // Split scrolls as a pair. Unified scrolls inside CodeMirror. Expanded details temporarily
    // take the same navigation keys so a server response of any length is readable.
    const area = () => getUi(pane).review?.details && messages.current ? messages.current : merge ? parent : view.scrollDOM;
    const chunks = getChunks(view.state)?.chunks ?? [];
    let current = -1;
    patchReview(pane, { position: `${chunks.length} change${chunks.length === 1 ? "" : "s"}` });
    reviewControllers.set(pane, {
      move(lines) { area().scrollTop += lines * view.defaultLineHeight; },
      page(dir) { area().scrollTop += dir * Math.max(view.defaultLineHeight, area().clientHeight - view.defaultLineHeight); },
      edge(end) { area().scrollTop = end === "top" ? 0 : area().scrollHeight; },
      change(dir) {
        current = changeIndex(current, chunks.length, dir);
        const chunk = chunks[current];
        if (!chunk) return;
        patchReview(pane, { details: false, position: `Change ${current + 1}/${chunks.length}` });
        parent.dataset.navigated = "true";
        const anchor = Math.min(chunk.fromB, view.state.doc.length);
        view.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: "center" }) });
      },
    });
    return () => {
      reviewControllers.delete(pane);
      delete parent.dataset.navigated;
      if (merge) merge.destroy();
      else view.destroy();
    };
  }, [pane, messages, before, after, format, wrap, sideBySide]);

  return <div className="doc-review" ref={host} data-layout={sideBySide ? "split" : "unified"} />;
}
