// The lazy queue registers one controller per pane. Dispatch only to the focused view.
import { focusedContext, openInContext, registerActions, registerViewActions } from "../foundation";
import { faultController as ctl, openFaults } from "./faults";
import { getHealth } from "./health";

registerActions({
  "health.faults": {
    enabled: (ctx) => ctx.source === "pointer" && ctx.args[2]
      ? ctx.args[2] === getHealth().snapshot?.context || "health context changed"
      : !!focusedContext() || "no active context",
    run: (ctx) => {
      const namespace = ctx.args[0] ?? "*";
      if (ctx.source === "pointer" && ctx.args[2]) {
        const level = ctx.args[1];
        openFaults(namespace, ctx.newPane, ctx.args[2], level === "error" || level === "warn" ? level : "all");
      } else {
        // :faults [namespace] works independently of the optional titlebar subscription.
        openInContext({ kind: "faults", namespace, level: "all" }, focusedContext(), { newPane: ctx.newPane, follow: false });
      }
    },
  },
});

const selected = () => ctl()?.canPreview ?? "loading";
registerViewActions(["faults"], {
  "nav.down": () => ctl()?.move(1),
  "nav.up": () => ctl()?.move(-1),
  "nav.top": () => ctl()?.move(-Infinity),
  "nav.bottom": () => ctl()?.move(Infinity),
  "nav.pageUp": () => ctl()?.move(-10),
  "nav.pageDown": () => ctl()?.move(10),
  "nav.open": { enabled: () => ctl()?.canOpen ?? "loading", run: (ctx) => ctl()?.open(ctx.newPane) },
  "view.refresh": () => ctl()?.refresh(),
  "filter.open": () => ctl()?.filter("open"),
  "filter.apply": () => ctl()?.filter("apply"),
  "filter.cancel": () => ctl()?.filter("cancel"),
  "filter.clearText": () => ctl()?.filter("clearText"),
  "filter.clear": { when: () => !!ctl()?.canClear, run: () => ctl()?.filter("clear") },
  "faults.why": { enabled: selected, run: () => ctl()?.preview("why") },
  "faults.logs": { enabled: selected, run: () => ctl()?.preview("logs") },
  "faults.previous": { enabled: selected, run: () => ctl()?.preview("previous") },
  "faults.timeline": { enabled: selected, run: () => ctl()?.preview("timeline") },
  "faults.inspect": () => ctl()?.inspect(),
  "faults.group": () => ctl()?.group(),
  "faults.expand": { enabled: (ctx) => !!ctx.args[0] || ctl()?.canExpand || "select a group", run: (ctx) => ctl()?.expand(ctx.args[0]) },
  "faults.level": (ctx) => ctl()?.level(ctx.args[0]),
  "faults.kind": (ctx) => ctl()?.kind(ctx.args[0]),
  "faults.snapshot": { enabled: () => ctl()?.canCapture || "waiting for live data from every kind", run: () => ctl()?.capture() },
  "faults.changes": { enabled: () => ctl()?.hasBaseline || "capture a baseline first", run: () => ctl()?.changes() },
});
