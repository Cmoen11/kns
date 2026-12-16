// Feature F actions (docs/plan-features.md §2.7): `pod.debug` (B, :debug [copy]), `debug.toolbox`
// (:toolbox [image]), `snippet.run`
// (:x), `res.kubectl` (:kubectl), `pod.mirrord` (:mirrord). Small and eager; dialogs are lazy.
// `:` commands skip the scope check, so every handler checks for a pod itself.
import { access } from "../actions/ops/access";
import { focusedContext, focusedPane, getSettings, paneNamespace, registerActions } from "../foundation";
import { selectionTarget } from "../views/shell/open";
import { copyKubectl, copyMirrord, debugFlow, podPermitted, podTarget, snippetFlow, toolboxFlow } from "./flows";

const isCopy = (args: readonly string[] | undefined): boolean => args?.[0] === "copy";

registerActions({
  "pod.debug": {
    enabled: (ctx) => (isCopy(ctx.args) ? podPermitted("create") : podPermitted("patch", "ephemeralcontainers")),
    run: (ctx) => debugFlow(isCopy(ctx.args), ctx.newPane, getSettings().debugImages),
  },
  "snippet.run": {
    // save / rm need no pod; running one does (a workload row resolves to one of its pods)
    enabled: (ctx) => {
      const w = ctx.args?.[0];
      if (w === "save" || w === "rm") return true;
      if (podTarget()) return podPermitted("create", "exec");
      return selectionTarget(focusedPane()) ? true : "select a pod first";
    },
    run: (ctx) => snippetFlow(ctx.args ?? [], ctx.newPane),
  },
  "debug.toolbox": {
    // advisory, for the namespace the dialog starts in; the server still decides
    enabled: () => {
      const context = focusedContext();
      if (!context) return "connect to a context first";
      const ns = paneNamespace();
      const namespace = ns && ns !== "*" ? ns : "default";
      return access.check({ context, verb: "create", group: "", version: "v1", resource: "pods", namespace }) === false
        ? `forbidden: cannot create pods in ${namespace}`
        : true;
    },
    run: (ctx) => toolboxFlow(ctx.args ?? [], ctx.newPane),
  },
  "res.kubectl": { run: () => copyKubectl() },
  "pod.mirrord": {
    enabled: () => (podTarget() ? true : "select a pod first"),
    run: (ctx) => copyMirrord(ctx.args ?? []),
  },
});
