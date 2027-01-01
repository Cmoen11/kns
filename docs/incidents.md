# Catch a failure and inspect it offline

## Wait for the next match

Select a workload, Service or pod. Mark related rows with Space to watch them together. Open **Arm log breakpoint** from the row menu or the logs toolbar. You can also enter a condition directly.

```text
:breakpoint status=500 path=/api/checkout
:breakpoint level>=warn text=timeout
:breakpoint topic=orders.created
```

Conditions separated by spaces must all match **one new log line**. Field keys and values and the `text=` substring are case sensitive. Level names are case insensitive. You can use up to eight terms. Use `text=timeout` for unstructured text. Keep sensitive values out of the condition.

Choose a window on each side of the match and arm the breakpoint. The app keeps watching when you switch panes. The Activity panel and `:incidents` show running watches. Choose **Stop breakpoint** to cancel one. The first match triggers the capture and stops the watch after collecting the following lines. The application under investigation keeps running.

- Four watches can run at a time. Each expires after an hour. Watches and the eight most recently completed captures or errors live in the open window's memory. Export anything you want to keep before closing it.
- The log reader samples up to eight pods. Available backlog can fill the leading window. Only lines timestamped at or after arming can trigger. Clock skew, sampling, disconnects and an early termination can leave gaps. Each side keeps up to 600 lines. Related workloads must be selected when arming.
- Optional connection sampling runs one fixed `cat` of the matching pod's socket tables at the hit. This requires pod exec access and a suitable container. Short-lived connections can be missed.
- The desktop collects resource snapshots, events, diagnosis and available metric samples when the window closes. Timeline rows cover the last hour. These reads can fail independently. The captured YAML and diagnosis describe the snapshot time, even when you move the playhead.

## Capture immediately

Use `:incident` on a row or in a supported pane. A logs pane contributes up to 400 visible rows with the filters that selected them. A table contributes the visible selection and up to 100 filtered row summaries around the cursor. Other supported views include containers, documents, diagnosis, timeline, relations and traffic. They contribute the selected resource for snapshot reads.

Use `:incident workspace` to collect supported panes from the focused context. Limit the selection to eight objects. The offline viewer lays out the evidence in a grid. It keeps table and log filter descriptions, and shows the captured subset. It does not reopen shell sessions, SQL editors, port-forwards or pending edits.

## Review and export

Use `:incidents` to browse the session. Click a timestamp, move the slider, step with `j` / `k` or press Space. Playback advances one observed timestamp at a time. **Capture time** returns to the match or manual snapshot. **End** shows the full record. Untimed snapshots stay visible. Press `i` to focus the controls, then Tab between them.

Check the panels you want to include and review their **full contents** before using `Mod+S` or **Export**. Search and time controls affect the preview only. Masking is best effort. Identifiers, customer data, internal hosts and unknown secret formats can remain. **Forget** drops an in-memory item. Previously exported files are unaffected.

Open a file with `:incident open`, **Open .kns** or the window menu. A machine without a configured kube context can use the offline viewer. The file contains display text and epoch millisecond timestamps in a versioned JSON document. It cannot supply an executable action or an active object reference. The reader rejects unsupported versions, unknown members, files over 8 MiB and captures with over 32 panels or 6,000 rows. Treat files from others as untrusted data.

## Terminal

The commands use the same `.kns` format. A live command uses your local kns session. `incident open` only reads a local file and does not start kns. Examples assume an existing test context and a Deployment named checkout.

```sh
kns-tui breakpoint shop/deploy/checkout shop/deploy/orders -c test \
  --match 'status=500 path=/api/checkout' --window 15 --timeout 300 -o checkout.kns

kns-tui incident shop/deploy/checkout -c test -o snapshot.kns
kns-tui incident open checkout.kns --play
kns-tui incident open checkout.kns --find timeout --json
kns-tui incident open checkout.kns --at 2026-12-31T12:45:00Z
```

The foreground watch resolves targets at startup, reads regular containers and exits after one match, stream end or timeout. Rerun it after replacing pods. Use `--connections` to request the socket sample. Use Ctrl+C to stop waiting. `--window` accepts 1–60 seconds per side and `--timeout` accepts 1–86400 seconds. The CLI keeps up to 2,000 characters of each matched-window log line. `-o` creates a new file with owner-only permissions. If omitted, the snapshot prints to the terminal. `--json` prints machine-readable output.
