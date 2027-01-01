import { useState } from "react";
import { CORE_PODS, flash, openView, paneContext, paneView, patchView, type OverlayProps } from "../../foundation";
import type { PaneId } from "../../types";
import { Button } from "../../ui";
import { cleanUntrusted } from "../../ui/untrusted";
import { snapshotLogs, type EvidenceLine, type LogSnapshot } from "./investigation";
import { logsOf } from "./sessions";
import { sourceKey } from "./targets";
import { formatClock } from "./time";
import "./investigation.css";

export type LogTool = OverlayProps<{ pane: PaneId; context: string; args: readonly string[] }>;

export function useLogSnapshot({ pane, context }: LogTool["props"]): LogSnapshot {
  const [snapshot] = useState(() => {
    const source = logsOf(pane);
    return source && paneContext(pane) === context ? snapshotLogs(source.session, source.streams.pods) : { lines: [], skipped: 0 };
  });
  return snapshot;
}

export function Coverage({ context, snap }: { context: string; snap: LogSnapshot }) {
  return (
    <div className="li-muted t-ui">
      {cleanUntrusted(context)} · {snap.lines.length.toLocaleString()} buffered lines before filters
      {snap.skipped > 0 ? ` · ${snap.skipped.toLocaleString()} older lines omitted` : ""}
    </div>
  );
}

function available({ props: p }: LogTool) {
  return paneContext(p.pane) === p.context && paneView(p.pane)?.kind === "logs";
}

/** Avoid silently selecting a nearby line when the original has rotated out or is filtered. */
export function reveal(tool: LogTool, l: EvidenceLine) {
  const pane = tool.props.pane, s = logsOf(pane)?.session;
  const e = l.seq === undefined ? undefined : s?.ring.get(l.seq);
  if (!s || !available(tool) || !e || e.ms !== l.ms || e.text !== l.text) {
    flash("The original line is no longer in this buffer.", "warn");
    return;
  }
  if (s.entryAtRow(s.rowOfSeq(e.seq)) !== e) {
    s.setFieldFilters([]);
    s.setApplied(null, false);
    patchView(pane, "logs", { match: undefined, filterLines: false });
    flash("Cleared log filters to show the original line.");
  }
  s.setCursor(e.seq);
  tool.close();
}

export function Evidence({ tool, line }: { tool: LogTool; line: EvidenceLine }) {
  const { pane, context } = tool.props;
  const s = logsOf(pane)?.session;
  const filtered = s && line.seq !== undefined && s.entryAtRow(s.rowOfSeq(line.seq))?.seq !== line.seq;
  const inspect = (kind: "why" | "timeline") => {
    if (!available(tool)) return;
    const ref = { gvr: CORE_PODS, namespace: line.namespace, name: line.pod };
    tool.close();
    openView(kind === "why" ? { kind, ref } : { kind, ref, sinceMinutes: 60 }, { pane, context, newPane: "right", follow: false });
  };
  return (
    <div className="li-evidence selectable">
      <div className="t-mono li-muted">{formatClock(line.ms)} · {cleanUntrusted(line.document || sourceKey(line))}</div>
      <div className="t-mono">{cleanUntrusted(line.text, 4096)}</div>
      {!line.document && (
        <div className="li-actions">
          {line.seq !== undefined && <Button onClick={() => reveal(tool, line)}>{filtered ? "Clear filters and show line" : "Show line"}</Button>}
          <Button onClick={() => inspect("why")}>Inspect pod</Button>
          <Button onClick={() => inspect("timeline")}>Pod timeline</Button>
        </div>
      )}
    </div>
  );
}
