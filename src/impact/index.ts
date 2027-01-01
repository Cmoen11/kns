// Two read-only checks in one pane. The descriptors contain names and a pointer to an open
// review only. A draft and any facts collected from the cluster stay out of workspace files.
import {
  flash, focusedPane, getSelection, openView, paneNamespace, paneView, registerActions, registerView,
  registerViewActions, type ActionContext, type ViewOf,
} from "../foundation";
import type { ObjectRef, PaneId } from "../types";
import { prodEnv } from "../catalog/deploys-model";
import { getCatalog } from "../catalog/store";
import { ctl } from "../views/tools/controllers";
import { parseScenario } from "./scenario";

const refreshers = new Map<PaneId, () => void>();
export function onRefresh(pane: PaneId, refresh: () => void): () => void {
  refreshers.set(pane, refresh);
  return () => { if (refreshers.get(pane) === refresh) refreshers.delete(pane); };
}

function selected(): ObjectRef | undefined {
  const pane = focusedPane();
  if (!pane) return;
  const v = paneView(pane);
  if (v?.kind === "table") return getSelection(pane).focused ?? undefined;
  if (v?.kind === "doc" || v?.kind === "impact") return v.ref;
  if (v?.kind === "containers") return v.pod;
}

function whatIf(ctx: ActionContext): void {
  const ref = selected();
  const v = paneView();
  if (!ref) return flash("Select an object to preview a change", "warn");
  if (v?.kind === "doc" && v.mode === "edit") return flash("Open Review first to preview your YAML changes", "warn");
  const draftPane = v?.kind === "doc" && v.mode === "review" ? focusedPane() ?? undefined : v?.kind === "impact" ? v.draftPane : undefined;
  const scenario = parseScenario(ref, ctx.args, !!draftPane);
  if (typeof scenario === "string") return flash(scenario, "warn");
  openView({ kind: "impact", mode: "whatif", ref, namespace: ref.namespace, ...scenario, draftPane }, {
    newPane: draftPane ? ctx.newPane ?? "right" : ctx.newPane, follow: false,
  });
}

function promote(ctx: ActionContext): void {
  const v = paneView();
  const ref = selected();
  const deploys = v?.kind === "deploys" ? v : undefined;
  const cursor = deploys ? ctl()?.current()?.key.split("/") : undefined;
  const [arg, requestedSource, target] = ctx.args;
  const environment = !arg ? cursor?.[1] : undefined;
  const source = requestedSource ?? (environment && !prodEnv(getCatalog(), [environment]) ? environment : undefined);
  if (ctx.args.length > 3 || (arg && !/^(?:[a-z0-9.-]+\/)?[a-z0-9.-]+$/.test(arg))) {
    return flash("Use :promote [namespace/app] [source] [target]", "warn");
  }
  const [ns, app] = arg?.includes("/") ? arg.split("/") : [undefined, arg];
  const namespace = ns ?? deploys?.namespace ?? ref?.namespace ?? paneNamespace() ?? undefined;
  const deployment = !arg && ref?.gvr.group === "apps" && ref.gvr.resource === "deployments" ? ref : undefined;
  const view: ViewOf<"impact"> = {
    kind: "impact", mode: "promote", namespace: namespace === "*" ? undefined : namespace,
    app: app ?? cursor?.[0] ?? deployment?.name, ref: deployment, source, target,
    system: ns ? undefined : deploys?.system,
  };
  openView(view, { newPane: ctx.newPane });
}

export function register(): void {
  registerView({
    kinds: ["impact"],
    component: () => import("./ImpactView"),
    crumbs: (v) => [
      ...(v.namespace ? [{ label: v.namespace }] : []),
      ...(v.ref || v.app ? [{ label: v.ref?.name ?? v.app! }] : []),
      { label: v.mode === "whatif" ? "what if" : "promotion check" },
    ],
    toolbar: () => ["filter.open", { action: "view.refresh", icon: "refresh" }, "|", "hub.help"],
  });
  registerActions({
    "res.whatif": { enabled: () => !!selected() || "select an object", run: whatIf },
    "res.promote": promote,
  });
  registerViewActions(["impact"], {
    "nav.down": () => ctl()?.move(1),
    "nav.up": () => ctl()?.move(-1),
    "nav.top": () => ctl()?.top(),
    "nav.bottom": () => ctl()?.bottom(),
    "nav.pageDown": () => ctl()?.page(1),
    "nav.pageUp": () => ctl()?.page(-1),
    "nav.open": {
      // Enter belongs to the native form while editing the replica count.
      when: (ctx) => ctx.source !== "key" || typeof document === "undefined" || !document.activeElement?.closest(".impact-options"),
      enabled: () => !!ctl()?.current()?.open || "no further details",
      run: (ctx) => ctl()?.current()?.open?.(ctx.newPane),
    },
    "view.refresh": () => refreshers.get(focusedPane() ?? "")?.(),
    "filter.open": () => ctl()?.filterOpen(),
    "filter.apply": { when: () => !!ctl()?.isFiltering(), run: () => ctl()?.filterApply() },
    "filter.cancel": { when: () => !!ctl()?.isFiltering(), run: () => ctl()?.filterCancel() },
    "filter.clear": { when: () => !!ctl()?.hasFilter() && !ctl()?.isFiltering(), run: () => ctl()?.filterClear() },
  });
}
