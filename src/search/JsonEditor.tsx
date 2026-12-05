// A plain CodeMirror editor for JSON bodies (the documents tab's DSL and the console): brackets
// matched and closed, history, Tab indents. Mod+Enter is the app's `os.run` (the key engine takes it first).
import { history, historyKeymap, indentWithTab, standardKeymap } from "@codemirror/commands";
import { bracketMatching, indentOnInput } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView, drawSelection, highlightActiveLine, keymap, lineNumbers, placeholder } from "@codemirror/view";
import { useEffect, useRef } from "react";
import { lookAndFeel } from "../views/doc/cm";

export interface JsonEditorHandle {
  text(): string;
  set(text: string): void;
  focus(): void;
}

export function JsonEditor({ initial, hint, label, onChange, handle, className }: {
  initial: string;
  hint: string;
  label: string;
  onChange?(text: string): void;
  handle: { current: JsonEditorHandle | null };
  className?: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const change = useRef(onChange);
  change.current = onChange;

  useEffect(() => {
    if (!host.current) return;
    const view = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: initial,
        extensions: [
          lineNumbers(),
          drawSelection(),
          highlightActiveLine(),
          history(),
          bracketMatching(),
          indentOnInput(),
          keymap.of([...standardKeymap, ...historyKeymap, indentWithTab]),
          lookAndFeel,
          placeholder(hint),
          EditorView.contentAttributes.of({ spellcheck: "false", autocorrect: "off", autocapitalize: "off", "aria-label": label }),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) change.current?.(u.state.doc.toString());
          }),
        ],
      }),
    });
    handle.current = {
      text: () => view.state.doc.toString(),
      set: (text) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: text.length } }),
      focus: () => view.focus(),
    };
    return () => {
      view.destroy();
      handle.current = null;
    };
    // created once
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return <div className={className ?? "os-editor"} ref={host} />;
}
