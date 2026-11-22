// The generic `text` view (docs/plan-features.md §2.8): sections of plain text or a markdown
// subset, loaded from a registered source. DOM nodes only, through the tags in ALLOWED_TAGS;
// never innerHTML, and links are shown as text (nothing opens a URL).
import { createElement, useEffect, useState, type ReactNode } from "react";
import { PaneSlot } from "../../panes/slots";
import { EmptyState } from "../../ui";
import type { ViewProps } from "../registry";
import { blockTag, inlineTag, parseMarkdown, type Block, type Inline } from "./markdown";
import { textSourceLoader, type TextDoc, type TextSection } from "./sources";
import "./text.css";

function renderInline(nodes: Inline[]): ReactNode[] {
  return nodes.map((n, i) => {
    const children = n.t === "text" || n.t === "code" ? n.text : renderInline(n.children);
    return n.t === "text" ? children : createElement(inlineTag(n), { key: i }, children);
  });
}

function renderBlock(b: Block, key: number): ReactNode {
  const tag = blockTag(b);
  switch (b.t) {
    case "heading":
    case "paragraph":
      return createElement(tag, { key, className: `txt-${b.t}` }, renderInline(b.children));
    case "list":
      return createElement(tag, { key, className: "txt-list" }, b.items.map((item, i) => createElement("li", { key: i }, renderInline(item))));
    case "code":
      return createElement(tag, { key, className: "txt-pre" }, createElement("code", null, b.text));
  }
}

function Section({ section }: { section: TextSection }) {
  return (
    <section className="txt-section" data-section={section.id}>
      {section.title && <div className="txt-section-title t-ui">{section.title}</div>}
      {section.format === "plain" ? <pre className="txt-pre">{section.body}</pre> : <div className="txt-md">{parseMarkdown(section.body).map(renderBlock)}</div>}
    </section>
  );
}

type Load = { state: "loading" } | { state: "none" } | { state: "error"; message: string } | { state: "ok"; doc: TextDoc };

export default function TextView({ view }: ViewProps<"text">) {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const source = view.source;
  useEffect(() => {
    const loader = textSourceLoader(source.by);
    if (!loader) {
      setLoad({ state: "none" });
      return;
    }
    let alive = true;
    setLoad({ state: "loading" });
    loader(source).then(
      (doc) => alive && setLoad({ state: "ok", doc }),
      (e: unknown) => alive && setLoad({ state: "error", message: e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e) }),
    );
    return () => {
      alive = false;
    };
  }, [source]);

  if (load.state === "none") return <EmptyState compact>no text source registered for {source.by}</EmptyState>;
  if (load.state === "loading") return <EmptyState compact>loading</EmptyState>;
  if (load.state === "error") return <EmptyState compact>{load.message}</EmptyState>;
  return (
    <div className="txt">
      <PaneSlot name="count">{load.doc.sections.length}</PaneSlot>
      <div className="txt-scroll">
        {load.doc.sections.length === 0 ? <EmptyState compact>empty</EmptyState> : load.doc.sections.map((s) => <Section key={s.id} section={s} />)}
      </div>
    </div>
  );
}
