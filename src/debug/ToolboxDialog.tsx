// The toolbox dialog (`:toolbox [image]`): namespace, distro image (presets and recent ones,
// editable), lifetime, zsh + Oh My Zsh and the common tools (on by default), Claude Code with its
// mode, the pod's cluster access, an optional node. Enter creates the pod.
import { useState } from "react";
import type { OverlayProps } from "../foundation";
import { Checkbox, Dialog, Facts, Field, RadioGroup } from "../ui";
import type { ToolboxDialogProps } from "./flows";
import type { ClaudeMode, ToolboxAccess } from "../ipc/types";
import {
  CLAUDE_MODES, claudeModeAllowed, floatingTag, fullImage, TOOLBOX_ACCESS, TOOLBOX_LIFETIMES, validImage, validNamespace, validNodeName,
} from "./model";

export default function ToolboxDialog({ props, close }: OverlayProps<ToolboxDialogProps>) {
  const [namespace, setNamespace] = useState(props.namespace);
  const [image, setImage] = useState(props.image ?? props.images[0] ?? "");
  const [minutes, setMinutes] = useState(String(TOOLBOX_LIFETIMES[0].minutes));
  const [zsh, setZsh] = useState(true);
  const [tools, setTools] = useState(true);
  const [node, setNode] = useState("");
  const [claude, setClaude] = useState(false);
  const [claudeMode, setClaudeMode] = useState<ClaudeMode>("default");
  const [useKey, setUseKey] = useState(props.hasApiKey);
  const [access, setAccess] = useState<ToolboxAccess>("none");
  const accessOptions = TOOLBOX_ACCESS.filter((a) => a.protectedOk || !props.protected);
  const modeOptions = CLAUDE_MODES.filter((m) => claudeModeAllowed(m.value, access));
  const mode = claudeModeAllowed(claudeMode, access) ? claudeMode : "default";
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
      onConfirm={() => !problem && done({ namespace: ns, image: img, minutes: Number(minutes), zsh, tools, claude, claudeMode: mode, apiKey: claude && props.hasApiKey && useKey, access, node: nd || undefined })}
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
      <RadioGroup legend="Cluster access from the pod" name="toolbox-access" value={access} options={accessOptions} onChange={setAccess} />
      <Checkbox label="Claude Code (CLAUDE.md tells it what it may reach)" checked={claude} onChange={(e) => setClaude(e.target.checked)} />
      {claude && <RadioGroup legend="Claude Code mode" name="toolbox-claude-mode" value={mode} options={modeOptions} onChange={setClaudeMode} />}
      {claude &&
        (props.hasApiKey ? (
          <Checkbox label="Sign in with your API key (Settings → Toolbox)" checked={useKey} onChange={(e) => setUseKey(e.target.checked)} />
        ) : (
          <div className="t-ui-multi debug-lines">No API key in Settings → Toolbox: log in inside the pod, or store a key there first.</div>
        ))}
      <Field label="Node (empty: any)" value={node} onChange={(e) => setNode(e.target.value)} error={nd && !validNodeName(nd) ? "not a node name" : undefined} />
      <div className="t-ui-multi debug-lines" dir="ltr">
        {img !== "" && validImage(img) && (
          <div>
            pulls <span className="t-mono selectable">{fullImage(img)}</span>
            {floatingTag(img) ? " (floating tag: pin a version)" : ""}
          </div>
        )}
        <div>
          Creates pod <span className="t-mono">kns-toolbox-xxxxx</span> in <span className="t-mono">{ns || "?"}</span>: {access === "none" ? "no service account token" : "its own service account"}, no labels a
          Service selects, runs as the image&apos;s user, deleted after {hours} h at the latest.
        </div>
        {(zsh || tools) && (
          <div>
            On its first start it installs {zsh && tools ? "zsh and the tools" : zsh ? "zsh" : "the tools"} with the image&apos;s package manager
            {zsh ? " and clones Oh My Zsh with the autosuggestions and syntax-highlighting plugins from GitHub" : ""}: that needs root and internet
            access from the pod, and takes a minute. Without them the shell is bash or sh.
          </div>
        )}
        {access !== "none" && (
          <div>
            Creates ServiceAccount <span className="t-mono">kns-toolbox-xxxxx</span> bound to{" "}
            {access === "readCluster" ? (
              <>the built-in <span className="t-mono">view</span> ClusterRole in every namespace (a ClusterRoleBinding kns deletes with the pod)</>
            ) : access === "writeNamespace" ? (
              <>
                <span className="t-mono">view</span> plus a Role that writes pods, Services, ConfigMaps, PVCs, workloads, Jobs, Ingresses, NetworkPolicies, HPAs and PDBs in{" "}
                <span className="t-mono">{ns || "?"}</span>. No Secrets, but a pod it creates can mount one
              </>
            ) : (
              <>the built-in <span className="t-mono">view</span> ClusterRole in <span className="t-mono">{ns || "?"}</span></>
            )}
            , and installs kubectl. Your own access must cover it: the API server refuses to grant more than you have.
          </div>
        )}
        {claude && (
          <div>
            Claude Code is installed with the native installer.{" "}
            {props.hasApiKey && useKey ? (
              <>
                It signs in with your API key, which kns puts in Secret <span className="t-mono">kns-toolbox-xxxxx-anthropic</span> in{" "}
                <span className="t-mono">{ns || "?"}</span> (deleted with the pod; readable there by anyone who can read Secrets or exec into pods).
              </>
            ) : (
              <>
                Run <span className="t-mono">claude</span> in the shell and log in with the link it shows (nothing from this machine goes into the pod).
              </>
            )} <span className="t-mono">~/.claude/CLAUDE.md</span> describes the pod, its access, the sandbox and the installed commands. Its sandbox (bubblewrap, when the cluster allows it) covers
            everything but the cluster tools (kubectl, curl, dig, nc, psql, redis-cli …), which run outside it without a prompt; kubectl changes always ask.
            {mode === "bypassPermissions" ? " No permission prompts: it runs commands without asking, limited by the cluster access above." : ""}
          </div>
        )}
        <div>Delete it from Activity → Debug pods.</div>
      </div>
    </Dialog>
  );
}
