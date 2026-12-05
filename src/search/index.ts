// Feature: the search view (`:search` / `:os`, right-click a search pod or an app → "open
// OpenSearch", docs/tools.md#opensearch). The view loads lazily; the actions are eager.
import { registerView } from "../foundation";
import "./actions";

export function register(): void {
  registerView({
    kinds: ["opensearch"],
    component: () => import("./OpenSearchView"),
    crumbs: (v) => [{ label: v.ref.namespace ?? "" }, { label: v.ref.name }, { label: "OpenSearch" }],
    toolbar: () => [{ action: "view.refresh", icon: "restart" }, { action: "os.writes", icon: "edit" }],
  });
}
