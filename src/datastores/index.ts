// Feature: data stores (`:datastores`, docs/tools.md#datastores). Every SQL database and
// OpenSearch / Elasticsearch cluster the apps of a namespace (or of the context) use, in one list,
// with who uses each and where their credentials come from. The view loads lazily; the actions are eager.
import { registerView } from "../foundation";
import "./actions";

export function register(): void {
  registerView({
    kinds: ["datastores"],
    component: () => import("./DataStoresView"),
    crumbs: (v) => [{ label: v.namespace ?? "all namespaces" }, { label: "data stores" }],
    toolbar: () => [
      "filter.open",
      { action: "datastores.allNamespaces", icon: "wide" },
      "|",
      { action: "nav.open", icon: "open" },
      { action: "datastores.copy", icon: "copy" },
      { action: "view.refresh", icon: "refresh" },
      "|",
      "hub.help",
    ],
  });
}
