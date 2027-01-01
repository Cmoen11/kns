# Change impact and release readiness

Both commands open a read-only report. Use `j` and `k` or click to inspect a finding. Press `Enter` or double-click an actionable row to see the underlying resource, route list, commit history or context choice. Use `/` to search the findings, `Mod+R` to repeat the checks and `Esc` to go back.

A **risk** is a specific issue such as a route losing a Service backend or a required key missing in the target. **Review** flags possible effects and differences that need judgment. **Unknown** marks missing access, incomplete coverage or an unavailable check. Even a report with no risks cannot certify that a change is safe.

## What if

| Starting point | Command | Result |
|---|---|---|
| Selected resource | `:whatif` or `Mod+Shift+I` | Preview deletion and inspect ownership, related objects and affected routes. |
| Deployment, StatefulSet, ReplicaSet or ReplicationController | `:whatif scale 0` | Preview a replica count. Enter a different count and choose **Preview scale** to compare scenarios. |
| YAML Review | `:whatif` or **Impact** | Inspect the proposed edit beside its review. The draft remains in the review pane. |
| Open report | `:whatif delete` | Switch to a deletion preview. |

The route check reads Ingress, HTTPRoute and GRPCRoute rules. Removing a backend from one rule can still leave other backends in place. A controller or GitOps reconciler may recreate or revert an object. Scaling uses desired replicas and the currently visible endpoints. Quotas, scheduling, admission, future reconciliation and arbitrary controller behavior are outside the model.

For Services, kns also checks up to 40 Deployments, StatefulSets and DaemonSets in the same namespace for literal addresses in the pod template's env, command and arguments. These are possible clients. Names assembled at runtime or supplied through a Secret are outside that scan. The desktop also checks direct references to selected ConfigMaps and Secrets. The YAML preview highlights changed fields, removed Service ports, template and selector changes and removed explicit env keys. It reads the existing review's dry-run outcome. Secret edits are excluded.

The optional **Sample** row asks before running a single `cat` of the TCP and UDP socket tables in one running pod. A pod may receive traffic through several routes or directly. A socket snapshot cannot prove which Service was used. Refreshing a report never repeats that exec.

In the browser demo, open `:svc shop`, select `web`, then run `:whatif`. Select the route to see its current ready endpoints. Open `:deploy shop` and try `:whatif scale 0` on `api`.

## Promote

Run `:promote` on a Deployment or a row in `:deploys`. You can also start it from the command bar to choose an app in the current namespace.

| Command | Effect |
|---|---|
| `:promote shop/orders test prod` | Compare the shop app in two catalog environments. This works in the browser demo. |
| `:promote shop/shop-orders @default @staging` | Use specific kube contexts, including when multiple contexts represent an environment. |
| `:promote` | Use the current selection or choose a Deployment. Select a target context in the report if none is mapped. |

The candidate is the version being considered. The target is the existing destination. The version arrow shows the proposed upgrade from target to candidate. The header shows the comparison direction from candidate environment to target environment.

- A [catalog](catalog.md) adds the ops repository, app name prefix, version labels and expected Secrets. GitHub CLI access adds image tags and a comparison of the app's commits and pull requests. Commit titles mentioning migrations are prompts to inspect the change. The check does not evaluate migration code.
- Without GitHub, live checks still compare the Deployment in the same namespace across contexts. A catalog is optional when you supply the Deployment name and kube contexts.
- Rollout checks inspect observed generation and replica counts. Restart totals cover up to 12 current candidate pods across revisions. Replaced pods are outside that history.
- The check compares explicitly declared env names and examines up to 20 referenced Secret and ConfigMap objects in the target. It uses masked Secret reads and reports key names only. A missing candidate-only binding may reflect an intentional environment difference. Missing required target keys are risks. A denied read is unknown.
- Use **Reverse direction** or pick a different context to change the comparison. No Deployment, GitOps file or pull request is written.

## Command line

The same checks are available through the running kns socket on macOS. The CLI accepts exact kube context names. The source defaults to the project context in `.kns.toml`, then the current kube context. For promotion, pass the actual Deployment name, including any GitOps prefix.

```sh
kns-tui whatif shop/svc/web -c test --json
kns-tui whatif shop/deploy/web scale 0
kns-tui whatif shop/deploy/web edit web.yaml
kns-tui whatif shop/svc/web --sample
kns-tui promote shop/shop-orders -c test --to prod --json
```

A CLI edit compares one local YAML manifest with the live object. The name, namespace, kind and API version must match. The file stays local. The CLI checks changed spec and data fields and affected routes, with no server dry run. For a Service, the namespace scan checks the same literal workload addresses as the desktop. `--sample` explicitly requests the one-time socket read inside a pod.

`--json` returns a title and a list of findings with `level`, `check` and `detail`. A successful exit means the report ran. Inspect the findings for risks and unknowns. Use `kns-tui whatif --help` or `kns-tui promote --help` for options.
