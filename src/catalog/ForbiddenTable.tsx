import { usePaneContext, usePaneView, resourceFor } from "../foundation";
import type { PaneId } from "../types";
import { ActionButton, ActionHint, EmptyState } from "../ui";
import { useKnownNamespaces } from "./namespaces";

interface Props {
  pane: PaneId;
  resource: string;
  compact: boolean;
  message?: string;
}

/** Don't promise that a namespace from history is still accessible. The picker also accepts
 * a typed name, which is essential when both discovery and the user's history are empty. */
export function ForbiddenTable({ pane, resource, compact, message }: Props) {
  const context = usePaneContext(pane);
  const view = usePaneView(pane);
  const known = useKnownNamespaces(context);
  if (view?.kind !== "table" || !resourceFor(view.gvr, context)?.namespaced) {
    return <EmptyState compact={compact} title="Forbidden">{message || `No access to ${resource} in ${context}.`}</EmptyState>;
  }
  const where = view.namespace === "*" ? "across all namespaces" : `in ${view.namespace}`;
  const alternatives = known.shown.filter((n) => n.name !== view.namespace && n.name !== "all").slice(0, 3);
  return (
    <EmptyState
      compact={compact}
      title="Limited access"
      actions={alternatives.length > 0 && alternatives.map(({ name }) => (
        <ActionButton key={name} action="namespace.pick" pane={pane} args={[name]} label={name} icon={null} />
      ))}
    >
      {compact ? "Forbidden. " : `Cannot list ${resource} ${where}. `}
      <ActionHint action="namespace.pick" pane={pane} label="Choose or type a namespace" />
    </EmptyState>
  );
}
