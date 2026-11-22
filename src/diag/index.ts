// Feature: diagnosis (docs/plan-features.md §3 C1–C3). Owner: C1 (why, crash card), C2 (timeline,
// journal, traps, sparklines), C3 (relations, reach). Actions are eager and small (./actions,
// ./c2-actions); views and dialogs load lazily. relations/reach stay placeholders until C3.
import { useMemo } from "react";
import { backend, currentContext, defaultCrumbs, openView, registerOverlay, registerView, toast, toasts, type Crumb } from "../foundation";
import { setToolBuilt, registerToolStatus } from "../hub/catalog";
import { clusterStore } from "../store/cluster";
import { registerActivityGroup } from "../sidepanels/groups";
import type { PanelRow } from "../sidepanels/model";
import { cleanUntrusted } from "../ui/untrusted";
import { registerTextSource } from "../views/text";
import type { ItemRow } from "../views/tools/list-model";
import { registerHomeSection } from "../views/tools/home-sections";
import "./actions";
import { TRAP_OVERLAY, type TrapDialogProps } from "./c2-actions";
import { errorText, initC2, refreshJournal, refreshTraps, useC2 } from "./c2-store";
import { configureSpark } from "./spark";
import { sinceLabel } from "./timeline-model";
import { bytesLabel, journalStatusText, trapDetail, trapStatusText, trapTargetLabel } from "./traps-model";


const placeholder = () => import("../views/Placeholder");

const openBundle = (id: string, title: string, newPane: "right" | "down" | null = null) =>
  openView({ kind: "text", title: `bundle · ${title}`, source: { by: "bundle", id } }, { newPane });

function useTrapRows(): PanelRow[] {
  const traps = useC2((s) => s.traps);
  return useMemo(
    () =>
      traps.map((t): PanelRow => {
        const last = t.fired[t.fired.length - 1];
        const label = cleanUntrusted(trapTargetLabel(t));
        return {
          key: `trap:${t.id}`,
          section: "traps",
          label,
          detail: trapDetail(t),
          glyph: last ? "warn" : "progress",
          since: last ? Date.parse(last.at) : Date.parse(t.armedAt),
          activate: () => (last ? openBundle(last.bundleId, label) : openView({ kind: "traps" })),
          stop: () =>
            backend.trapDisarm(t.id).then(
              () => void refreshTraps(),
              (e: unknown) => toasts.error(`Disarm: ${errorText(e)}`),
            ),
        };
      }),
    [traps],
  );
}

function useJournalRows(): PanelRow[] {
  const journal = useC2((s) => s.journal);
  return useMemo(
    () =>
      journal
        .filter((j) => j.on)
        .map((j): PanelRow => ({
          key: `journal:${j.context}`,
          section: "journal",
          label: `journal · ${cleanUntrusted(j.context)}`,
          detail: `${j.rows} Warning event${j.rows === 1 ? "" : "s"} · ${bytesLabel(j.bytes)} · kept 7 days`,
          glyph: "ok",
          stay: true,
          stop: () =>
            backend.journalSet(j.context, false).then(
              () => {
                toast({ kind: "ok", text: `Event journal off for ${cleanUntrusted(j.context)} (recorded rows stay)` });
                void refreshJournal();
              },
              (e: unknown) => toasts.error(`Journal: ${errorText(e)}`),
            ),
        })),
    [journal],
  );
}

function useTrapHomeRows(): readonly ItemRow[] {
  const traps = useC2((s) => s.traps);
  return useMemo(
    () =>
      traps.map((t): ItemRow => {
        const last = t.fired[t.fired.length - 1];
        const label = cleanUntrusted(trapTargetLabel(t));
        return {
          type: "item",
          key: t.id,
          cells: [label, trapDetail(t)],
          glyph: last ? "warn" : undefined,
          value: last ? "bundle" : "armed",
          open: (newPane) => (last ? openBundle(last.bundleId, label, newPane) : openView({ kind: "traps" }, { newPane })),
        };
      }),
    [traps],
  );
}

export function register(): void {
  registerView({
    kinds: ["why"],
    component: () => import("./WhyView"),
    crumbs: (v): Crumb[] => [
      ...defaultCrumbs({ kind: "doc", ref: v.ref, format: "describe", mode: "view", managedFields: false, wrap: false }).slice(0, -1),
      { label: "why" },
    ],
    toolbar: () => ["view.refresh", "why.copy", "pane.followToggle", "|", "hub.help"],
  });
  registerView({
    kinds: ["timeline"],
    component: () => import("./TimelineView"),
    crumbs: (v): Crumb[] => [
      ...defaultCrumbs({ kind: "doc", ref: v.ref, format: "describe", mode: "view", managedFields: false, wrap: false }).slice(0, -1),
      { label: `timeline · ${sinceLabel(v.sinceMinutes)}` },
    ],
    toolbar: () => ["view.refresh", "res.logs", "|", "hub.help"],
  });
  registerView({
    kinds: ["traps"],
    component: () => import("./TrapsView"),
    crumbs: () => [{ label: "traps" }],
    toolbar: () => ["view.refresh", "trap.disarm", "|", "hub.help"],
  });
  registerView({ kinds: ["relations"], component: placeholder });
  registerView({ kinds: ["reach"], component: placeholder });
  registerOverlay<TrapDialogProps>(TRAP_OVERLAY, () => import("./TrapDialog"));

  // incident bundles as `text` views (§2.8): markdown written and redacted by Rust
  registerTextSource("bundle", async (src) => {
    const body = await backend.bundleGet(src.id);
    const title = /^# (.*)$/m.exec(body)?.[1] ?? `bundle ${src.id}`;
    return { title, sections: [{ id: "bundle", title: "", body, format: "markdown" }] };
  });

  registerActivityGroup({ id: "traps", label: "Traps", order: 45, useRows: () => ({ rows: useTrapRows() }) });
  registerActivityGroup({ id: "journal", label: "Journal", order: 95, useRows: () => ({ rows: useJournalRows() }) });
  registerHomeSection({ id: "traps", label: "Traps", order: 30, useRows: useTrapHomeRows });

  registerToolStatus("trap", () => {
    const text = trapStatusText(useC2((s) => s.traps));
    return text ? { text, state: "active" } : null;
  });
  registerToolStatus("journal", () => {
    const text = journalStatusText(useC2((s) => s.journal));
    return text ? { text, state: "ok" } : { text: "off", state: "off" };
  });

  setToolBuilt("crash");
  setToolBuilt("sparklines");
  configureSpark((context) => backend.podMetricsHistory(context), currentContext);
  initC2((fn) => {
    let last: string | null = null;
    clusterStore.subscribe((s) => {
      const ctx = s.status === "connected" ? s.context : null;
      if (ctx !== last) {
        last = ctx;
        if (ctx) fn(ctx);
      }
    });
  });
}
