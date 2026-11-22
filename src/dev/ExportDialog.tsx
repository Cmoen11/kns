// Export / copy-as dialog of the env view (docs/plan-features.md §3 B-dev): format, destination
// (file in a save dialog Rust opens, or the clipboard); on a protected context the workload name
// must be typed (tier 2).
import { useState } from "react";
import type { OverlayProps } from "../foundation";
import type { EnvFormat } from "../ipc/types";
import { Dialog, Facts, Field, Literal, RadioGroup } from "../ui";
import type { ExportProps } from "./flows";

const FORMATS: readonly { value: EnvFormat; label: string }[] = [
  { value: "dotenv", label: ".env (KEY=value)" },
  { value: "powershell", label: "PowerShell ($env:KEY = 'value')" },
  { value: "posix", label: "POSIX shell (export KEY='value')" },
];

export default function ExportDialog({ props, close }: OverlayProps<ExportProps>) {
  const { workload, context, keys, secretKeys, clipboardOnly, typeToConfirm, onExport, onCancel } = props;
  const [format, setFormat] = useState<EnvFormat>("dotenv");
  const [destination, setDestination] = useState<"file" | "clipboard">(clipboardOnly ? "clipboard" : "file");
  const [typed, setTyped] = useState("");
  const reason = typeToConfirm !== undefined && typed.trim() !== typeToConfirm ? `type ${typeToConfirm}` : null;
  return (
    <Dialog
      title={clipboardOnly ? "Copy env as" : "Export env"}
      confirmLabel={destination === "file" ? "Choose file…" : "Copy"}
      confirmDisabled={reason !== null}
      confirmDisabledReason={reason ?? undefined}
      onConfirm={() => {
        if (reason !== null) return;
        close();
        onExport(format, destination);
      }}
      onCancel={() => {
        close();
        onCancel();
      }}
    >
      <Facts
        facts={[
          { label: "workload", value: workload },
          { label: "context", value: context },
          { label: "keys", value: `${keys} (${secretKeys} from secrets)` },
        ]}
      />
      <RadioGroup legend="Format" name="env-format" value={format} options={FORMATS} onChange={setFormat} />
      {!clipboardOnly && (
        <RadioGroup
          legend="Destination"
          name="env-dest"
          value={destination}
          options={[
            { value: "file", label: "A file (save dialog)" },
            { value: "clipboard", label: "The clipboard (clears itself)" },
          ]}
          onChange={setDestination}
        />
      )}
      {secretKeys > 0 && <p className="t-ui-multi">{secretKeys === 1 ? "The secret value is" : `The ${secretKeys} secret values are`} written in plain text. Untick keys in the env view to leave them out.</p>}
      {typeToConfirm !== undefined && (
        <Field
          label={
            <>
              Protected context: type <Literal>{typeToConfirm}</Literal>
            </>
          }
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
        />
      )}
    </Dialog>
  );
}
