# kns

**Find the request that failed. See what changed. Test the fix against the running service.**

kns is a keyboard-first Kubernetes desktop app for Windows and macOS. If you know k9s, start with `:pods`. Open logs beside a rollout, follow a request across services and compare your local API with the deployed version. Your coding agent can investigate through the same app, within the contexts and namespaces you choose.

[Download kns](https://github.com/Cmoen11/kns/releases/latest) · [Try the demo](#try-the-checkout-demo) · [Connect an agent](#connect-an-agent) · [Use the terminal](#run-it-from-the-terminal) · [All tools](docs/tools.md)

![A failing checkout and a successful one follow the same steps until the payment worker times out](docs/img/trace.png)

**The first two steps match. The third explains where to look.** In this demo, both requests create an order and reserve stock. From stock reservation, one payment takes 160 ms. The other times out after 2.22 seconds. kns lines up the log records and highlights the first observed difference.

## Try the checkout demo

From a checkout of this repository with Node.js and pnpm installed, start the browser demo. It runs entirely on simulated data. You need no Kubernetes cluster, cloud login or agent token.

```sh
pnpm install
pnpm dev
```

Open [localhost:1420](http://localhost:1420). Press `:` to open the command bar, type the command and press Enter.

1. Run `:pods shop`, click a `checkout` pod and press `l` for logs.
2. Run `:contrast /api/checkout`. Select the version or payment method to see a failure beside a success.
3. Press Esc, run `:trace demo-failed demo-ok` and choose **Search namespace**. Follow both orders to the payment worker.
4. Close the dialog. Run `:mcp demo checkout` and click **agent 1** in the bottom row. A simulated agent asks to watch for the next failure. Try approving or rejecting the request.

## Give your agent a question it can check

> Why did checkout start returning 500s? Compare the failures with successful requests on the same route. Follow one of each across services, tell me where they diverge and show me what you couldn't verify. Stay read-only.

kns serves structured JSON over MCP and through `kns-mcp call`. An agent can use your current selection, inspect a bounded log sample, compare two environments and return an offline incident document. The built-in `investigate_http` MCP prompt guides it through a read-only investigation.

| What you want to know | In kns | From a shell | Agent tool |
|---|---|---|---|
| What's different about the failures? | `:contrast` | `kns-tui contrast` | `contrast_logs` |
| Where did these requests diverge? | `:trace` | `kns-tui trace` | `trace_request` |
| What happened around the next 500? | `:breakpoint` | `kns-tui breakpoint` | `propose_breakpoint` |
| Can a teammate replay the evidence? | `:incident` | `kns-tui incident` | `capture_incident` |
| What depends on this resource? | `:whatif` | `kns-tui whatif` | `preview_impact` |
| Does my local fix change the response? | `:duel` | `kns-tui duel` | `propose_duel` |
| Is the target environment ready? | `:promote` | `kns-tui promote` | `check_promotion` |

The five read tools work with `read` access. The log watch and HTTP comparison require `propose` access **and your approval for each run**. You see the exact target, scope and reason before anything starts. Access is off by default.

![The approval dialog names the agent, the checkout Deployment, the 60-second limit and the exact status match](docs/img/agent-checkout.png)

After [setup](#connect-an-agent), a shell agent can start with these commands. Replace `test`, `shop`, resource names and example IDs with values from the connected cluster.

```sh
kns-mcp call get_status
kns-mcp call get_selection
kns-mcp call contrast_logs refs.0.context=test refs.0.namespace=shop \
  refs.0.kind=deploy refs.0.name=checkout method=POST path=/api/checkout
kns-mcp call trace_request \
  refs.0.context=test refs.0.namespace=shop refs.0.kind=deploy refs.0.name=checkout \
  refs.1.context=test refs.1.namespace=shop refs.1.kind=deploy refs.1.name=orders \
  id=demo-failed compare=demo-ok
```

Use `kns-mcp help trace_request` to see the argument schema and a complete example. The [agent guide](docs/agent-investigations.md) covers all seven calls, JSON on stdin, evidence export, policy errors and collecting approved results with `wait_proposal`.

## From a 500 to a tested fix

### Find the clearest difference

Run `:contrast /api/checkout` in the logs. In this sample, version `2.14.1` appears in **159 of 159 failures** and **46 of 163 successes**. That's a 71.8 percentage point gap. Start there, inspect the matching records and check the rollout before drawing a conclusion.

![Contrast ranks version, payment method and container, with one failed and one successful log entry underneath](docs/img/contrast.png)

Choose **Compare traces** to see two requests side by side, as in the opening screenshot. `:trace orderId=829134` also works when the service logs business IDs. Include recent namespace logs or query an OpenSearch index you've already opened. [Explore log investigations](docs/log-investigation.md)

### Catch the next failure while you keep working

On a pod or workload, run `:breakpoint status=500 path=/api/checkout`. Pick how much time to keep before and after the match. Switch panes and keep working. The next matching log entry triggers a capture while the application continues running.

![Arm a breakpoint with an exact status and path, a 30-second window on either side and optional connection sampling](docs/img/breakpoint.png)

### Hand off the incident, including the timeline

Open `:incidents`, move the playhead and watch the log window, event history and available metrics together. Use `:incident workspace` for an immediate snapshot of supported panes in the current context. Review the panels, export a `.kns` file and let a teammate open it with `:incident open`, even offline.

![An offline capture showing the log window, a pod timeline, CPU and memory samples and diagnostic findings](docs/img/incident.png)

Masking is best effort. Search and the playhead change the preview only. Review the full contents of each checked panel before sharing. [Capture and replay guide](docs/incidents.md)

### See which route a change could break

Open `:svc shop`, choose `web` and run `:whatif`. In the demo, removing this Service would take the backend away from `shop.example.com/`. Follow the finding to the route. On a Deployment, use `:whatif scale 0` to preview scaling. In a YAML review, click **Impact** to inspect the draft before applying it.

![The deletion preview flags an Ingress backend, possible workload clients and the GitOps controller](docs/img/whatif.png)

### Catch a wrong response hiding behind HTTP 200

Use `:duel` to send the same anonymous GET to an existing kns forward and your local app. Here, both return **200 OK**. The deployed API returns a total of **1299** and the local one returns **1199**. Ignore `timestamp`, save the case and rerun the suite after your next edit.

![A side-by-side comparison of two order responses with a single difference in total](docs/img/duel.png)

The browser demo simulates both responses. In the desktop app and CLI these are real requests. Use known read-only paths and keep credentials out of saved cases. [Compare APIs and save a suite](docs/duel.md)

### Check the destination before promotion

Run `:promote shop/orders test prod` in the demo. Both rollouts look healthy, but the check finds a missing key in `kafka-credentials` at the destination. Inspect the key name, image versions, recent restarts and linked commits before you ship. The report leaves both environments unchanged and opens no pull request.

![The promotion report identifies a missing key in the target Kafka credentials despite two completed rollouts](docs/img/promote.png)

The desktop can use your catalog and GitHub CLI for extra context. Agent checks use the live Deployment declarations in two allowed contexts. [Impact and promotion checks](docs/impact.md)

## Run it from the terminal

**For agents on Windows and macOS**, use [`kns-mcp`](docs/agent-investigations.md). It uses the desktop's agent policies, approvals and audit log. **For your own macOS terminal**, `kns-tui` uses the human session over the local socket. Keep that broader access in mind when granting shell access to an agent.

To try the commands from this source tree, [install the build prerequisites](#install-and-build) and build matching binaries. Run the matching desktop app for live commands.

```sh
(cd src-tauri && cargo build --bins)
export PATH="$PWD/src-tauri/target/debug:$PATH"
```

Try a comparison without connecting to anything. The two lines below produce a 100 percentage point gap for version `2.14.1`.

```sh
kns-tui contrast --stdin --json <<'JSONL'
{"method":"POST","path":"/checkout","status":200,"version":"2.14.0"}
{"method":"POST","path":"/checkout","status":500,"version":"2.14.1"}
JSONL
```

For a live investigation, substitute your exact context and Deployment names. Use `--help` after any command to see its options.

```sh
kns-tui contrast shop/deploy/checkout -c test --path /api/checkout --json
kns-tui trace shop/deploy/checkout shop/deploy/orders -c test --id orderId=829134 --json

# Watch for five minutes and keep 15 seconds on each side of the first match.
kns-tui breakpoint shop/deploy/checkout -c test --timeout 300 --window 15 \
  --match 'status=500 path=/api/checkout' -o checkout.kns

# Capture immediately, or search and replay the previous file offline.
kns-tui incident shop/deploy/orders -c test -o orders.kns
kns-tui incident open checkout.kns --find timeout --json
kns-tui incident open checkout.kns --play

kns-tui whatif shop/deploy/orders scale 0 -c test --json
kns-tui promote shop/shop-orders -c test --to prod --json

# Choose a running HTTP forward and your local app's listening port.
kns-tui duel --list -c test
kns-tui duel /api/orders/123 -c test --forward 31001 --local 8080 --ignore timestamp --save
kns-tui duel --suite -c test --forward 31001 --local 8080 --json
```

The CLI reads newline-delimited JSON with `contrast --stdin` and `trace --stdin`. Incident files use the same format as the desktop. A completed impact or promotion report can still contain risks. Check its findings in automation.


## Features

Keep a live pod table, a log stream and a YAML review side by side. Switch context tabs without losing your place. The desktop app is built with Tauri 2, Rust, kube-rs, React 19 and TypeScript.

![Split panes: pods, deployments and services side by side, with staging open as a second context tab](docs/img/panes.png)

Keys below are the defaults (all rebindable). `Mod` is `Ctrl` on Windows and `⌘` on macOS; `leader` is `Mod+.` followed by one key. Every feature, with its keys, mouse paths and an example, is in [docs/tools.md](docs/tools.md), and in the app in the Tools hub (`Mod+Shift+H`, `leader g` or `:tools`).

### Navigate

- `Mod+K` palette for resources, actions and objects; `:` command bar with completion (`:pods shop`, `:deploy`, `:svc payments`).
- Context and namespace pickers (`Mod+Shift+K`, `Mod+N`), namespace slots `0`–`9` in a table.
- Context tabs: every context you switch to is a tab in the titlebar (`Ctrl+Tab` to step, `Ctrl+F4` / `⌃⌘W` to close). Tabs not on screen stay warm (connection, table watches, running shells), and each tab lands where you left it. Give a context a short alias (double-click its tab, `:ctx alias prod`) and use it in `:ctx prod` and `:pods @prod`; drag tabs to reorder.
- In the palette (`Mod+K`), type `shop/orders`, `deploy orders` or `orders shop`. Use `logs shop/orders` or `why shop/orders` for direct, read-only results. Choose the intended kind and namespace.
- Open `:faults` for a queue across resource types. The titlebar opens errors and warnings separately. Group by owner with `o`, capture a local baseline with `b` and toggle changes with `v`. Use `p` then `Esc` to check the previous run without losing the selected row.
- Use `+ W` for a diagnosis beside the table. In the timeline (`H`), `t` pins or releases a time. On a Deployment, `:inspect` previews a three-pane layout. Save it with `Mod+Shift+L` and reuse it on a second workload.
- Tables with server columns, sort, `/` filter (regex, inverse, label, fuzzy), `!` faults only, `Space` to mark rows, live CPU/memory for pods.
- `d` describe, `y` YAML, `e` edit with a diff gutter, then review against a server dry run, three-way rebase on conflict, apply.
- Panes: `+` opens the next view beside the current one, `leader r` / `leader d` split, `Alt+h/j/k/l` or `Alt+arrows` move focus (`Alt+⌘+arrows` on macOS), `leader z` zoom, `leader x` close. Workspace per context is restored on start.
- Panes in different contexts: `Ctrl/⌘+Enter` in the context picker opens the pane's view beside it in that context, `leader C` changes the focused pane's context, `:pods @staging` too. Reads, RBAC, write tiers and the protected line follow each pane's context.
- Favourites: `Mod+Shift+S` saves a view, `Mod+1..9` recalls it; `Mod+Shift+L` saves a layout, `Alt+1..9` recalls it; `'` opens the picker.
- Organisation catalog (optional, [docs/catalog.md](docs/catalog.md)): a Backstage-style file of teams, systems and environments. Team members who may only use a few namespaces get their team's namespaces in pickers, "all namespaces" tables and health; rows name the system and team; the sidebar shows the system's owner, links and repositories; `:env prod` moves a view to another environment; `:deploys` lists what each environment of a system runs (from its ops repository, through the GitHub CLI) beside the live version, with the commits and PRs between prod and test.
- Namespace health: a badge per namespace in the context sidebar (`Mod+B`), `!` on a namespace row opens its faults, `:faults` for all of them. Recent actions in the activity panel (`Mod+J`).
- Hide system namespaces (kube-*, Rancher, k3s and other platform namespaces) from the sidebar, pickers and palette: Settings, or `H` in the context sidebar; searching still finds them.

### Debug

![:why on a crash-looping pod, opened beside the pod list](docs/img/why.png)

- `W` (`:why`) on a pod, workload, Service, Ingress, Job, CronJob or Flux object: deterministic findings with the evidence (status fields, events, log lines) you can follow.
- `l` logs (follow, previous, search, merged logs of marked rows), `J` structured logs, `P` log patterns, `s` shell, `F` port-forward.
- In logs, click a level or press `L` to [filter by level, pod, container, namespace or field](docs/tools.md#logs-structured). Try `status` → `500`, then pick a line and filter on its `traceId`. `Shift+Enter` excludes a value. `Shift+Backspace` clears the filters and keeps the text search.
- `H` timeline of events, restarts and rollouts; `:journal on` keeps events past the API server's TTL; `:trap` saves a redacted incident bundle when a pod dies.
- `:reach web:80` checks Service, endpoints, ports, NetworkPolicies and DNS, then optionally probes from inside the pod; `:relations` shows owners up to the Flux source, traffic and what an object uses.
- `D` diffs two marked rows; `:diff prev` and `:diff applied`; `O` field owners and `:drift` in YAML (fields a Flux reconcile will fight over).
- `B` debug container (`:debug copy` for a sleeping copy of a pod that crashes too fast), `:x` exec snippets, `:kubectl` copies the equivalent kubectl command.
- Flux: `R` reconcile, `T` suspend/resume, `Mod+Shift+R` reconcile with source.
- HTTP routes: `:routes` draws every way in over HTTP and gRPC as host and path → Ingress, Gateway API HTTPRoute or GRPCRoute → Service and port → pods, with canary splits, redirects, and a red cross where a request stops (missing Service, wrong port, no ready pods).
- Pod traffic: `:traffic` on a pod or deployment shows who it talks to, in and out (Services, pods by workload, nodes, external addresses) and what it listens on, from its socket table read every few seconds.
- Argo CD: objects an Application applied say so (describe, `:relations`, field owners, `:drift`, a warning before an edit Argo will revert), read from the tracking annotation, so it works without access to the Applications. Where they are served: `:argo` with sync and health status, `W`, `R` refresh, `Y` sync.

![:routes: every HTTP way in, host and path → Ingress or HTTPRoute → Service → pods, with the journey of the selected request below](docs/img/routes.png)

### Toolbox

![:toolbox fedora: a pod of its own from a distro image, a zsh shell with the kns theme beside the pod list](docs/img/toolbox.png)

- `:toolbox` (or `:toolbox fedora`, `:toolbox rockylinux:9`) starts a short-lived pod from a distro image (Ubuntu, Debian, Alpine, Fedora, netshoot or any image) in the focused namespace and opens a shell in it beside the current pane: for DNS, network and database checks from inside the cluster without touching a workload.
- On by default: zsh with Oh My Zsh, the autosuggestions and syntax-highlighting plugins and a `kns` theme (namespace/pod, directory, git branch, red arrow after a failed command), plus the usual tools: curl, wget, dig, ping, nc, traceroute, tcpdump, nmap, jq, vim, htop, ip, openssl, telnet, psql, mysql, redis-cli, tmux. Installed with the image's own package manager on first start; without root or internet access the shell is bash or sh.
- Claude Code in the toolbox (optional): installed with the native installer. It signs in either with a login inside the pod (the link `claude` shows; nothing from your machine goes into the cluster) or with your own Anthropic API key: store it once in Settings → Toolbox (kept in the OS keychain, never shown again), and a toolbox you ask for gets it as a Secret in its namespace, deleted with the pod and unreadable to the commands Claude runs. A `~/.claude/CLAUDE.md` tells it which pod and namespace it is in, when the pod ends, what it may reach and which commands are actually installed. The dialog sets its permission mode: ask first, accept edits, or no prompts (not with write access). Its settings turn on Claude Code's sandbox when the pod can run it (bubblewrap; the setup tests it): everything that works against the cluster (kubectl, curl, dig, nc, psql, redis-cli and the other tools) runs outside the sandbox without a prompt, kubectl changes always ask, and the service account token cannot be read.
- Cluster access from the pod, chosen in the dialog: none (no token, the default), read the namespace or every namespace (the built-in `view` role, never Secrets), or read and write the namespace (workloads, pods, Services, ConfigMaps …, no Secrets). kns creates the ServiceAccount and bindings, installs kubectl in the cluster's version, and the bindings go away with the pod. Only reading the namespace is offered in a protected context, and the API server never grants more than you have yourself.
- No labels a Service selects, no privilege escalation; it ends itself after 1, 4 or 8 hours. Activity → Debug pods lists it (`Enter` another shell, `x` delete). A cluster write: refused in read-only contexts, typed confirm in protected ones and for write access.

### Database

![Database view: a Postgres pod opened from the pod list, its tables, rows and a JSON value](docs/img/database.png)

- Right-click a Postgres or MySQL/MariaDB pod (or its StatefulSet, Deployment, Service, CloudNativePG cluster) → **open database**, or `:db` on any row. kns finds the server from the pod spec, reads the user and password from the pod's env and Secrets (also CloudNativePG, Zalando and Crunchy secrets) and connects over a private port-forward; the password never reaches the window.
- Managed databases too: an app whose env points at Amazon Aurora, RDS, RDS Proxy or another host (`DATABASE_URL`, JDBC, `SPRING_DATASOURCE_*`, `DB_HOST`, ...) opens with the app's credentials, through a short-lived relay pod in the app's namespace (asked first, never in a read-only context) or directly from your machine.
- Tables by schema, rows page by page with sorting, columns and indexes, a cell viewer (JSON pretty-printed), and a SQL editor with completion (`Mod+Enter` runs the statement under the cursor).
- Read-only by default (one statement in a read-only transaction that is rolled back); **writes on** asks first, is refused in a read-only context and asks for the database name in a protected one.

### OpenSearch

![OpenSearch view: a search pod opened from the pod list, its indices, a query and a document's JSON](docs/img/opensearch.png)

- Right-click an OpenSearch or Elasticsearch pod, or an app whose env points at one (Amazon OpenSearch Service, OpenSearch Serverless, a Service, another host: `OPENSEARCH_URL`, `ELASTICSEARCH_HOSTS`, `SPRING_ELASTICSEARCH_URIS`, `ES_HOST`, ...) → **open OpenSearch**, or `:search` / `:os`. Over a port-forward, a relay pod (asked first) or directly; AWS domains are signed with SigV4 using the context's AWS profile, TLS is checked against the real host name.
- Indices with health, documents and size (hide system indices), documents with a query box or JSON DSL, paging, sorting and each document's JSON, the mapping, and a request console (`GET /_cat/indices?v`). Read-only by default: GET and POST to the reading APIs; **writes on** works as in the database view.

### Data stores

![:datastores all: every database and search cluster the apps use, by provider, with the users of the selected endpoint below](docs/img/datastores.png)

- `:datastores` lists every database and OpenSearch / Elasticsearch endpoint the apps of a namespace (or all) use, from their env: Aurora writer and reader, RDS, RDS Proxy, OpenSearch Service (VPC or public), servers in the cluster, other hosts; who uses each, with the env keys and where the credentials come from; `Enter` opens it in the database or OpenSearch view with that endpoint picked.

### Local development

![Env view of a Deployment: secret values masked, in-cluster addresses rewritten to local forwards, side effects flagged](docs/img/env.png)

- Forwards to pods, Services and workloads on a stable local port with failover across a rollout; `:pf` lists them (`o` open in browser, `C` connection string).
- `E` on a workload opens its env: every key with its source (literal, ConfigMap, Secret), in-cluster addresses rewritten to local forwards, Kafka listener awareness, and side effects of running it locally (consumer groups, migrations) with suggested overrides. `Mod+S` exports a `.env`, `s` saves the whole thing as a dev set.
- Dev sets (`leader e`, `:dev`): named groups of forwards plus an env export config; `u` starts one, `x` stops it.
- `:dev names on` serves `http://<service>.<namespace>.localhost:7080` on one port; on Windows a forward can get its own loopback address (`127.0.1.x`) and keep its port.
- `:mirrord` copies a mirrord command for the workload.

### Agents (MCP)

![An agent asks to start a dev set; the request waits for approval in kns](docs/img/agent-approval.png)

- A local MCP server on `127.0.0.1` (`:mcp setup`) with 24 read tools (status, selection, objects, events, logs, `explain_why`, `check_reach`, timeline, dependencies, packs …) and 15 tools for dev sets and approval requests.
- Review requests for HTTP comparisons, temporary log watches, forwards, env exports, scale, restart, delete, reconcile and apply with `leader y`.
- `leader c` (`:pack`) copies a redacted markdown bundle of the marked objects for pasting into any agent.

### Background, terminal and herdr

- `kns --background` keeps the backend running from the tray without a window; `kns-tui login-item on` starts it at login (macOS).
- `kns-tui` is a terminal frontend over a local socket: live tables with CPU/memory, edit in `$EDITOR` with a diff and a server dry run before apply (rebase when the object changed meanwhile), `:apply` files, set image, rollout history and roll back, why, events, env, logs, shell, port-forward, scale/restart/delete, with the same protected and read-only rules. It starts kns when none is running.
- **Settings → Herdr → Add to Herdr** puts kns in [Herdr](docs/herdr.md): a live native panel in the Herdr app (tables, health, edit with diff and dry run, actions, AWS sign-in) talking to kns over a token-protected loopback endpoint, logs and shells as Herdr panes, and the [herdr TUI plugin](herdr/README.md). A `.kns.toml` in a repo picks the context, namespace and first view.

### Keyboard and mouse

![Tools hub: every tool with its keys, live status and "Try it"](docs/img/tools-hub.png)

- One keymap: hint row at the bottom, `?` help, which-key panel after the leader, keymap editor in settings (`Mod+,`), a k9s-mode preset and an optional vim mode for editors.
- Two themes in Settings: Claude (warm greys, rounded) and k9s (blue-grey ground, cyan cursor row, square). A protected context is marked on its tab and with a line under its pane headers.
- Every keyboard action also has a pointer path: pane header buttons, view toolbars, a hover bar on rows, right-click menus (`Shift+F10` from the keyboard), click to sort, divider drag.

## Install and build

The screenshots and examples above track this source tree. To use the new CLI and agent tools before the next release, build the app and both clients from the same revision.

CI (`.github/workflows/build.yml`) builds a Windows installer (NSIS `.exe`) and an Apple Silicon macOS `.dmg` on every push to `main`, and releases each push as the next patch version (a GitHub Release with a new `v*` tag; see `docs/auto-update.md`). The macOS app is signed with a Developer ID certificate and notarized, so Gatekeeper opens it without a warning. The Windows installer is not signed, so SmartScreen warns before the first start.

On macOS you can also install it with Homebrew, which puts `kns-mcp` on your PATH as well:

```sh
brew tap cmoen11/kns
brew trust cmoen11/kns
brew install --cask kns
```

The cask lives in [Cmoen11/homebrew-kns](https://github.com/Cmoen11/homebrew-kns). The release job updates it on every release when the `HOMEBREW_TAP_TOKEN` secret is set (a fine-grained PAT with Contents read/write on that repo only).

Installed apps update themselves from the latest GitHub Release. They download the new version in the background and install it when you click `update <version>` in the bottom row, or run `:update`. See `docs/auto-update.md`.

The desktop targets Windows and Apple Silicon macOS. The socket-based `kns-tui` commands shown above are for macOS. The agent CLI `kns-mcp` runs on both supported desktop platforms.

Prerequisites for building from source:

- Node.js 22 and pnpm (CI uses pnpm 11)
- Rust stable (edition 2024) with clippy
- The [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/): on Windows the MSVC build tools and WebView2, on macOS the Xcode command line tools

```sh
pnpm install
pnpm dev          # the UI in a browser against an in-memory mock cluster: http://localhost:1420
pnpm tauri dev    # the desktop app against your kubeconfig (KUBECONFIG or ~/.kube/config)
pnpm tauri build  # release build and installer for the current platform
```

The mock backend needs no cluster and is what the screenshots show (dark mode; `node scripts/screenshots.mjs` retakes them). In the browser dev build, `:mcp demo` plays an agent through the dev-set flow against the mock. Use `:mcp demo checkout` for the incident workflow.

## Connect an agent

1. In kns, `:mcp setup`. The wizard names the agent, creates a token for it and copies the command that registers kns with the agent (for Claude Code, an HTTP MCP server at `http://127.0.0.1:7099/mcp`). Paste it in a terminal.
2. Allow the agent to see a context: `:mcp policy read` (look only) or `:mcp policy propose` (look and ask for changes), optionally with a namespace allowlist: `:mcp policy propose default shop,payments`. Every context is `off` until you set it.
3. Ask the agent something ("why is this pod broken", "set up a dev config against orders"). Requests show as a toast and an `agent 1` segment in the bottom row; `leader y` opens the oldest one.

An agent can read redacted evidence in the scopes you allow, open a view beside yours with `show_in_kns`, save its own inactive dev sets and propose individual actions. Use [the investigation guide](docs/agent-investigations.md) to connect a shell agent, request a watch or compare HTTP responses.

The MCP server never grants shell access, raw API calls, arbitrary URLs, a file picker controlled by the agent or permission to switch contexts. The agent cannot change policies or tokens. Approval is per request. Secret keys in env exports start unticked. Including one requires typing the workload name. A protected context or HTTP comparison requires typing the context name. Rust checks the choices again before execution.

The server stores a hash of each client token. A registered client or the optional CLI token file retains the actual token. Revoke one with `x` in `:agents` to cancel its open requests and stop forwards it owns. The server is off by default, listens on `127.0.0.1` only, rejects any request with an `Origin` header and checks `Host`. Every call is written to an audit log shown in `:agents`. Clients that only speak stdio use the bundled `kns-mcp` shim with the token in `KNS_MCP_TOKEN`; it adds no access of its own. Agents without an MCP server use the same tools from the shell (`kns-mcp tools`, `kns-mcp call explain_why ref.kind=deploy ref.name=web ref.namespace=shop`); `:mcp skill` installs a Claude Code skill that teaches them, optionally with a CLI token.

Details: [docs/tools.md](docs/tools.md#agents) and the design in [docs/plan-features.md](docs/plan-features.md) §5.

## Security model

- **Credentials stay in Rust.** The webview never sees kubeconfigs or tokens; all cluster access goes through Rust commands (kube-rs). Cluster text is treated as untrusted and never rendered as HTML; the production build has a strict CSP.
- **Redaction.** Secret values are masked in Rust before text reaches an agent, a pack, a trap bundle or a Secret diff. It is best effort: an unknown resource can keep a secret under an innocent-looking key, so kns reports how many values it masked and never claims the text is safe.
- **Human approval.** Review each proposed action in a dialog. Agent-authored text (its "reason") is shown quoted and marked unverified.
- **Protected and read-only contexts.** `:protect on` marks a context so every cluster write needs its name typed; `:ro on` makes a context read-only, which disables write keys and caps agents at `read`. Pod kill sits behind a separate kill switch (`:kill`).
- **Limits of the token.** It keeps other programs from calling the MCP server. It does not protect against malware running as your user, which can read the agent's config, your shell history and any `.env` you exported.

## Status

Checked with the test suites, by walking the UX journeys in a browser against the mock backend, and partly in the Windows release build against a real k3s cluster.

- **Checkout investigation tools** were exercised with simulated data in the browser, CLI fixtures and an in-memory Kubernetes client behind the MCP server. They still need a live-cluster run. Screenshots use the browser demo.
- **Verified in the Windows app against a real cluster:** tables with metrics, sort, filter, describe, YAML, logs, shell, palette, port-forward, side panels, row buttons and right-click menus, scale, restart, edit → review (server dry run) → conflict → rebase → apply, delete with confirm, strict CSP. From the first feature wave: the Tools hub, `W` on a crash-looping pod, a Service forward surviving a rollout restart, the env view of a Deployment, and the MCP server (401 without token, 403 with `Origin`, `get_status`, `explain_why`, a masked Secret from `get_object`).
- **Verified against the mock only:** open beside, palette object search, vim mode, most pointer interactions; the rest of feature wave 1 (diff, field owners, merged and structured logs, patterns, dev sets, env export, the other MCP read tools); everything from feature waves 2 and 3 (timeline, journal, traps, debug containers, names on one port, connection strings, packs, agent proposals, `:reach`, `:relations`, the stdio shim); and the later views: `:traffic`, `:routes`, the database and OpenSearch views, `:datastores`, `:toolbox` (its setup script was also run on Ubuntu: zsh, Oh My Zsh, the theme, every tool, kubectl, Claude Code and the CLAUDE.md; the ServiceAccount and bindings are not yet tried against a real cluster). Waves 2 and 3 also have in-process tests of the MCP gate and the stdio shim.
- **No verification recorded beyond tests:** namespace health, status colours, the action log and pane fault hints (the most recent work; they render in the mock, as the screenshots show).
- **Not verified:** full native macOS UI workflows, clipboard actions in the webview; forbidden, error and reconnect states (the mock cannot produce them); opening a forward in the browser from the app.
- **Not built:** parked workspaces and `Alt+0`; `:flux` / `:flux!`; dry run and uid precondition on delete; keyboard scrolling in review; set image, rollback, drain, file transfer, Flux trace, used-by and a few other P1 items; drag to move panes.

The per-wave log is in [docs/status.md](docs/status.md).

## Documentation

- [Agent investigations](docs/agent-investigations.md) with MCP, shell commands and approvals
- [Contrasting and tracing requests](docs/log-investigation.md)
- [Log breakpoints and portable incidents](docs/incidents.md)
- [Change impact and release readiness](docs/impact.md)
- [Comparing deployed and local APIs](docs/duel.md)
- [docs/requirements.md](docs/requirements.md): the product requirements
- [docs/ux.md](docs/ux.md): flows, layout, keymap and visual spec
- [docs/architecture.md](docs/architecture.md): process model, Rust modules, IPC
- [docs/frontend.md](docs/frontend.md): frontend extension contract, mouse parity, integration status
- [docs/tools.md](docs/tools.md): every tool, its keys and mouse paths, and the MCP tool reference
- [docs/plan-features.md](docs/plan-features.md): the feature plan, MCP design and threat model, real-cluster test scripts
- [docs/plan-background.md](docs/plan-background.md): background mode, the client socket, kns-tui and the herdr plugin
- [docs/herdr.md](docs/herdr.md): kns in Herdr: the app panel, the loopback endpoint, Add to Herdr
- [docs/status.md](docs/status.md): detailed status per feature wave
- [docs/research.md](docs/research.md), [docs/prior-art.md](docs/prior-art.md), [docs/ideas.md](docs/ideas.md): background research and ideas

## Contributing

Run these before sending a change; CI runs the same on Windows and macOS:

```sh
pnpm typecheck && pnpm test && pnpm build
cd src-tauri
cargo clippy --all-targets -- -D warnings
cargo test
```

Notes:

- The IPC contract is `src/ipc/types.ts`; `src/ipc/mock.ts` implements it in memory, so most UI work needs no cluster.
- Rust contract types write fixtures to `src/ipc/contract/__fixtures__/` that `pnpm typecheck` checks; after changing a contract run `UPDATE_FIXTURES=1 cargo test`. The MCP tool table in `docs/tools.md` is generated from `src-tauri/src/mcp/describe.rs` (`UPDATE_GOLDEN=1 cargo test mcp::describe`).
- Every default key lives in `src/actions/keymap-data.ts`; an action without a handler is hidden everywhere.
- `node scripts/screenshots.mjs` retakes the README screenshots in `docs/img/` from the mock (dark mode, 2x; it starts `pnpm dev` if it is not running). Pass shot names to retake only some, `--light` for light mode. Each shot is a scene in the script; when a key or view changes, fix the scene there.
- `scripts/kns-spike/` holds manifests for checking features against a real cluster in a throwaway namespace.

## License

Not chosen yet.
