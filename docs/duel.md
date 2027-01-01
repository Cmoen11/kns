# Compare a local API with a deployed service

Use `:duel` to send one GET to your local app and one through an existing kns port-forward. The two calls start together. Each result shows its HTTP status, elapsed time and body size. The table shows changed JSON fields or text lines.

## Try it in the desktop app

1. Run your app locally, for example on port `8080`. Select a test context in kns.
2. Press `F` on a Service or workload to start a separate HTTP forward. A running dev set also works.
3. Enter `:duel`. Select that forward, enter your app's local port and enter a read-only path such as `/api/orders/123`.
4. Click **Compare** or press `Mod+Enter`. Expand either response to inspect its contents.
5. Edit **Ignore JSON fields** to recalculate the comparison without making new requests. A key such as `timestamp` applies at any level. A JSON pointer such as `/items/0/uuid` selects one field. Separate entries with commas. The **Ignore** button beside a difference adds its exact pointer.
6. **Save case** (`Mod+S`) remembers the path and ignored fields. Saving the same path updates that case. **Run suite** (`Mod+Shift+U`) compares the saved paths sequentially. Select a row to inspect it. **Stop** skips remaining cases after the current pair of requests finishes.

`Mod` means Command on macOS and Ctrl on Windows. Within the form, use Tab and Shift+Tab to move between controls. F6 switches panes.

In the browser mock, `:duel` starts with a simulated orders service. Compare the example path to see the total change from 1299 to 1199. Save a second case for `/health` to see one matching case and one difference. The browser mock sends no HTTP requests to your app.

## Run from the command line

Use `kns-tui duel --list` to find the forward ID or listening port. Use `--local` for the local application port. For example, with a forward listening on port 31001 and the app on 8080, run these commands from a terminal.

```sh
kns-tui duel --list -c test
kns-tui duel /api/orders/123 -c test --forward 31001 --local 8080 --ignore timestamp,/meta/id --save
kns-tui duel /health -c test --forward 31001 --local 8080 --save
kns-tui duel --suite -c test --forward 31001 --local 8080 --json
```

The CLI uses `--context` / `-c`, then the context from `.kns.toml`, then the current kubeconfig context. Both interfaces use the same saved tests. Refocus or reopen the desktop pane to pick up cases saved by the CLI.

`--json` prints a report with the target, the per-case outcomes, status codes, timings, sizes, the first 100 changes per case and the number of cases requiring review. A comparison exits 0 when every case matches, 1 for errors, differences or partial comparisons, 2 for invalid usage and 3 when kns is unreachable.

## What a result means

- **Match** requires both responses to be successful, with matching HTTP status and matching content after exclusions. JSON object key order and whitespace do not affect comparisons. Array order matters. Timing and byte counts are informational.
- **Different** identifies changes to the status or content. The desktop uses line numbers for text. The CLI previews changed text as a single body. The first 100 changes are shown with previews up to 512 characters.
- **HTTP error** means the two responses matched but both returned a status outside 200–299. Redirects are included in this category.
- **Partial** flags matching visible content when masking or filtering may have hidden a difference. The desktop also marks comparisons involving large integers that JavaScript cannot compare reliably.
- **Unavailable** means one or both requests failed. Inspect the two sides for details.

## Boundaries

Use endpoints you know are read-only. Even a GET can have side effects if the application implements it that way. Each run sends a real request to both endpoints. The local side uses `127.0.0.1`. The cluster side must be an active kns forward in the selected context. The tool supports anonymous HTTP/1.1 and UTF-8 text or JSON. It sends no authorization headers or cookies, follows no redirects and performs no automatic retries. Each response has an 8-second timeout and a 512 KiB body limit. Response masking is best effort.

Each context, namespace, target and remote port has its own suite of up to 20 cases. The suite survives a change to the forward's local port. The app stores paths **including query parameters** and exclusions in `duel.json` in the local kns configuration directory. Keep credentials and sensitive data out of paths. Response bodies stay in memory. Replaying a suite compares the current local and deployed responses, so changes shared by both may go undetected.
