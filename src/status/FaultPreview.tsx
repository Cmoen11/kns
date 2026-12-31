import { useEffect, useState } from "react";
import { SOURCE_LABEL, timeLabel } from "../diag/timeline-model";
import { evidenceText, kindTag, logSummary } from "../diag/why-model";
import { ActionButton, backend, Glyph, toObjRef } from "../foundation";
import type { Diagnosis, Evidence, TimelineRow } from "../ipc/types";
import { assertIdentity } from "../store/identity";
import { cleanUntrusted as clean } from "../ui/untrusted";
import { diagnosisContext, KIND, noPrevious, type Entry } from "./fault-model";
import type { Preview } from "./faults";
import { useLogPreview } from "./log-preview";

interface Props {
  context: string;
  item: Entry;
  mode: Preview;
}

function EvidenceLine({ evidence }: { evidence: Evidence }) {
  const e = evidence;
  if (e.type === "logLine") {
    const message = logSummary(e.text);
    return (
      <div className="fq-evidence">
        <span className="t-ui">{timeLabel(e.ts)} · {clean(e.container)} · {e.previous ? "previous log" : "log"}</span>
        <div>{clean(message, 4096)}</div>
        {message !== e.text && <details><summary>Original line</summary>{clean(e.text, 16_384)}</details>}
      </div>
    );
  }
  return (
    <div className="fq-evidence">
      <span className="t-ui">{e.type === "event" && e.event.lastSeen && `${timeLabel(e.event.lastSeen)} · `}{kindTag(e)}</span>
      <div>{clean(evidenceText(e), 4096)}</div>
    </div>
  );
}

function Why({ diagnosis, item }: { diagnosis: Diagnosis; item: Entry }) {
  const { earliest, revision } = diagnosisContext(diagnosis.findings);
  const findings = diagnosis.findings.filter((finding) => finding !== revision);
  const hasPrevious = !noPrevious(item) && (findings.some((f) => f.evidence.some((e) => e.type === "logLine" && e.previous))
    || ((item.reading.restarts ?? 0) > 0 && !/pull|pending|creating/i.test(item.reading.word)));
  const next = hasPrevious ? "Check previous logs" : /pull/i.test(item.reading.word) ? "Check image pull events"
    : /pending|creating/i.test(item.reading.word) ? "Check scheduling events" : "Check recent changes";
  return (
    <>
      <div className="fq-meta t-ui">Checked at {timeLabel(diagnosis.at)} · {findings.length} finding{findings.length !== 1 && "s"}</div>
      {(earliest || revision) && (
        <div className="fq-chronology">
          {earliest && <div>Earliest warning or error shown · {timeLabel(earliest.at)} · {clean(earliest.source)}</div>}
          {revision && <>
            <div>Recent change · {clean(revision.title)}</div>
            <div className="fq-meta t-ui">The link to this fault is unconfirmed.</div>
          </>}
        </div>
      )}
      {findings.length === 0 &&
        <div className="fq-finding">
          <strong>No known cause found</strong>
          <p>Checked {clean(diagnosis.checked.join(", "))}</p>
        </div>
      }
      {findings.map((finding, i) => (
        <div className="fq-finding" key={i}>
          <strong><Glyph state={finding.severity === "info" ? "progress" : finding.severity} /> {clean(finding.title)}</strong>
          {finding.detail && <p>{clean(finding.detail, 2048)}</p>}
          {i === 0 && <ActionButton action={hasPrevious ? "faults.previous" : "faults.timeline"} label={next} showKeys className="fq-suggest" />}
          {finding.evidence.map((e, index) => <EvidenceLine key={index} evidence={e} />)}
        </div>
      ))}
      {!findings.length && <ActionButton action={hasPrevious ? "faults.previous" : "faults.timeline"} label={next} showKeys className="fq-suggest" />}
    </>
  );
}

function Timeline({ rows }: { rows: TimelineRow[] }) {
  const first = rows.find((row) => row.severity === "warn" || row.severity === "error");
  return (
    <>
      <div className="fq-meta t-ui">Last hour · oldest first{first && ` · first alert shown at ${timeLabel(first.at)}`}</div>
      {rows.length > 0 ? <p>Nearby events may be unrelated.</p> : <p>No recorded events in this window.</p>}
      {rows.map((r, i) => (
        <div key={i} className="fq-evidence">
          <span className="t-ui">{timeLabel(r.at)} · {SOURCE_LABEL[r.source]}{r.severity && ` · ${r.severity}`}</span>
          <div>{clean(r.what, 2048)}</div>
        </div>
      ))}
    </>
  );
}

