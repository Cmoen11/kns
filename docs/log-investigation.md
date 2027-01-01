# Investigate requests from logs

Open logs with `l` on a pod or workload, or mark multiple rows before pressing `l` to merge them. Both tools use the pane's context. They take a snapshot of up to 20,000 recent buffer entries plus the cursor line. Filters stay in place while both tools examine the underlying lines, so a filter on status 500 leaves the successful comparison group available.

## Contrast

Select an HTTP response with `j` / `k` or click its line. Press `X`, run `:contrast`, or choose **Contrast errors and successes** in the logs toolbar or its overflow menu. Without a selected HTTP response, the most recent failure in the buffer supplies the initial scope. Enter `:contrast /api/checkout` to select a path directly.

- Edit the method or path to change the scope. Path comparisons ignore query strings and fragments. **All routes** clears both fields.
- The table compares HTTP 4xx and 5xx with 2xx. Each matching log line counts once, so repeated logs for a request can increase the sample size. Redirects are excluded. KNS recognises common structured keys such as `status`, `http.status_code` and `http.response.status_code`, plus access lines such as `GET /healthz 200`.
- The gap is the failed group's share minus the successful group's share, in percentage points. A value present in 80% of failed lines and 20% of successful lines has a 60-point gap. The 25 largest positive gaps appear first. Interpret them as leads. Small samples, missing fields and different traffic mixes can distort them.
- KNS considers pod, node when known, container and short structured fields. It skips common credentials, trace IDs, timing and message fields when ranking. It limits the sample to 96 fields and drops fields with more than 128 distinct values. Source logs themselves may contain sensitive data.
- Select a field value to inspect example lines. **Show line** jumps to the original log and pauses follow. The button indicates when that requires clearing filters. **Inspect pod** and **Pod timeline** open live evidence beside the logs. **Compare traces** appears when both examples have suitable, differing IDs.

## Trace

Press `T`, run `:trace` or choose **Trace a request** in the logs toolbar. A selected line can supply a `traceId`, `correlationId`, `requestId`, `x-request-id` or `orderId`. You can enter another field and value. ID values must match exactly. Field names ignore case, dots, dashes and underscores in parsed logs.

- `:trace abc` finds `traceId=abc`. `:trace orderId=829134` chooses a field explicitly.
- `:trace abc def` shows two timelines. Events pair by timestamp order within each trace. The first different service, operation or message, HTTP method, path, status, severity or missing event is highlighted. Offsets measure time from the first observed log in that trace. Clock skew, reused IDs and missing logs affect event order. This view cannot establish execution spans or causality.
- To include more services, review the namespace and press **Search namespace**. This adds a sample from up to eight other pods, prioritising different applications. It reads the first two regular containers per pod, at most 500 recent lines each from the last 15 minutes. At most four reads run concurrently. Results include at most 500 extra matches and show sampling and access issues. Close the dialog or choose **Stop search** to release pending log reads.
- For an additional search source, open an OpenSearch index beside the logs first. The trace dialog offers the selected index from each connected pane in the same context. Its button sends only a read query for the chosen IDs through that session. It checks up to 200 hits for exact values and timestamps. Search results replace the previous additional source and retain the local buffer. No new connection or relay starts.
- Select an event to see the source line. Use Tab to move through the dialog, Enter on a control to use it, and Esc to return to the logs.

To try both tools in the browser mock, run `:pods shop`, choose a checkout pod, press `l` and enter `:contrast /api/checkout`. Close it and run `:trace demo-failed demo-ok`. Press **Search namespace** to see payment time out in one trace and succeed in the other.

## Terminal

The `kns-tui` commands accept one to eight targets in the same context. The client reads up to eight pods, with a default tail of 500 lines per regular container. Use `--tail 1` through `--tail 2000` to adjust the sample. For contrast, the default scope includes every method and path. For trace, name all workloads of interest.

```sh
kns-tui contrast shop/deploy/checkout -c staging --method POST --path /api/checkout
kns-tui trace shop/deploy/api shop/deploy/orders --id orderId=829134 --json
kns-tui trace shop/deploy/api shop/deploy/payments --id abc --compare def
```

Use `--stdin` instead of targets to analyse newline-delimited JSON locally, even when kns is closed. Each line can be a flat JSON object or a parsed LogLine with a `fields` array of string pairs. Trace requires an RFC3339 `ts`, `@timestamp`, `timestamp` or `time` field. Both tools support `--json` and `--help`. Samples are bounded to 20,000 records, 32 MiB of live log text or 16 MiB of JSON input with at most 64 KiB per line.

```sh
kns-tui trace --stdin --id a --compare b <<'JSONL'
{"ts":"2026-01-01T00:00:01Z","service":"web","traceId":"a"}
{"ts":"2026-01-01T00:00:03Z","service":"payment","traceId":"a","status":500}
{"ts":"2026-01-01T00:00:05Z","service":"web","traceId":"b"}
{"ts":"2026-01-01T00:00:06Z","service":"payment","traceId":"b","status":200}
JSONL
```
