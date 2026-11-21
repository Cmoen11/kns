// Titlebar (docs/ux.md §2.4): 32px, a drag region except for its controls. Window controls stay
// native: on macOS the traffic lights overlay the left 78px; on Windows the OS caption is used.
import { useSyncExternalStore } from "react";
import { registry, type ActionId } from "../actions";
import { isTauri } from "../ipc";
import { engine, platform } from "../keys";
import { useCluster } from "../store/cluster";
import { useWorkspace } from "../store/layout";
import { useSettings } from "../store/settings";
import { viewOf } from "../store/workspace";
import { Glyph, Keys } from "../ui";
import { useShell } from "./slots";

/** True once a feature registered a handler for the action (principle 12: no dead controls). */
export function useBuilt(id: ActionId): boolean {
  return useSyncExternalStore(registry.subscribe, () => registry.get(id)?.built ?? false);
}

/** A titlebar control that runs an action; plain text until that action is built. */
function Trigger({ action, className, children, title }: { action: ActionId; className: string; children: React.ReactNode; title: string }) {
  const built = useBuilt(action);
  if (!built) {
    return (
      <span className={className} data-tauri-drag-region>
        {children}
      </span>
    );
  }
  return (
    <button type="button" className={className} tabIndex={-1} title={title} onClick={() => engine.run(action, { source: "pointer" })}>
      {children}
    </button>
  );
}

export function Titlebar() {
  const context = useCluster((s) => s.context);
  const info = useCluster((s) => s.info);
  const meta = useCluster((s) => s.contexts.find((c) => c.name === s.context));
  const flags = useSettings((s) => (context ? s.contexts[context] : undefined));
  const namespace = useWorkspace((ws) => {
    const v = ws ? viewOf(ws, ws.focused) : undefined;
    return v?.kind === "table" ? v.namespace : null;
  });
  const items = useShell((s) => s.items);
  const paletteBuilt = useBuilt("palette.open");
  const cluster = info?.cluster ?? meta?.cluster;
  const user = info?.user ?? meta?.user;

  return (
    <header className="titlebar" data-tauri-drag-region data-mac={platform === "mac" && isTauri ? "" : undefined} data-protected={flags?.protected ? "" : undefined}>
      <div className="titlebar-group" data-tauri-drag-region>
        {items
          .filter((i) => i.area === "titlebar-left")
          .map((i) => (
            <span key={i.id} className="titlebar-item" data-item={i.id}>
              <i.component />
            </span>
          ))}
        <Trigger action="context.pick" className="titlebar-context t-crumb" title="Switch context">
          {context ?? "no context"}
        </Trigger>
        {cluster && (
          <span className="titlebar-cluster t-ui" data-tauri-drag-region>
            {cluster} / {user}
          </span>
        )}
        {info?.serverVersion && (
          <span className="titlebar-version t-ui" data-tauri-drag-region>
            {info.serverVersion}
          </span>
        )}
        {namespace !== null && (
          <Trigger action="namespace.pick" className="titlebar-namespace t-ui" title="Switch namespace of the focused pane">
            {namespace === "*" ? "all namespaces" : namespace}
          </Trigger>
        )}
      </div>

      <div className="titlebar-centre" data-tauri-drag-region>
        {paletteBuilt && (
          <button type="button" className="titlebar-palette t-ui" tabIndex={-1} onClick={() => engine.run("palette.open", { source: "pointer" })}>
            <Keys action="palette.open" />
            <span className="titlebar-palette-text">Search or run</span>
          </button>
        )}
      </div>

      <div className="titlebar-group titlebar-right" data-tauri-drag-region>
        {flags?.readOnly && (
          <span className="titlebar-flag t-label" data-tauri-drag-region>
            READ ONLY
          </span>
        )}
        {flags?.protected && (
          <span className="titlebar-flag t-label" data-tauri-drag-region>
            <Glyph state="warn" />
            PROTECTED
          </span>
        )}
        {items
          .filter((i) => i.area === "titlebar")
          .map((i) => (
            <span key={i.id} className="titlebar-item" data-item={i.id}>
              <i.component />
            </span>
          ))}
      </div>
    </header>
  );
}
