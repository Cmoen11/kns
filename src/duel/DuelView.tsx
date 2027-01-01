import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import {
  actionTip, backend, Button, flash, isTauri, openView, paneNamespace, runAction, tableView,
  usePaneContext, useScopeLayer, type ViewProps,
} from "../foundation";
import type { DuelResult, DuelSample, Forward } from "../ipc/types";
import { useForwards, watchForwards } from "../views/shell/forwards";
import { bindController } from "./index";
import {
  compare, ignoreIssue, MAX_CASES, MAX_IGNORED, pathIssue, readSuites, runCases, selectors, suiteKey,
  type Comparison, type Run, type Suites, type TestCase,
} from "./model";
import "./duel.css";

const store = createStore<Suites>(() => ({ cases: {} }));
let generation = 0;
async function reloadSuites() {
  const request = ++generation;
  try {
    const value = await backend.loadState("duel");
    if (request !== generation) return;
    store.setState(readSuites(value && typeof value === "object" && "schema" in value && value.schema === 1 && "data" in value ? value.data : null));
  } catch {
    flash("Could not read saved duel cases", "warn");
  }
}
const EMPTY: TestCase[] = [];
type ComparedRun = Run & { comparison?: Comparison };
function measured(run: Run): ComparedRun {
  return { ...run, comparison: run.result ? compare(run.result, run.ignore) : undefined };
}
// Tab and Shift+Tab belong to the form. Pane and window shortcuts still work.
const FORM = { scopes: ["duel"], below: "chords+esc" } as const;
type Target = Pick<Forward, "context" | "id" | "target" | "remotePort" | "address" | "localPort" | "status">;

function demoTarget(context: string): Target {
  return { context, id: "duel-demo", target: { kind: "service", namespace: "shop", name: "orders" },
    remotePort: 80, address: "127.0.0.1", localPort: 31001, status: "active" };
}

export default function DuelView(props: ViewProps<"duel">) {
  const context = usePaneContext(props.pane);
  return <Duel key={context} {...props} context={context} />;
}

