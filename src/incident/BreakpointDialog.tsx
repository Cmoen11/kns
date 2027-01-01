import { useState } from "react";
import { Checkbox, Dialog, Field, openView, RadioGroup, type OverlayProps } from "../foundation";
import { arm } from "./breakpoint";
import { condition } from "./model";
import { errorText } from "./store";
import type { Arm } from "./index";
import "./incident.css";

export default function BreakpointDialog({ props, close }: OverlayProps<Arm>) {
  const [input, set] = useState(props.input || "status=500");
  const [duration, choose] = useState("30");
  const [sockets, toggle] = useState(false);
  const [error, fail] = useState("");
  let reason = "";
  try { condition(input); } catch (e) { reason = errorText(e); }
  return <Dialog title="Arm a log breakpoint" confirmLabel="Arm breakpoint" onCancel={close}
    confirmDisabled={!!reason} confirmDisabledReason={reason} onConfirm={() => {
      try {
        const id = arm({ ...props, input }, Number(duration), sockets);
        close();
        openView({ kind: "incident", id });
      } catch (e) { fail(errorText(e)); }
    }}>
    <div className="inc-refs t-mono">{props.context} · {props.refs.map((r) => r.namespace + "/" + r.name).join(", ")}</div>
    <Field label="Match all conditions" value={input} onChange={(e) => set(e.target.value)} error={reason} maxLength={500}/>
    <div className="inc-helper t-ui-multi">Match a field, level or phrase. Try <code>status=500 path=/api/checkout</code>, <code>level&gt;=warn</code> or <code>text=timeout</code>.</div>
    <RadioGroup name="window" legend="Before and after the match" value={duration} onChange={choose}
      options={["5","15","30","60"].map((value) => ({ value, label: value + " seconds" }))}/>
    <Checkbox label="Sample connections at the hit (exec cat in the matching pod)" checked={sockets} onChange={(e) => toggle(e.target.checked)}/>
    <div className="inc-helper t-ui-multi">Watches up to eight pods for one hour while this window is open. The first new match captures available logs, resource snapshots, events and metrics in memory. Stop it in Activity or :incidents.</div>
    {error && <div role="alert">{error}</div>}
  </Dialog>;
}
