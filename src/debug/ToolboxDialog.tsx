// The toolbox dialog (`:toolbox [image]`): namespace, distro image (presets and recent ones,
// editable), lifetime, zsh + Oh My Zsh (on by default), an optional node. Enter creates the pod.
import { useState } from "react";
import type { OverlayProps } from "../foundation";
import { Checkbox, Dialog, Facts, Field, RadioGroup } from "../ui";
import type { ToolboxDialogProps } from "./flows";
import { floatingTag, fullImage, TOOLBOX_LIFETIMES, validImage, validNamespace, validNodeName } from "./model";

export default function ToolboxDialog({ props, close }: OverlayProps<ToolboxDialogProps>) {
  const [namespace, setNamespace] = useState(props.namespace);
  const [image, setImage] = useState(props.image ?? props.images[0] ?? "");
  const [minutes, setMinutes] = useState(String(TOOLBOX_LIFETIMES[0].minutes));
  const [zsh, setZsh] = useState(true);
  const [tools, setTools] = useState(true);
  const [node, setNode] = useState("");
  const img = image.trim();
  const ns = namespace.trim();
  const nd = node.trim();
  const problem = !validNamespace(ns) ? "not a namespace name" : !validImage(img) ? "not an image reference" : !validNodeName(nd) ? "not a node name" : undefined;
  const done = (r: Parameters<ToolboxDialogProps["resolve"]>[0]) => {
    props.resolve(r);
    close();
  };
  const presets = props.images.map((i) => ({ value: i, label: i }));
  const radioValue = presets.some((p) => p.value === img) ? img : "other";
  const options = radioValue === "other" ? [...presets, { value: "other", label: "Other (typed above)" }] : presets;
  const hours = Number(minutes) / 60;

  return (
    <Dialog
      title="Toolbox shell"
      confirmLabel={props.protected ? "Next" : "Create and open shell"}
      confirmDisabled={!!problem}
      confirmDisabledReason={problem}
      onConfirm={() => !problem && done({ namespace: ns, image: img, minutes: Number(minutes), zsh, tools, node: nd || undefined })}
      onCancel={() => done(null)}
    >
      <Facts facts={[{ label: "context", value: props.protected ? `${props.context}  PROTECTED` : props.context }]} />
      <Field label="Namespace" value={namespace} onChange={(e) => setNamespace(e.target.value)} error={ns && !validNamespace(ns) ? "lowercase letters, digits and -" : undefined} />
      <Field
        label="Image"
        value={image}
        onChange={(e) => setImage(e.target.value)}
        error={img !== "" && !validImage(img) ? "no spaces or control characters, at most 255" : undefined}
      />
      <RadioGroup legend="Distro" name="toolbox-image" value={radioValue} options={options} onChange={(v) => v !== "other" && setImage(v)} />
      <RadioGroup
        legend="Lifetime"
        name="toolbox-lifetime"
        value={minutes}
        options={TOOLBOX_LIFETIMES.map((l) => ({ value: String(l.minutes), label: l.label }))}
        onChange={setMinutes}
      />
      <Checkbox label="zsh with Oh My Zsh and the kns theme" checked={zsh} onChange={(e) => setZsh(e.target.checked)} />
      <Checkbox label="Common tools (curl, dig, ping, nc, tcpdump, nmap, jq, psql, mysql, redis-cli …)" checked={tools} onChange={(e) => setTools(e.target.checked)} />
      <Field label="Node (empty: any)" value={node} onChange={(e) => setNode(e.target.value)} error={nd && !validNodeName(nd) ? "not a node name" : undefined} />
      <div className="t-ui-multi debug-lines" dir="ltr">
        {img !== "" && validImage(img) && (
          <div>
            pulls <span className="t-mono selectable">{fullImage(img)}</span>
            {floatingTag(img) ? " (floating tag: pin a version)" : ""}
          </div>
        )}
        <div>
          Creates pod <span className="t-mono">kns-toolbox-xxxxx</span> in <span className="t-mono">{ns || "?"}</span>: no service account token, no labels a
          Service selects, runs as the image&apos;s user, deleted after {hours} h at the latest.
        </div>
        {(zsh || tools) && (
          <div>
            On its first start it installs {zsh && tools ? "zsh and the tools" : zsh ? "zsh" : "the tools"} with the image&apos;s package manager
            {zsh ? " and clones Oh My Zsh with the autosuggestions and syntax-highlighting plugins from GitHub" : ""}: that needs root and internet
            access from the pod, and takes a minute. Without them the shell is bash or sh.
          </div>
        )}
        <div>Delete it from Activity → Debug pods.</div>
      </div>
    </Dialog>
  );
}
