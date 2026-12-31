import type { LogsView } from "../../types";

// Keep the full, redacted snippet in memory only, for the life of this particular search.
type Snippet = { ts: string; text: string; previous: boolean; pod: string; container: string };
const snippets = new WeakMap<NonNullable<LogsView["match"]>, Snippet>();
export function rememberEvidence(match: NonNullable<LogsView["match"]>, line: Snippet): void {
  snippets.set(match, line);
}
export function originalLine(view: LogsView): Snippet | undefined {
  const line = view.match && snippets.get(view.match);
  if (line && view.previous === line.previous && view.target.by === "object" && line.pod === view.target.ref.name && line.container === view.container) return line;
}
