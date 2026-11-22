// Feature: agents (docs/plan-features.md §3 H1, §5). Owner H1 (agents view, `:mcp`, the connect
// wizard, the Agents activity group, the UI-state publisher, the MCP status hook); H2 adds
// proposals, `show_in_kns` and the bottom-row `agent` item.
import { useMemo } from "react";
import { openView, registerOverlay, registerView } from "../foundation";
import { registerToolStatus } from "../hub/catalog";
import { registerActivityGroup, type GroupRows } from "../sidepanels/groups";
import type { PanelRow } from "../sidepanels/model";
import { CONNECT_OVERLAY, POLICY_OVERLAY, PORT_OVERLAY, REVOKE_OVERLAY, setServer } from "./actions";
import { statusLine } from "./model";
import { startUiStatePublisher } from "./publish";
import { startAgentsStore, useAgentActivity, useMcpStatus } from "./store";

const NO_ROWS: GroupRows = { rows: [] };

/** The Agents activity group (order 90): the running server and each client's last call. */
function useAgentRows(): GroupRows {
  const status = useMcpStatus();
  const activity = useAgentActivity();
  return useMemo(() => {
    if (!status || (!status.on && !status.error)) return NO_ROWS;
    const open = () => openView({ kind: "agents" });
    const rows: PanelRow[] = [
      {
        key: "agents:server",
        section: "agents",
        label: "MCP server",
        detail: status.error ?? undefined,
        trailing: status.on ? `127.0.0.1:${status.port}` : "off",
        glyph: status.error ? "error" : "ok",
        activate: open,
        stop: status.on ? () => setServer(false) : undefined,
      },
    ];
    for (const c of status.clients) {
      const last = activity.get(c.name);
      if (!c.connected && !last) continue;
      rows.push({
        key: `agents:client:${c.name}`,
        section: "agents",
        label: c.name,
        detail: last ? `${last.tool}${last.ok ? "" : " · refused"}` : `${c.calls} calls`,
        since: last?.at ?? (c.lastUsedAt ? Date.parse(c.lastUsedAt) : undefined),
        glyph: last && !last.ok ? "warn" : "ok",
        activate: open,
      });
    }
    return { rows };
  }, [status, activity]);
}

export function register(): void {
  registerView({
    kinds: ["agents"],
    component: () => import("./AgentsView"),
    toolbar: () => ["agents.connect", "agents.revoke", "agents.stopServer", "|", "filter.open", "hub.help"],
  });
  registerOverlay(CONNECT_OVERLAY, () => import("./ConnectDialog"));
  registerOverlay(REVOKE_OVERLAY, () => import("./RevokeDialog"));
  registerOverlay(POLICY_OVERLAY, () => import("./PolicyDialog"));
  registerOverlay(PORT_OVERLAY, () => import("./PortDialog"));
  registerActivityGroup({ id: "agents", label: "Agents", order: 90, useRows: useAgentRows });
  registerToolStatus("mcp", () => statusLine(useMcpStatus()));
  startAgentsStore();
  startUiStatePublisher();
}
