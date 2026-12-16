// Settings → Toolbox → Claude Code API key: store (or replace) the Anthropic API key Claude Code
// uses in toolbox pods, or remove it. The key goes to Rust, which keeps it in the OS keychain;
// the webview never reads it back (it only learns whether one is stored).
import { useState } from "react";
import type { OverlayProps } from "../foundation";
import { backend } from "../ipc";
import type { BackendError } from "../ipc/types";
import { Button, Dialog, Field, toast, toasts } from "../ui";

export interface ApiKeyDialogProps {
  stored: boolean;
  done: () => void;
}

/** Same shape check as Rust (apikey.rs check_key); Rust decides. */
export const plausibleKey = (k: string): boolean => /^sk-ant-[\x21-\x7e]{13,505}$/.test(k);

export default function ApiKeyDialog({ props, close }: OverlayProps<ApiKeyDialogProps>) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const k = key.trim();
  const ok = plausibleKey(k);
  const finish = () => {
    props.done();
    close();
  };
  const save = async () => {
    if (!ok || busy) return;
    setBusy(true);
    try {
      await backend.toolboxApiKeySet(k);
      toast({ kind: "ok", text: "API key stored in the keychain" });
      finish();
    } catch (e) {
      toasts.error(`Could not store the key: ${(e as BackendError)?.message ?? String(e)}`);
      setBusy(false);
    }
  };
  const remove = async () => {
    try {
      await backend.toolboxApiKeyClear();
      toast({ kind: "ok", text: "API key removed from the keychain" });
    } catch (e) {
      toasts.error(`Could not remove the key: ${(e as BackendError)?.message ?? String(e)}`);
    }
    finish();
  };
  return (
    <Dialog
      title="Claude Code API key for toolboxes"
      confirmLabel={props.stored ? "Replace key" : "Store key"}
      confirmDisabled={!ok || busy}
      confirmDisabledReason={ok ? undefined : "an Anthropic API key starts with sk-ant-"}
      onConfirm={() => void save()}
      onCancel={finish}
    >
      <Field
        label={props.stored ? "New key (a key is stored)" : "Anthropic API key"}
        type="password"
        value={key}
        autoComplete="off"
        onChange={(e) => setKey(e.target.value)}
        error={k !== "" && !ok ? "starts with sk-ant-, no spaces" : undefined}
      />
      <div className="t-ui-multi debug-lines">
        <div>
          Kept in the OS keychain (Keychain on macOS, Credential Manager on Windows); kns never shows it again. A toolbox with Claude Code can then sign in with it
          instead of a login in the pod.
        </div>
        <div>
          When you use it for a toolbox, kns puts it in a Secret in that namespace, deleted with the pod. Anyone who can read Secrets or exec into pods there can read it
          while the pod lives: use a key you can revoke, ideally one with a spend limit.
        </div>
      </div>
      {props.stored && (
        <Button variant="tertiary" onClick={() => void remove()}>
          Remove the stored key
        </Button>
      )}
    </Dialog>
  );
}
