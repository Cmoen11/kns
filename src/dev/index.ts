// Dev sets, env view, dev from workload (docs/plan-features.md §3 B-dev). Owner: B-dev (wave 1), B2 (wave 2).
// Registers the env and devsets views, the picker and the dialogs, the bottom-row `dev` item, the
// Home "Dev sets" section and the Tools-hub status. Views and dialogs are lazy chunks.
import { createElement, useMemo } from "react";
import { engine, openView, registerOverlay, registerShellItem, registerView } from "../foundation";
import { registerToolStatus } from "../hub/catalog";
import type { DevSet, Forward } from "../ipc/types";
import { actionTip, keepFocus } from "../ui";
import { useForwards } from "../views/shell/forwards";
import type { ItemRow } from "../views/tools/list-model";
import { registerHomeSection } from "../views/tools/home-sections";
import "./actions";
import { OVERLAY, startSet } from "./flows";
import { approved, originText, statusText } from "./model";
import { initDevSets, useDevSets, useRunningSetIds } from "./store";

/** Name of the running set(s) for the bottom row and the hub; a stable string. */
function useStatus(): string | null {
  const sets = useDevSets((s) => s.sets);
  const running = useRunningSetIds();
  const forwards = useForwards((s) => s.list);
  return useMemo(() => statusText(sets, running, forwards as Forward[]), [sets, running, forwards]);
}

/** Bottom row: `dev collectors-dev`, a click opens the picker. Nothing while no set is up. */
function DevIndicator() {
  const text = useStatus();
  if (!text) return null;
  return createElement(
    "button",
    {
      type: "button",
      className: "pf-indicator t-ui",
      tabIndex: -1,
      ...actionTip("dev.picker", "Dev sets"),
      "aria-label": `Dev sets: ${text}`,
      onMouseDown: keepFocus,
      onClick: () => engine.run("dev.picker", { source: "pointer" }),
    },
    `dev ${text.replace(/ · .*$/, "").replace(/ up$/, "")}`,
  );
}

function setRow(s: DevSet, running: readonly string[]): ItemRow {
  const up = running.includes(s.id);
  return {
    type: "item",
    key: s.id,
    cells: [s.name, `${s.context} · ${s.forwards.length} forward${s.forwards.length === 1 ? "" : "s"} · ${originText(s)}`],
    value: up ? "up" : approved(s) ? "" : "review",
    glyph: up ? "ok" : approved(s) ? undefined : "warn",
    open: (newPane) => (newPane || up ? openView({ kind: "devsets", selected: s.id }, { newPane }) : void startSet(s)),
  };
}

function useHomeRows(): readonly ItemRow[] {
  const sets = useDevSets((s) => s.sets);
  const running = useRunningSetIds();
  return useMemo(() => sets.map((s) => setRow(s, running)), [sets, running]);
}

export function register(): void {
  registerView({
    kinds: ["env"],
    component: () => import("./EnvView"),
    crumbs: (v) => [
      ...(v.ref.namespace ? [{ label: v.ref.namespace }] : []),
      { label: `${v.ref.gvr.resource}/${v.ref.name}` },
      { label: v.container ? `env · ${v.container}` : "env" },
    ],
  });
  registerView({ kinds: ["devsets"], component: () => import("./DevSetsView"), crumbs: () => [{ label: "dev sets" }] });
  registerOverlay(OVERLAY.picker, () => import("./DevPicker"));
  registerOverlay(OVERLAY.approve, () => import("./ApproveSetDialog"));
  registerOverlay(OVERLAY.export, () => import("./ExportDialog"));
  registerOverlay(OVERLAY.save, () => import("./SaveSetDialog"));
  registerShellItem({ id: "dev", area: "status", order: 12, component: DevIndicator });
  registerHomeSection({ id: "devsets", label: "Dev sets", order: 20, useRows: useHomeRows });
  registerToolStatus("devsets", () => {
    const text = useStatus();
    const count = useDevSets((s) => s.sets.length);
    if (text) return { text, state: "active" };
    return count > 0 ? { text: `${count} saved`, state: "off" } : null;
  });
  initDevSets();
}
