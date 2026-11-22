// Text sources for the generic `text` view (docs/plan-features.md §2.8). Owners register theirs:
// `doc` (I, bundled docs/tools.md), `bundle` (C2), `snippet` (F), `pack` (G).
import type { TextSource } from "../../types";

export interface TextSection {
  id: string;
  title: string;
  /** untrusted when it comes from a cluster or an agent; rendered as text */
  body: string;
  format: "plain" | "markdown";
}

export interface TextDoc {
  title: string;
  sections: TextSection[];
}

export type TextSourceBy = TextSource["by"];
export type TextLoader<B extends TextSourceBy = TextSourceBy> = (src: Extract<TextSource, { by: B }>) => Promise<TextDoc>;

const loaders = new Map<TextSourceBy, TextLoader>();

/** Registers the loader for one source kind. Re-registering replaces (HMR safe). */
export function registerTextSource<B extends TextSourceBy>(by: B, load: TextLoader<B>): () => void {
  const entry = load as unknown as TextLoader;
  loaders.set(by, entry);
  return () => {
    if (loaders.get(by) === entry) loaders.delete(by);
  };
}

/** The loader registered for `by`, or undefined. */
export function textSourceLoader(by: TextSourceBy): TextLoader | undefined {
  return loaders.get(by);
}
