import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { backend, paneContext } from "../../foundation";
import { Button, Dialog, Field } from "../../ui";
import { cleanUntrusted } from "../../ui/untrusted";
import { divergence, eventLabel, idsOf, requestOf, serviceOf, timeline, traceQuery, type EvidenceLine, type TraceQuery } from "./investigation";
import { Coverage, Evidence, useLogSnapshot, type LogTool } from "./LogEvidence";
import { traceIndices } from "./trace-indices";
import { errorText, searchIndex, searchNamespace, type TraceIndex, type TraceSearch } from "./trace-search";
import { formatClock } from "./time";

const PAGE = 24;

function TraceStep({ line, start, selected, onPick }: {
  line?: EvidenceLine; start: number; selected: boolean; onPick: () => void;
}) {
  if (!line) return <td className="li-muted">—</td>;
  const code = requestOf(line)?.status;
  const bad = (code ?? 0) >= 400 || line.level === "error" || line.level === "fatal";
  return (
    <td>
      <button type="button" onClick={onPick} aria-pressed={selected}>
        <span className="li-step">
          <span className="t-mono li-muted">{formatClock(line.ms)}</span>
          <span className="t-mono">{cleanUntrusted(serviceOf(line), 90)}</span>
          <span className="t-mono li-muted">+{line.ms - start} ms</span>
        </span>
        <span className={bad ? "li-bad" : undefined}>{bad ? "Error · " : ""}{cleanUntrusted(eventLabel(line), 170)}</span>
      </button>
    </td>
  );
}

function TraceHeader({ id, lines }: { id: string; lines: EvidenceLine[] }) {
  return (
    <th>
      <div className="t-mono">{cleanUntrusted(id, 128)}</div>
      <div className="li-muted">{lines.length} events{lines.length > 1 ? ` · ${lines[lines.length - 1].ms - lines[0].ms} ms observed` : ""}</div>
    </th>
  );
}

function Timeline({ tool, lines, query }: { tool: LogTool; lines: EvidenceLine[]; query: TraceQuery }) {
  const [picked, setPicked] = useState<EvidenceLine>();
  const [from, setFrom] = useState(0);
  const a = useMemo(() => timeline(lines, query.key, query.id), [lines, query]);
  const b = useMemo(() => timeline(lines, query.key, query.second), [lines, query]);
  const diff = a.length && b.length ? divergence(a, b) : null;
  const total = Math.max(a.length, b.length);
  if (!total) return <p role="status">No exact matches yet. Check the field and ID, or search more pods.</p>;
  const choose = (line: EvidenceLine) => setPicked(picked === line ? undefined : line);
  const page = from >= total ? 0 : from;
  const move = (offset: number) => { setFrom(offset); setPicked(undefined); };
  return (
    <>
      {query.second && (
        <div className="li-actions" role="status">
          {!a.length || !b.length ? "Both IDs need matching events to compare."
            : diff === null ? "No differences in the observed sequence."
            : <>First observed difference at event {diff + 1}.
              {(diff < page || diff >= page + PAGE) && <Button onClick={() => move(Math.floor(diff / PAGE) * PAGE)}>Show difference</Button>}
            </>}
        </div>
      )}
      <div className="li-table">
        <table className="li-trace">
          <thead><tr><TraceHeader id={query.id} lines={a} />{query.second && <TraceHeader id={query.second} lines={b} />}</tr></thead>
          <tbody>
            {Array.from({ length: Math.min(PAGE, total - page) }, (_, i) => {
              const n = page + i;
              const expanded = !!picked && (a[n] === picked || b[n] === picked);
              return (
                <TraceRow key={n} tool={tool} a={a} b={b} n={n} diff={diff} compare={!!query.second}
                  picked={expanded ? picked : undefined} choose={choose} />
              );
            })}
          </tbody>
        </table>
      </div>
      {total > PAGE && (
        <div className="li-actions">
          <Button disabled={!page} onClick={() => move(page - PAGE)}>Previous</Button>
          {page + 1}–{Math.min(total, page + PAGE)} of {total}
          <Button disabled={page + PAGE >= total} onClick={() => move(page + PAGE)}>Next</Button>
        </div>
      )}
      <p className="li-muted t-ui">Select an event for the source line. Events are paired by time order. Missing logs, reused IDs and clock skew can change the sequence.</p>
    </>
  );
}