function Duel({ pane, focused, visible, context }: ViewProps<"duel"> & { context: string }) {
  const forwards = useForwards((s) => s.list);
  const loaded = useForwards((s) => s.loaded);
  const error = useForwards((s) => s.error);
  useEffect(() => visible ? watchForwards() : undefined, [visible]);
  const options: Target[] = forwards.filter((f) => f.context === context);
  if (!isTauri) options.unshift(demoTarget(context));

  const [id, setId] = useState(isTauri ? "" : "duel-demo");
  const selected = options.find((f) => f.id === id);
  const key = selected ? suiteKey(selected) : "";
  const suite = useStore(store, (s) => s.cases[key] ?? EMPTY);
  const [port, setPort] = useState("8080");
  const [test, setTest] = useState<TestCase>({ path: isTauri ? "" : "/api/orders/123", ignore: isTauri ? "" : "timestamp" });
  const [runs, setRuns] = useState<Map<string, ComparedRun>>(new Map());
  const [progress, setProgress] = useState("");
  const [saving, setSaving] = useState(false);
  const [inside, setInside] = useState(false);
  const active = useRef<AbortController | null>(null);
  const pathInput = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const restore = useRef<HTMLElement | null>(null);
  const targetInput = useRef<HTMLSelectElement>(null);
  useScopeLayer(FORM, focused && visible && inside);
  useEffect(() => {
    if (!focused || !visible) return;
    const node = isTauri ? targetInput.current : pathInput.current;
    const a = document.activeElement;
    if (node && (!a || a === document.body || a === node.closest(".pane"))) node.focus({ preventScroll: true });
  }, [focused, visible]);
  useEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, []);
  useEffect(() => {
    if (!visible || !focused) return;
    void reloadSuites();
    const refresh = () => void reloadSuites();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [focused, visible]);

  const ongoing = !!progress || saving;
  // Native disabled controls lose focus while the command runs. Restore the original
  // control for keyboard users unless focus has moved elsewhere in the meantime.
  function rememberFocus() {
    const el = document.activeElement;
    restore.current = el instanceof HTMLElement && root.current?.contains(el) ? el : null;
  }
  useLayoutEffect(() => {
    if (ongoing || !restore.current) return;
    if (focused && visible && document.activeElement === document.body) {
      (restore.current.isConnected ? restore.current : pathInput.current)?.focus({ preventScroll: true });
    }
    restore.current = null;
  }, [ongoing, focused, visible]);
  const info = !selected ? "Choose an HTTP port-forward."
    : selected.status !== "active" ? "Wait for the forward to become active."
    : !/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535 ? "Enter a local port from 1 to 65535."
    : forwards.some((f) => f.address === "127.0.0.1" && f.localPort === +port) ? "Use your local application's port, separate from kns forwards."
    : undefined;
  const invalid = pathIssue(test.path) ?? ignoreIssue(test.ignore);
  const exists = suite.find((row) => row.path === test.path);
  const saveProblem = !key ? info : invalid ?? (!exists && suite.length >= MAX_CASES ? `Limit of ${MAX_CASES} cases for this target.` : undefined);
  const current = runs.get(test.path);
  const diff = useMemo(() => current?.result && current.ignore !== test.ignore
    ? compare(current.result, test.ignore) : current?.comparison, [current, test.ignore]);

  async function start(all: boolean) {
    if (active.current || saving) return;
    const issue = info ?? (all ? (!suite.length ? "Save a case first." : undefined) : invalid);
    if (issue) return flash(issue, "warn");
    rememberFocus();
    const batch = all ? suite : [test];
    const controller = new AbortController();
    active.current = controller;
    if (all) setTest(batch[0]);
    setRuns((before) => {
      // Keep at most the saved cases and one unsaved draft. Never accumulate arbitrary bodies.
      if (all) return new Map();
      const keep = new Set(suite.map((s) => s.path));
      return new Map([...before].filter(([path]) => keep.has(path) && path !== test.path));
    });
    let n = 0;
    setProgress(`Comparing 1 of ${batch.length}…`);
    try {
      await runCases(backend, { context, localPort: +port, forwardId: id }, batch, controller.signal, (row) => {
        const completed = measured(row);
        setRuns((s) => new Map(s).set(row.path, completed));
        if (row.error) setTest({ path: row.path, ignore: row.ignore });
        if (++n < batch.length) setProgress(`Comparing ${n + 1} of ${batch.length}…`);
      });
    } finally {
      if (active.current === controller) {
        active.current = null;
        setProgress("");
      }
    }
  }

  async function write(row: TestCase, remove: boolean) {
    if (ongoing) return;
    if (!remove && saveProblem) return flash(saveProblem, "warn");
    rememberFocus();
    setSaving(true);
    try {
      await backend.duelSave({ context, forwardId: id, path: row.path, localPort: 0 }, row.ignore, remove);
      await reloadSuites();
      if (!remove && current) setRuns((s) => new Map(s).set(test.path, { ...current, ignore: test.ignore, comparison: diff }));
      flash(remove ? "Case removed" : exists ? "Case updated" : "Case saved");
    } catch (e) {
      flash(e && typeof e === "object" && "message" in e ? String(e.message) : "Could not update this case.", "warn");
    } finally {
      setSaving(false);
    }
  }

  useLayoutEffect(() => bindController(pane, { run: () => void start(false), suite: () => void start(true), save: () => void write(test, false) }));

  // A draft can have different exclusions from its saved case. Keep the suite verdict tied
  // to the saved exclusions, even when a case is updated in the CLI while the pane is open.
  const verdicts = useMemo(() => {
    const outcomes = new Map<string, Comparison["outcome"]>();
    for (const row of suite) {
      const run = runs.get(row.path);
      if (run?.result && run.ignore !== row.ignore) outcomes.set(row.path, compare(run.result, row.ignore).outcome);
      else if (run) outcomes.set(row.path, run.comparison?.outcome ?? "Unavailable");
    }
    return outcomes;
  }, [suite, runs]);
  const matched = [...verdicts.values()].filter((v) => v === "Match").length;
  const completed = verdicts.size;
  return (
    <div ref={root} className="duel t-body" data-view="duel"
      onFocus={() => setInside(true)}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setInside(false); }}>
      <div className="duel-form">
        <div className="duel-title">
          <h2 className="t-dialog-title">Compare responses</h2>
          <span className="t-mono">{context}</span>
          {!isTauri && <span className="duel-note">Demo · simulated responses</span>}
        </div>
        <div className="duel-fields">
          <label>
            <span className="t-label">Cluster forward</span>
            <select ref={targetInput} value={selected?.id ?? ""} disabled={ongoing}
              onChange={(e) => { setId(e.target.value); setRuns(new Map()); }}>
              <option value="">{loaded ? "Select an HTTP forward" : "Loading forwards…"}</option>
              {options.map((f) => <option key={f.id} value={f.id} disabled={f.status !== "active"}>
                {f.target.namespace} / {f.target.kind === "workload" ? f.target.gvr.resource : f.target.kind}/{f.target.name}:{f.remotePort} · {f.address}:{f.localPort}
                {f.status !== "active" && ` (${f.status})`}
              </option>)}
            </select>
          </label>
          <label className="duel-port">
            <span className="t-label">Local port · 127.0.0.1</span>
            <input className="t-mono" value={port} inputMode="numeric" maxLength={5} disabled={ongoing}
              onChange={(e) => { setPort(e.target.value); setRuns(new Map()); }} />
          </label>
        </div>
        {error && <div className="duel-error" role="alert">{error}</div>}
        {isTauri && loaded && !options.length && (
          <div className="duel-actions">
            <span>Press F on a Service or workload to start a forward.</span>
            <Button onClick={() => openView(tableView({ group: "", version: "v1", resource: "services" }, paneNamespace(pane) || "*"), { newPane: "right", pane })}>Open Services</Button>
          </div>
        )}
        <div className="duel-fields">
          <label>
            <span className="t-label">GET path</span>
            <input className="t-mono" ref={pathInput} autoComplete="off" spellCheck={false} maxLength={2048}
              value={test.path} placeholder="/api/orders/123" disabled={ongoing}
              onChange={(e) => setTest({ ...test, path: e.target.value })} />
          </label>
          <label className="duel-ignore">
            <span className="t-label">Ignore JSON fields</span>
            <input className="t-mono" value={test.ignore} maxLength={MAX_IGNORED} disabled={ongoing}
              autoComplete="off" spellCheck={false} placeholder="timestamp, /meta/id"
              onChange={(e) => setTest({ ...test, ignore: e.target.value })} />
          </label>
        </div>
        <div className="duel-actions">
          <Button action="duel.run" variant="primary" disabled={ongoing || !!(info ?? invalid)}
            {...actionTip("duel.run", undefined, info ?? invalid)} onClick={() => runAction("duel.run", { pane })}>Compare</Button>
          <Button action="duel.save" disabled={ongoing || !!saveProblem}
            {...actionTip("duel.save", undefined, saveProblem)} onClick={() => runAction("duel.save", { pane })}>{exists ? "Update case" : "Save case"}</Button>
          {suite.length > 0 && <Button action="duel.suite" disabled={ongoing || !!info} {...actionTip("duel.suite", undefined, info)}
            onClick={() => runAction("duel.suite", { pane })}>Run suite</Button>}
          {!!progress && <Button onClick={() => { active.current?.abort(); setProgress("Stopping after this request…"); }}>Stop</Button>}
          <span role="status">{progress}</span>
        </div>
        <p className="duel-note">Use read-only test paths. Each comparison sends two anonymous HTTP GETs. Saved paths include query parameters. Keep credentials out.</p>
        {(info || (test.path && invalid) || (!invalid && saveProblem)) && <div className="duel-warning" role="status">{info ?? invalid ?? saveProblem}</div>}
      </div>

      {current?.error && <div className="duel-section duel-error" role="alert">{current.error}</div>}
      {current?.result && diff && (
        <Result key={test.path} result={current.result} diff={diff} ignore={test.ignore} disabled={ongoing}
          onIgnore={(ignore) => setTest({ ...test, ignore })} />
      )}
      {suite.length > 0 && (
        <section className="duel-section">
          <div className="duel-title">
            <h3 className="t-colhead">Saved cases ({suite.length})</h3>
            {completed > 0 && <span role="status">{matched} matched · {completed - matched} {completed - matched === 1 ? "needs" : "need"} review · {suite.length - completed} pending</span>}
          </div>
          {suite.map((row) => {
            const verdict = verdicts.get(row.path);
            return (
              <div className="duel-case" key={row.path} data-current={test.path === row.path || undefined}>
                <button className="duel-load" onClick={() => setTest(row)} disabled={ongoing}>
                  <span className="t-mono">GET {row.path}</span>
                  {row.ignore && <span className="duel-note">Ignore {row.ignore}</span>}
                </button>
                <span data-verdict={verdict}>{verdict ?? "Pending"}</span>
                <button className="duel-link" disabled={ongoing} aria-label={`Remove ${row.path}`} onClick={() => void write(row, true)}>Remove</button>
              </div>
            );
          })}
        </section>
      )}
    </div>
  );
}

