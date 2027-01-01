import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { backend, flash, toast, toasts, useScopeLayer, type ViewProps } from "../foundation";
import { cleanUntrusted } from "../ui/untrusted";
import { controls, importFile } from "./index";
import { times } from "./model";
import { errorText, forget, useItems } from "./store";
import "./incident.css";

const form = { scopes: [], below: "chords+esc" } as const;
const clock = (ms: number) => new Date(ms).toISOString().slice(11, 23);
const label = (text: string) => cleanUntrusted(text, 1000);

export default function IncidentView({ pane, view, focused, visible }: ViewProps<"incident">) {
  const items = useItems();
  const [selected, select] = useState(view.id);
  const [cursor, set] = useState<number | null>(null);
  const [playing, play] = useState(false);
  const [zoom, expand] = useState<number>();
  const [omit, exclude] = useState<number[]>([]);
  const [editing, focus] = useState(false);
  const [query, search] = useState("");
  const opener = useRef<HTMLButtonElement>(null);
  const item = items.find((i) => i.id === selected) ?? items[0];
  const data = item?.data;
  const ticks = useMemo(() => data ? times(data) : [], [data]);
  const pos = Math.min(cursor ?? ticks.length - 1, ticks.length - 1);
  const at = ticks[pos] ?? data?.at ?? 0;
  const included = data?.panels.filter((_, i) => !omit.includes(i)) ?? [];
  const reset = (id?: string) => { select(id); set(null); play(false); expand(undefined); exclude([]); search(""); };
  useScopeLayer(form, focused && editing);
  useEffect(() => { reset(view.id); }, [view.id]);
  useEffect(() => { set(null); play(false); expand(undefined); exclude([]); search(""); }, [item?.id]);

  const move = (delta: number) => { play(false); set(Math.min(ticks.length - 1, Math.max(0, pos + delta))); };
  const toggle = () => {
    if (ticks.length < 2) return;
    if (!playing && pos === ticks.length - 1) set(0);
    play(!playing);
  };
  const save = async () => {
    if (!data || !included.length) return flash("Choose a capture and at least one panel to export", "warn");
    try {
      if (await backend.incidentSave({ ...data, panels: included })) toast({ kind: "ok", text: "Exported " + included.length + " incident panels" });
    } catch (e) { toasts.error(errorText(e)); }
  };
  useLayoutEffect(() => {
    controls.set(pane, { move, play: toggle, save, focus: () => opener.current?.focus() });
    return () => { controls.delete(pane); };
  });
  useEffect(() => {
    if (!playing || !visible) return;
    if (pos >= ticks.length - 1) { play(false); return; }
    const id = setTimeout(() => set(pos + 1), 350);
    return () => clearTimeout(id);
  }, [playing, visible, pos, ticks]);

  return <div className="inc t-ui" data-view="incident"
    onFocusCapture={() => focus(true)} onBlurCapture={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) focus(false); }}>
    <div className="inc-head">
      <button ref={opener} onClick={() => void importFile()}>Open .kns</button>
      {items.map((i) => <button key={i.id} aria-pressed={item === i} onClick={() => reset(i.id)}>
        {label(i.title)} · {i.data ? clock(i.data.at).slice(0, 8) : i.stop ? "Watching" : i.status}
      </button>)}
    </div>
    {!data ? <div className="inc-empty t-body">
      <div className="t-label">{item ? label(item.context) : "Incident replay"}</div>
      <h2>{item ? label(item.title) : "Inspect a capture offline"}</h2>
      <p role="status">{item ? label(item.error || item.status) : "Open a .kns file or run :incident on a table row or log pane."}</p>
      {item?.stop && <p>One match records a window of logs and a snapshot of the workload. You can leave this pane while the breakpoint is armed.</p>}
      {item && (item.stop || item.error) && <button onClick={() => forget(item.id)}>{item.stop ? "Stop breakpoint" : "Dismiss"}</button>}
    </div> : <>
      <div className="inc-toolbar">
        <div className="inc-title t-mono">{label(data.context)} · {label(data.title)}</div>
        <span className="t-label">Offline · read only</span>
        <input type="search" aria-label="Search captured rows" placeholder="Find in capture" value={query} onChange={(e) => search(e.target.value)} />
        <button onClick={() => forget(item.id)}>Forget</button>
        <button className="inc-export" disabled={!included.length} onClick={() => void save()}>Export {included.length} panels</button>
      </div>
      <div className="inc-time">
        <button onClick={toggle} disabled={ticks.length < 2}>{playing ? "Pause" : "Play"}</button>
        <button onClick={() => move(-1)} disabled={!pos} aria-label="Earlier">‹</button>
        <button onClick={() => move(1)} disabled={pos === ticks.length - 1} aria-label="Later">›</button>
        <time className="t-mono">{new Date(at).toISOString().slice(0, 10)} {clock(at)} UTC</time>
        <input type="range" aria-label="Replay through timestamp" min="0" max={ticks.length - 1} value={pos} onChange={(e) => { play(false); set(+e.target.value); }}/>
        <span>{pos + 1} / {ticks.length}</span>
        <button onClick={() => { play(false); set(ticks.indexOf(data.at)); }}>Capture time</button>
        <button onClick={() => { play(false); set(null); }}>End</button>
      </div>
      <div className="inc-grid" data-zoom={zoom !== undefined || undefined}>
        {data.panels.map((p, i) => {
          if (zoom !== undefined && zoom !== i) return null;
          const rows = p.rows.filter((r) => (!r.at || r.at <= at) && (!query || (r.body + " " + r.source).toLowerCase().includes(query.toLowerCase())));
          if (rows[0]?.at) rows.sort((a,b) => b.at - a.at);
          const on = !omit.includes(i);
          return <section key={item.id + ":" + i} className="inc-panel">
            <div className="inc-label">
              <input aria-label={"Include " + label(p.title) + " in export"} type="checkbox" checked={on}
                onChange={() => exclude(on ? [...omit, i] : omit.filter((n) => n !== i))}/>
              <button aria-expanded={zoom === i} onClick={() => expand(zoom === i ? undefined : i)}>{label(p.title)}</button>
              <span>{rows.length} / {p.rows.length}</span>
              <button onClick={() => expand(zoom === i ? undefined : i)}>{zoom === i ? "Show all" : "Expand"}</button>
            </div>
            <div className="inc-meta" title={label(p.filter)}>{label(p.filter) || "Snapshot"}</div>
            <div className="inc-rows t-mono" tabIndex={0} aria-label={label(p.title)}>
              {!rows.length && <div className="inc-meta">No entries in this range</div>}
              {rows.map((r, n) => <div key={n} className="inc-row" data-hit={r.at === data.at || undefined} data-current={r.at === at || undefined}>
                <div className="inc-source">{!!r.at && <button tabIndex={-1} onClick={() => { set(ticks.indexOf(r.at)); play(false); }}>{clock(r.at)}</button>} {label(r.source)}</div>
                <div className="inc-body">{r.body}</div>
              </div>)}
            </div>
          </section>;
        })}
      </div>
      <div className="inc-note">Review checked panels before sharing · {data.redactions} values masked in capture · masking is best effort. Search and replay only change the preview.</div>
    </>}
  </div>;
}
