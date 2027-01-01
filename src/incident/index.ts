import { useMemo } from "react";
import { backend, flash, focusedPane, openView, paneContext, registerActions, registerOverlay, registerView, showOverlay, toasts, type ActionContext } from "../foundation";
import { registerActivityGroup } from "../sidepanels/groups";
import { registerToolStatus } from "../hub/catalog";
import type { ObjectRef, PaneId } from "../types";
import { TRAP_KINDS } from "../diag/traps-model";
import { add, errorText, forget, update, useItems } from "./store";
import { capture, selection, targets } from "./capture";

export interface Arm { refs: readonly ObjectRef[]; context: string; input: string }
interface Controller { save(): void; move(delta: number): void; play(): void; focus(): void }
export const controls = new Map<PaneId, Controller>();
const ctl = () => controls.get(focusedPane() ?? "");
const selected = () => targets(focusedPane() ?? "");
const show = (id?: string, ctx?: ActionContext) => {
  openView({ kind: "incident", id }, { newPane: ctx?.newPane });
};

export async function importFile(ctx?: ActionContext) {
  try {
    const data = await backend.incidentOpen();
    if (data) show(add(data.title, data.context, "Imported", data), ctx);
  } catch (e) { toasts.error(errorText(e)); }
}

function snapshot(ctx: ActionContext) {
  if (ctx.args.length && ctx.args.join(" ") !== "workspace") return flash("Use :incident, :incident workspace or :incident open", "warn");
  try {
    const scope = selection(ctx.args[0] === "workspace");
    if (!scope) return show(undefined, ctx);
    const id = add(scope.refs[0]?.name ?? "Workspace", scope.context, "Collecting evidence");
    show(id, ctx);
    void capture(scope).then((data) => update(id, { data, status: "Captured", title: data.title }),
      (e) => update(id, { status: "Failed", error: errorText(e) }));
  } catch (e) { toasts.error(errorText(e)); }
}

export function register() {
  registerActions({
    "res.breakpoint": {
      enabled: () => {
        const refs = selected();
        return !!refs.length && refs.length <= 8 && refs.every((r) => r.namespace && TRAP_KINDS.has(r.gvr.resource)) || "Select 1–8 pods, workloads or Services";
      },
      run: (ctx) => showOverlay("incident.arm", { refs: selected(), context: paneContext(), input: ctx.args.join(" ") } satisfies Arm),
    },
    "res.incident": snapshot,
    "incident.list": (ctx) => show(undefined, ctx),
    "incident.open": (ctx) => importFile(ctx),
    "incident.save": () => ctl()?.save(),
    "incident.previous": () => ctl()?.move(-1),
    "incident.next": () => ctl()?.move(1),
    "incident.play": () => ctl()?.play(),
    "incident.focus": () => ctl()?.focus(),
  });
  registerOverlay<Arm>("incident.arm", () => import("./BreakpointDialog"));
  registerView({
    kinds: ["incident"], component: () => import("./IncidentView"),
    crumbs: () => [{ label: "incidents" }], toolbar: () => ["incident.open", "incident.save", "|", "hub.help"],
  });
  registerToolStatus("breakpoint", () => {
    const count = useItems().filter((i) => i.stop).length;
    return count ? { text: `${count} live`, state: "active" } : null;
  });
  registerActivityGroup({
    id: "breakpoints", label: "Log breakpoints", order: 46,
    useRows: () => {
      const items = useItems();
      return useMemo(() => ({ rows: items.filter((i) => i.stop).map((i) => ({
        section: "breakpoints", key: "breakpoint:" + i.id, label: i.title, since: i.since, detail: i.status + " · " + i.context,
        activate: () => show(i.id), stop: () => forget(i.id),
      })) }), [items]);
    },
  });
}