function Summary({ label, sample }: { label: string; sample: DuelSample }) {
  return <div className="duel-summary">
    <span className="t-label">{label}</span>
    {"error" in sample ? <span className="duel-error">{sample.error}</span> :
      <span className="t-mono">HTTP {sample.status} · {sample.elapsedMs} ms · {sample.bytes.toLocaleString()} B</span>}
  </div>;
}

function Body({ label, sample }: { label: string; sample: DuelSample }) {
  if ("error" in sample) return null;
  return <details>
    <summary>{label} response</summary>
    <pre className="t-mono selectable" tabIndex={0}>{sample.body || "(empty)"}</pre>
  </details>;
}

function Result({ result, diff, ignore, onIgnore, disabled }: {
  result: DuelResult; diff: Comparison; ignore: string; onIgnore: (value: string) => void; disabled: boolean;
}) {
  return (
    <section className="duel-section">
      <div className="duel-title" role="status">
        <h3 className="t-dialog-title" data-verdict={diff.outcome}>{diff.outcome}</h3>
        {diff.outcome !== "Unavailable" && <span>{diff.count} {diff.count === 1 ? "difference" : "differences"} · {diff.ignored} ignored</span>}
      </div>
      <div className="duel-pair">
        <Summary label="Cluster" sample={result.cluster} />
        <Summary label="Local" sample={result.local} />
      </div>
      {!!diff.redacted && <p className="duel-warning">Masked or filtered content may hide differences. Redaction is best effort.</p>}
      {diff.unsafeNumber && <p className="duel-warning">Large numbers may lose precision. Review the response bodies.</p>}
      {diff.changes.length > 0 && <div className="duel-grid">
        <div className="duel-line t-colhead"><span>{diff.json ? "Field" : "Line"}</span><span>Cluster</span><span>Local</span></div>
        {diff.changes.map((change, i) => {
          const next = change.pointer ? [...selectors(ignore), change.pointer].join(", ") : "";
          return <div key={i} className="duel-line t-mono">
            <div><span className="selectable">{change.field}</span>
              {!!next && !ignoreIssue(next) && <button className="duel-link t-ui" disabled={disabled}
                onClick={() => onIgnore(next)} aria-label={`Ignore ${change.field}`}>Ignore</button>}
            </div>
            <span className="selectable">{change.cluster}</span>
            <span className="selectable">{change.local}</span>
          </div>;
        })}
      </div>}
      {diff.count > diff.changes.length && <span className="duel-note">Showing the first {diff.changes.length} differences.</span>}
      <Body label="Cluster" sample={result.cluster} />
      <Body label="Local" sample={result.local} />
    </section>
  );
}