function TraceRow({ tool, a, b, n, diff, compare, picked, choose }: {
  tool: LogTool; a: EvidenceLine[]; b: EvidenceLine[]; n: number; diff: number | null;
  compare: boolean; picked?: EvidenceLine; choose: (line: EvidenceLine) => void;
}) {
  return (
    <>
      <tr data-diff={diff === n || undefined}>
        <TraceStep line={a[n]} selected={a[n] === picked} start={a[0]?.ms} onPick={() => choose(a[n])} />
        {compare && <TraceStep line={b[n]} selected={b[n] === picked} start={b[0]?.ms} onPick={() => choose(b[n])} />}
      </tr>
      {picked && <tr><td colSpan={compare ? 2 : 1}><Evidence tool={tool} line={picked} /></td></tr>}
    </>
  );
}

export default function Trace(tool: LogTool) {
  const { props, close } = tool;
  const snap = useLogSnapshot(props);
  const [query, setQuery] = useState(() => traceQuery(snap, props.args));
  const [ns, setNs] = useState(() => snap.selected?.namespace || timeline(snap.lines, query.key, query.id)[0]?.namespace || snap.lines[0]?.namespace || "");
  const [indices] = useState(() => traceIndices(props.context));
  const [result, setResult] = useState<TraceSearch>();
  const [loading, setLoading] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const deferred = useDeferredValue(query);
  const lines = useMemo(() => result ? [...snap.lines, ...result.lines] : snap.lines, [snap, result]);
  const ids = idsOf(snap.selected);
  const valid = !!query.id && !!query.key;
  function reset(update?: Partial<TraceQuery>) {
    controller.current?.abort();
    setResult(undefined);
    setLoading(false);
    if (update) setQuery({ ...query, ...update });
  }
  async function search(index?: TraceIndex) {
    if (!valid || paneContext(props.pane) !== props.context) return;
    reset();
    const c = controller.current = new AbortController();
    setLoading(true);
    try {
      if (index && !traceIndices(props.context).includes(index)) throw new Error("The selected index is no longer open.");
      const extra = index
        ? await searchIndex(backend, props.context, index, query, c.signal)
        : await searchNamespace(backend, props.context, ns, query, snap.lines, c.signal);
      if (!c.signal.aborted) setResult(extra);
    } catch (e) {
      if (!c.signal.aborted) setResult({ lines: [], summary: "Search incomplete", issues: [errorText(e)] });
    } finally {
      if (!c.signal.aborted) setLoading(false);
    }
  }

  return (
    <Dialog title="Trace · request timeline" onCancel={close} cancelLabel="Close"
      confirmLabel={loading ? "Stop search" : "Search namespace"} confirmDisabled={!valid || !ns}
      confirmDisabledReason="Enter a field, ID and namespace." onConfirm={() => loading ? reset() : void search()}>
      <div className="log-investigation">
        <Coverage context={props.context} snap={snap} />
        <div className="li-fields">
          <Field label="Field" maxLength={128} value={query.key} onChange={(e) => reset({ key: e.target.value })} />
          <Field label="Request ID" maxLength={1024} value={query.id} placeholder="Exact value" onChange={(e) => reset({ id: e.target.value })} />
          <Field label="Compare with" maxLength={1024} value={query.second} placeholder="Optional second ID" onChange={(e) => reset({ second: e.target.value })} />
        </div>
        {ids.length > 1 && <div className="li-actions">
          {ids.map(([key, id], i) => <Button key={i} onClick={() => reset({ key, id, second: "" })}>{cleanUntrusted(key, 60)}</Button>)}
        </div>}
        <div className="li-fields">
          <Field label="Namespace" value={ns} maxLength={63} onChange={(e) => { reset(); setNs(e.target.value); }} />
          <div className="li-muted t-ui">Search adds recent logs from up to 8 other pods. Reads at most 500 lines per container from the last 15 minutes.</div>
        </div>
        {!!indices.length && <div className="li-actions">
          {indices.map((target, i) => <Button key={i} disabled={loading || !valid} onClick={() => void search(target)}>
            Search {cleanUntrusted(target.name, 40)} / {cleanUntrusted(target.index, 50)}
          </Button>)}
        </div>}
        <div role="status" className="li-muted t-ui">
          {loading ? "Searching…" : result ? cleanUntrusted(result.summary) : "Showing matches in this pane. To include OpenSearch, open its index beside these logs."}
        </div>
        {!!result?.issues.length && <div className="li-issues" role="alert">{result.issues.map((v, i) => <p key={i}>{cleanUntrusted(v)}</p>)}</div>}
        {valid ? <Timeline tool={tool} lines={lines} query={deferred} key={JSON.stringify(deferred)} />
          : <p>Enter a field and ID, or select a log line containing a traceId, requestId, correlationId or orderId.</p>}
      </div>
    </Dialog>
  );
}
