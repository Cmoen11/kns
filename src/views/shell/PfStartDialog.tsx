// "Start port-forward" dialog (docs/ux.md §13.5): the pod behind the row, its container ports
// preselected, local port (default = remote), bind address. Enter starts.
import { useEffect, useRef, useState } from "react";
import { backend, CORE_PODS, currentContext, kindName, toast, toObjRef, type OverlayProps } from "../../foundation";
import type { BackendError, PodRef } from "../../ipc/types";
import { Dialog, Facts, Field, objectFacts, RadioGroup } from "../../ui";
import { startForward } from "./forwards";
import type { PfStartProps } from "./open";
import { containerPorts, forwardHost, parseLocalPort, parsePort, portLabel, validAddress, type ContainerPort } from "./ports";

import "./pf.css";

// The fields are prefilled (the container port, its mirror, 127.0.0.1): the dialog selects a
// field's value on keyboard focus (focusField in src/ui/Dialog.tsx), so typing replaces it.

const MAX_PODS = 12;
const CUSTOM = "custom";

const errorText = (e: unknown): string =>
  typeof e === "object" && e !== null && "message" in e ? String((e as BackendError).message) : String(e);

export default function PfStartDialog({ props, close }: OverlayProps<PfStartProps>) {
  const { ref, container } = props;
  const context = useRef(currentContext()).current;
  const [pods, setPods] = useState<PodRef[] | null>(null);
  const [pod, setPod] = useState("");
  const [ports, setPorts] = useState<ContainerPort[] | null>(null);
  const [remote, setRemote] = useState("");
  const [local, setLocal] = useState("");
  const [address, setAddress] = useState("127.0.0.1");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // the local port follows the remote one until the user edits it
  const localTouched = useRef(false);
  const remoteTouched = useRef(false);
  const remoteInput = useRef<HTMLInputElement>(null);

  // the container port arrives after the dialog took focus: select the prefill then too
  useEffect(() => {
    const el = remoteInput.current;
    if (el && !remoteTouched.current && el === document.activeElement) el.select();
  }, [ports]);

  useEffect(() => {
    let alive = true;
    backend.podsFor(toObjRef(ref, context)).then(
      (list) => {
        if (!alive) return;
        const sorted = [...list].sort((a, b) => Number(b.phase === "Running") - Number(a.phase === "Running"));
        setPods(sorted);
        setPod(sorted[0]?.name ?? "");
        if (sorted.length === 0) setError("No pod is behind this object.");
      },
      (e: unknown) => alive && setError(errorText(e)),
    );
    return () => {
      alive = false;
    };
  }, [ref, context]);

  const chosen = pods?.find((p) => p.name === pod);
  const namespace = chosen?.namespace;

  useEffect(() => {
    if (!pod || namespace === undefined) return;
    let alive = true;
    setPorts(null);
    backend.getJson({ context, gvr: CORE_PODS, namespace, name: pod }).then(
      (json) => {
        if (!alive) return;
        const own = container ? containerPorts(json, container) : [];
        const found = own.length > 0 ? own : containerPorts(json);
        setPorts(found);
        if (found.length > 0 && !remoteTouched.current) {
          setRemote(String(found[0].port));
          if (!localTouched.current) setLocal(String(found[0].port));
        }
      },
      // ports are a convenience: the remote port can still be typed
      () => alive && setPorts([]),
    );
    return () => {
      alive = false;
    };
  }, [pod, namespace, container, context]);

  const changeRemote = (text: string) => {
    setRemote(text);
    if (!localTouched.current) setLocal(text);
  };

  const remotePort = parsePort(remote);
  const localPort = parseLocalPort(local);
  const addressOk = validAddress(address);
  const reason =
    busy ? "starting"
    : !chosen ? "no pod"
    : remotePort === null ? "enter the remote port"
    : localPort === null ? "the local port is not valid"
    : !addressOk ? "the address is not valid"
    : null;

  const start = () => {
    if (reason !== null || !chosen || remotePort === null || localPort === null) return;
    setBusy(true);
    setError(null);
    const origin = ref.gvr.resource === "pods" && ref.gvr.group === "" ? undefined : `${ref.gvr.resource}/${ref.name}`;
    startForward(
      { context, namespace: chosen.namespace, pod: chosen.name, remotePort, localPort: localPort || undefined, address: address.trim() },
      { origin, pod: origin ? { gvr: CORE_PODS, namespace: chosen.namespace, name: chosen.name } : ref },
    ).then(
      (f) => {
        toast({ kind: "ok", text: `Forwarding ${forwardHost(f)} -> ${f.pod}:${f.remotePort}` });
        close();
      },
      (e: unknown) => {
        setBusy(false);
        setError(errorText(e));
      },
    );
  };

  const shownPods = pods?.slice(0, MAX_PODS) ?? [];
  const portChoice = ports?.some((p) => String(p.port) === remote.trim()) ? remote.trim() : CUSTOM;

  return (
    <Dialog title="Port-forward" confirmLabel="Start" confirmDisabled={reason !== null} confirmDisabledReason={reason ?? undefined} onConfirm={start} onCancel={close}>
      <Facts facts={objectFacts({ kind: kindName(ref), name: ref.name, namespace: ref.namespace, context })} />
      {shownPods.length > 1 && (
        <RadioGroup legend="Pod" name="pf-pod" value={pod} options={shownPods.map((p) => ({ value: p.name, label: p.phase === "Running" ? p.name : `${p.name} (${p.phase})` }))} onChange={setPod} />
      )}
      {pods && pods.length > MAX_PODS && <p className="t-ui-multi">Showing {MAX_PODS} of {pods.length} pods.</p>}
      {ports && ports.length > 1 && (
        <RadioGroup
          legend="Container port"
          name="pf-port"
          value={portChoice}
          options={[...ports.map((p) => ({ value: String(p.port), label: portLabel(p) })), { value: CUSTOM, label: "other" }]}
          onChange={(v) => {
            if (v === CUSTOM) return;
            remoteTouched.current = true;
            changeRemote(v);
          }}
        />
      )}
      {/* remote and local side by side: they are a pair, and the dialog stays short enough for a small window */}
      <div className="pf-ports">
        <Field
          ref={remoteInput}
          label="Remote port"
          inputMode="numeric"
          placeholder={ports && ports.length === 0 ? "the pod declares none" : undefined}
          value={remote}
          onChange={(e) => {
            remoteTouched.current = true;
            changeRemote(e.target.value);
          }}
          error={remote.trim() !== "" && remotePort === null ? "1-65535" : undefined}
        />
        <Field
          label="Local port"
          inputMode="numeric"
          placeholder="any free port"
          value={local}
          onChange={(e) => {
            localTouched.current = true;
            setLocal(e.target.value);
          }}
          error={localPort === null ? "1-65535, or empty for any free port" : undefined}
        />
      </div>
      <Field label="Address" value={address} onChange={(e) => setAddress(e.target.value)} error={addressOk ? undefined : "an IP address or localhost"} />
      {error && (
        <p className="t-ui-multi" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}