function Logs({ item, context, mode }: Props) {
  const { lines, messages, loading } = useLogPreview(item.ref, context, mode === "previous");
  return (
    <>
      <div className="fq-meta t-ui">{mode === "previous" ? "Previous run" : "Latest logs"} · {loading ? "Loading…" : `${lines.length} lines · snapshot`}</div>
      {messages.map((msg, i) => <div className="fq-warning" key={i}>{msg}</div>)}
      {!lines.length && !loading && <p>No {mode === "previous" && "previous "}log lines available.</p>}
      {lines.map((line, i) => (
        <div className="fq-evidence" key={i}>
          <span className="t-ui">{timeLabel(line.ts)} · {item.resource !== "pods" && `${clean(line.pod)}/`}{clean(line.container)}{line.level && ` · ${line.level}`}</span>
          <div>{clean(line.msg || line.text, 4096)}</div>
          {line.msg && line.msg !== line.text && <details><summary>Original line</summary>{clean(line.text, 16_384)}</details>}
        </div>
      ))}
    </>
  );
}

// This component is keyed by context, UID, status and mode by the caller. Unmount
// cancels the scheduled read and ignores in-flight results, including late errors.
function Report({ item, context, mode }: Props) {
  const [result, set] = useState<Diagnosis | TimelineRow[] | string | null>(null);
  const { namespace, name, uid, gvr: { resource, version, group } } = item.ref;
  useEffect(() => {
    let gone = false;
    const timer = setTimeout(async () => {
      const ref = { namespace, name, uid, gvr: { resource, version, group } };
      try {
        await assertIdentity(ref, context);
        if (gone) return;
        const obj = toObjRef(ref, context);
        const data = mode === "timeline"
          ? (await backend.timeline(obj, 60)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
          : await backend.diagnose(obj);
        if (!gone) set(data);
      } catch (e) {
        if (!gone) set(clean(String((e as Error)?.message ?? e)));
      }
    }, 150);
    return () => { gone = true; clearTimeout(timer); };
  }, [context, namespace, name, uid, resource, version, group, mode]);
  if (result === null) return <p>Checking {clean(name)}…</p>;
  if (typeof result === "string") return <p className="fq-warning">{result}</p>;
  return Array.isArray(result) ? <Timeline rows={result} /> : <Why diagnosis={result} item={item} />;
}

export function FaultPreview(props: Props) {
  const { context, item, mode } = props;
  const { reading, ref, before, change } = item;
  const summary = (s: Entry["reading"]) => [s.word, s.ready && `${s.ready} ready`, s.restarts !== null && `${s.restarts} restarts`, s.revision].filter(Boolean).join(" · ");
  return (
    <section className="fq-preview t-body" aria-label="Following selected fault">
      <div className="fq-toolbar">
        <ActionButton action="faults.why" label="Why" active={mode === "why"} showKeys />
        <ActionButton action="faults.logs" label="Logs" active={mode === "logs"} showKeys />
        <ActionButton action="faults.previous" label="Previous logs" active={mode === "previous"} showKeys />
        <ActionButton action="faults.timeline" label="Timeline" active={mode === "timeline"} showKeys />
      </div>
      <div className="fq-report">
        <div className="fq-meta t-ui">Following selection · {clean(context)} / {clean(ref.namespace)} / {KIND[item.resource]}</div>
        <h3>{clean(ref.name)}</h3>
        <div className="fq-description">{change && `${change} · `}{clean(summary(reading))}</div>
        {before && <div className="fq-meta t-ui">Baseline · {clean(summary(before))}</div>}
        {mode === "previous" && noPrevious(item) ? <p>No previous run recorded for this pod.</p>
          : mode === "logs" || mode === "previous" ? <Logs {...props} /> : <Report {...props} />}
      </div>
      <div className="fq-toolbar fq-footer">
        <ActionButton action="nav.open" label={`Open ${mode === "previous" ? "previous logs" : mode === "why" ? "diagnosis" : mode}`} showKeys />
        {mode !== "why" && <ActionButton action="filter.clear" label="Back to Why" showKeys />}
      </div>
    </section>
  );
}
