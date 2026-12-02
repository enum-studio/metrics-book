# Run the public demo flood

Run from a checkout of your change, with Node 24, Docker, uv and pnpm available:

```bash
uv run python stack/e2e/demo_flood.py --seconds 1800 --workers 500 --output .metrics_book/state/demo-flood-quiet.json
```

The traffic lasts 30 minutes. Allow additional time for image builds, sample
loading, monitoring setup and teardown. Only one run may use this worktree
at a time because its containers share names. The harness owns their cleanup,
including the stack harness's existing volume cleanup. Do not remove volumes
by hand. Docker needs enough free memory and address pools for the full
DuckDB stack at its real compose limits. The fixture proxy has 256 MiB, no swap, GOMEMLIMIT=200MiB and
one CPU. The combined service caps are 7,840 MiB against the 8,192 MiB target. Other containers and processes, host load, Docker capacity and
per-minute proxy memory are recorded. A maintainer schedules the quiet run.

The proxy fixture uses pinned Traefik with a file provider and no Docker
socket. Its loopback-only entrypoint preserves the driver's simulated
addresses. That trust setting belongs only to this fixture, not deployment.
Its upstream idle connection expiry is 500 ms, below the API's one second.
Traefik's fixture read deadline is 15 seconds, above the API's ten-second
request timeout plus its one-second check interval; slow clients wait 20 seconds.
Every slow-body 5xx fails at any elapsed time, while API 408s are counted
separately alongside refusals and closed connections.
The fixture declares no project keys; new dev stacks now render previews.
Before traffic, preflight polls the selected preview once a second for up to
60 seconds and requires HTTP 200. A missing or failed render stops the run
with preview_not_ready; no traffic starts. The artifact retains the poll
statuses, wait duration, preview run steps and stored row metadata before
teardown, plus bounded preview codes from the jobs log. The chain's success
alone does not establish that its optional preview renders succeeded.
Flood workers and the quiet preview probe request the same report URL;
worker outcomes remain under previews.traffic_responses in the artifact.
Older runs without preview traffic did not measure that route.
Traefik disables update and usage checks. Access logs retain 5xx responses
and requests taking at least one second. Three consecutive failed ping
cycles abort the run with a cause, and connection failures back off.

All clean-key and signed-in probes must answer 200. The longest gap between
successes must be under 60 seconds. Every cycle also probes Traefik's ping
endpoint and the API directly, and both must always answer 200. Anonymous
page probes from a clean address must all answer 200. Anonymous query and
preview probes use separate quiet addresses, 203.0.113.244 and 203.0.113.243.
Each may answer 429 demo_busy but must have a 200 at least every 60 seconds;
any other answer fails its availability bar. Every control-probe 5xx and every worker
transport error fails. Any 500 or 502 fails, as does any 5xx without
a coded refusal. The API must never become unhealthy. No container may
restart or be OOM-killed. Recovery must take under 60 seconds from the
moment traffic stops, including the drain.

anonymous_query_success_share is the total HTTP 200s divided by attempts
across those two quiet probes only. A probe's 429 lowers the share; flood
workers' preview successes and refusals never enter it. Each probe's own
share is in probe_success_shares and its longest gap is in
probe_longest_success_gap_seconds. This quiet-address share is the measure
for the 50% bar and the reservation decision.

Earlier flood evidence used query probes only. The 92ee844d smoke instead
included flood-worker previews and reported 6.306306%; that measures a
different population and must not decide the quiet-address bar.

Storage passes only when the final ten-minute straight-line fit of app
database bytes minus audit and query evidence grows less than 1 MiB per
minute, with execution rows increasing in that window and result tables
below 512 MiB throughout. Minute samples and the raw fit stay in the JSON
artifact. A stalled flood cannot satisfy the storage bar.

Traffic includes slow headers, slow bodies through Traefik, health, auth
documents, sign-in POSTs, previews, four-item MCP batches and admitted MCP
data calls, alongside pages, catalog, search, queries, CSVs and junk credentials.
Completed query calls use well-formed routes and JSON; slow clients stall
incomplete bodies separately. Completed malformed queries and their
recognition are outside this measurement.

The driver prints every bar, including failures and insufficient duration.
A 120-second run with 500 workers exercises the harness but cannot establish
the full-run duration or storage bars. No further flood is authorized in
the implementation round after measurement; a maintainer schedules the quiet run.

Completed results are in [the evidence](../decisions/evidence/public_demo_flood.md).
The reservation reached 0.583 over 300 seconds and 0.430 over 1800 seconds.
Other stacks on the machine started during the longer run and load was about
12. The decline's cause is not established, and the longer result does not
show the reservation holds 50% for 30 minutes. One quiet 1800-second run is
owed before go-live, with all existing availability and storage bars.

Pool waits are no longer measured: their flood-only API timing and
per-second log were retired. Monitoring does not expose the same client-pool
queued-acquisition count or maximum wait, so there is no replacement metric.
The driver records pool_waits as null and does not require it for
diagnostics_complete; sampling and log collection remain required, including
failure on errors or missing collection results. Every other bar is unchanged.
