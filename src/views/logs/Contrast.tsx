import { useMemo, useState } from "react";
import { showOverlay } from "../../foundation";
import { Button, Dialog, Field } from "../../ui";
import { cleanUntrusted } from "../../ui/untrusted";
import { contrast, failed, idsOf, pickRequest, requestOf, successful, type Difference, type RequestLine } from "./investigation";
import { Coverage, Evidence, useLogSnapshot, type LogTool } from "./LogEvidence";

function Rate({ n, total }: { n: number; total: number }) {
  const pct = (n / total) * 100;
  return (
    <td>
      <div>{n} / {total} <span className="li-muted">({pct.toFixed(1)}%)</span></div>
      <div className="li-bar"><span style={{ width: pct + "%" }} /></div>
    </td>
  );
}

export default function Contrast(tool: LogTool) {
  const { props, close } = tool;
  const snap = useLogSnapshot(props);
  const requests = useMemo(() => snap.lines.map(requestOf).filter((r): r is RequestLine => !!r), [snap]);
  const current = pickRequest(requests, snap.selected);
  const [path, setPath] = useState(props.args[0] ?? current?.path ?? "");
  const [method, setMethod] = useState(props.args.length ? "" : current?.method ?? "");
  const [picked, setPicked] = useState<Difference | null>(null);
  const report = useMemo(() => contrast(requests, path.trim(), method.trim().toUpperCase()), [requests, path, method]);
  const chosen = picked && report.differences.includes(picked) ? picked : null;
  const initial = current && current.line === snap.selected && (!path || path === current.path) && (!method || method === current.method) ? current : undefined;
  const bad = chosen?.example ?? (initial && failed(initial) ? initial : report.example);
  const good = chosen?.control ?? (initial && successful(initial) ? initial : report.control);
  const traces = idsOf(bad?.line);
  const controls = idsOf(good?.line);
  const first = traces.find(([k]) => controls.some(([name]) => k === name)) ?? traces[0];
  const second = first && controls.find(([k, id]) => k === first[0] && id !== first[1]);
  function trace() {
    if (!first) return;
    close();
    showOverlay("logs.trace", { ...props, args: [first.join("="), second?.[1] ?? ""] });
  }
  const ready = report.bad > 0 && report.good > 0;
  return (
    <Dialog title="Contrast · HTTP responses" onCancel={close} cancelLabel="Close"
      confirmLabel={!first ? "All routes" : second ? "Compare traces" : "Trace failure"}
      onConfirm={() => first ? trace() : (setPath(""), setMethod(""))}
      confirmDisabled={!first && !path && !method} confirmDisabledReason="No request ID or active scope">
      <div className="log-investigation">
        <Coverage context={props.context} snap={snap} />
        <div className="li-fields">
          <Field label="Method" value={method} placeholder="Any" onChange={(e) => setMethod(e.target.value)} />
          <Field label="Path or route · exact" value={path} placeholder="All paths" onChange={(e) => setPath(e.target.value)} />
          <Button onClick={() => { setMethod(""); setPath(""); }}>All routes</Button>
        </div>
        <div className="li-summary" role="status">
          <span><span className="li-bad">{report.bad}</span> failed (4xx / 5xx)</span>
          <span><span className="li-good">{report.good}</span> successful (2xx)</span>
          <span className="li-muted">{report.other} redirects excluded</span>
        </div>
        {!ready ? (
          <p>{!requests.length
            ? "No HTTP status codes found. Try logs containing a structured status or HTTP access lines."
            : "This scope needs at least one failed and one successful response. Try all routes or a longer log range."}</p>
        ) : (
          <>
            <p className="li-muted">Counts are log lines. A larger gap means this value is more common among failures.</p>
            {report.differences.length ? (
              <div className="li-table">
                <table className="t-mono">
                  <thead><tr><th>Field and value</th><th>Failed</th><th>Successful</th><th>Gap (pp)</th></tr></thead>
                  <tbody>
                    {report.differences.slice(0, 25).map((d, i) => (
                      <tr key={i} data-picked={d === chosen || undefined}>
                        <td>
                          <button type="button" aria-pressed={d === chosen} onClick={() => setPicked(d === chosen ? null : d)}>
                            <span className="li-muted">{cleanUntrusted(d.field)}</span> {cleanUntrusted(d.value)}
                          </button>
                        </td>
                        <Rate n={d.bad} total={report.bad} /><Rate n={d.good} total={report.good} />
                        <td>+{(d.gap * 100).toFixed(1)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <p>No field values occur more often among failed responses.</p>}
            <div className="li-muted t-ui">
              {report.differences.length > 25 && "Showing the 25 largest gaps. "}
              {report.capped && "Some fields exceeded the category limit. "}
              {Math.min(report.bad, report.good) < 5 && "Small sample. "}
              Select a field value to inspect examples.
            </div>
          </>
        )}
        {bad && <><h3 className="t-label">Failed · {bad.status}</h3><Evidence tool={tool} line={bad.line} /></>}
        {good && <><h3 className="t-label">Successful · {good.status}{chosen && !chosen.control ? " · different value" : ""}</h3><Evidence tool={tool} line={good.line} /></>}
      </div>
    </Dialog>
  );
}
