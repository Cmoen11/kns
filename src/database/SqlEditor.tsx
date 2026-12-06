// The SQL editor of the database view: CodeMirror with the engine's SQL dialect and completion of
// keywords, schemas, tables and their columns (with types) while typing or on Ctrl+Space; Enter or
// Tab takes a suggestion, Esc closes the list. Mod+Enter is the app's `db.run` (the key engine
// takes it first).
import { acceptCompletion, autocompletion, closeCompletion, completionKeymap, type Completion } from "@codemirror/autocomplete";
import { history, historyKeymap, indentWithTab, standardKeymap, toggleComment } from "@codemirror/commands";
import { MySQL, PostgreSQL, sql, type SQLNamespace } from "@codemirror/lang-sql";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, drawSelection, highlightActiveLine, keymap, lineNumbers, placeholder } from "@codemirror/view";
import { useEffect, useRef } from "react";
import type { DbEngine, DbSchemaEntry } from "../ipc/types";
import { lookAndFeel } from "../views/doc/cm";

export interface SqlEditorHandle {
  text(): string;
  /** the selected text, or the statement under the cursor (between blank lines / semicolons) */
  statement(): string;
  set(text: string): void;
  focus(): void;
}

/** The statement around `pos`: text between the previous and next `;`, trimmed. */
export function statementAt(doc: string, pos: number): string {
  const before = doc.lastIndexOf(";", pos - 1);
  const after = doc.indexOf(";", pos);
  const s = doc.slice(before + 1, after < 0 ? doc.length : after).trim();
  if (s) return s;
  // the cursor right after a `;`: the statement it ends
  const prev = doc.lastIndexOf(";", before - 1);
  return doc.slice(prev + 1, before < 0 ? 0 : before).trim();
}

/** The completion list in the app's colours (a theme: it must outrank CodeMirror's own). */
const completionTheme = EditorView.theme({
  ".cm-tooltip.cm-tooltip-autocomplete": { background: "var(--k-bg-overlay)", border: "1px solid var(--k-frame)", borderRadius: "6px", overflow: "hidden" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": { fontFamily: "var(--k-font-mono)", maxHeight: "18em" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": { padding: "2px 10px 2px 8px", color: "var(--k-text)" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": { background: "var(--k-row-focus)", color: "var(--k-text)" },
  ".cm-completionDetail": { marginLeft: "1.5ch", fontStyle: "normal", color: "var(--k-text-muted)" },
  ".cm-completionMatchedText": { textDecoration: "none", color: "var(--k-accent)" },
});

/** schema → table → columns, as @codemirror/lang-sql completes them: `orders.` lists the columns. */
export function sqlNamespace(schemas: readonly DbSchemaEntry[]): { [k: string]: SQLNamespace } {
  const ns: { [k: string]: SQLNamespace } = {};
  for (const s of schemas) {
    const tables: { [k: string]: SQLNamespace } = {};
    for (const t of s.tables) {
      const columns: Completion[] = (t.columns ?? []).map((c) => ({ label: c.name, type: "property", detail: c.type }));
      tables[t.name] = { self: { label: t.name, type: t.kind === "table" || t.kind === "partitioned" ? "type" : "class", detail: t.kind }, children: columns };
    }
    ns[s.name] = { self: { label: s.name, type: "namespace", detail: "schema" }, children: tables };
  }
  return ns;
}

function completion(engine: DbEngine, schemas: readonly DbSchemaEntry[]) {
  const ns = sqlNamespace(schemas);
  const defaultSchema = engine === "postgres" ? (schemas.some((s) => s.name === "public") ? "public" : undefined) : undefined;
  return sql({ dialect: engine === "postgres" ? PostgreSQL : MySQL, schema: ns, defaultSchema, upperCaseKeywords: true });
}

export function SqlEditor({ engine, schemas, initial, onChange, handle }: {
  engine: DbEngine;
  schemas: readonly DbSchemaEntry[];
  initial: string;
  onChange(text: string): void;
  handle: { current: SqlEditorHandle | null };
}) {
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const lang = useRef(new Compartment());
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
          autocompletion({ activateOnTyping: true, maxRenderedOptions: 80, icons: false }),
          completionTheme,
          // the list's keys first: Enter and Tab take a suggestion, Esc closes the list
          keymap.of([...completionKeymap, { key: "Tab", run: acceptCompletion }, { key: "Escape", run: closeCompletion }]),
          keymap.of([...standardKeymap, ...historyKeymap, indentWithTab, { key: "Mod-/", run: toggleComment }]),
          lookAndFeel,
          lang.current.of(completion(engine, schemas)),
          placeholder("SELECT … — Mod+Enter runs the statement under the cursor"),
          EditorView.contentAttributes.of({ spellcheck: "false", autocorrect: "off", autocapitalize: "off", "aria-label": "SQL" }),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) change.current(u.state.doc.toString());
          }),
        ],
      }),
    });
    viewRef.current = view;
    handle.current = {
      text: () => view.state.doc.toString(),
      statement: () => {
        const sel = view.state.selection.main;
        if (!sel.empty) return view.state.sliceDoc(sel.from, sel.to).trim();
        return statementAt(view.state.doc.toString(), sel.head);
      },
      set: (text) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: text.length } }),
      focus: () => view.focus(),
    };
    return () => {
      view.destroy();
      viewRef.current = null;
      handle.current = null;
    };
    // created once; the language follows below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: lang.current.reconfigure(completion(engine, schemas)) });
  }, [engine, schemas]);

  return <div className="db-sql-editor" ref={host} />;
}
