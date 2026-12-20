# Measure the public demo under a flood

On 24 November a 30-minute flood on a Linux test VM kept quiet addresses
answered 83.9% of the time, against the 50% bar and the 0.430 of 7 November.
Every five-minute interval stayed between 0.79 and 0.98. Five other bars
still fail on that VM, for two causes. New flood addresses fill the quiet
reservation for the first 85 seconds. And the API's single Node process,
which every request reaches, refused or not, falls behind under 500
addresses, so the proxy answers 504 and the API misses its own deadlines. The
admission caps cannot fix either. See
[the 24 November reruns](#the-24-november-reruns).

## Method

A maintainer supplied the completed measurements captured by
`stack/e2e/demo_flood.py` on MacBook-Pro.local on 7 November 2026. The table
identifies each source revision, start time and machine run ID. The real
DuckDB ecommerce stack uses its compose memory and CPU limits, 500 workers
and 500 simulated addresses behind a pinned Traefik fixture with no Docker
socket. These are local offered rates, not a measured attack maximum.

This machine reports 10 CPUs and 12.5 GB; the target has 8 GiB, so a quiet
pass here does not prove the server. Other stacks on the machine started
during the 30-minute run; host load was about 12. The artifact's name
`demo-flood-quiet.json` does not establish quiet conditions.

Traffic mixes pages, catalog, search, expensive allowed queries, CSV,
previews, admitted MCP, health, auth routes, sign-in, junk credentials, slow
headers and stalled bodies. Preflight requires a rendered preview to answer
200 before traffic. The quiet query and preview probes use separate clean
addresses. Their combined HTTP 200s divided by attempts form
`anonymous_query_success_share`; flood-worker previews never enter it.
Earlier evidence used query probes only and cannot establish this combined
share. Clean-key, signed-in, anonymous-page, direct-API and proxy-ping
controls remain separate.

The API bounds admission at four active and 20 waiting for two seconds.
Four waiting slots were reserved for addresses with at most 20 requests in
the existing minute counter, adding no capacity or state. Since 23 November
the quiet test reads the last minute from each address's current and previous
windows, two more numbers per counter (see the cause below).
Responses, coded refusal shapes, transport errors, control outcomes,
per-minute memory, restarts, OOM flags, host load, disk, WAL, result tables,
dead tuples and recovery are retained in the raw artifacts under
`.metrics_book/state/`. No missing diagnostic counts as a pass.

Traefik has 256 MiB, no swap, GOMEMLIMIT=200MiB and one CPU. Combined service
caps are 7,840 MiB against the target's 8,192 MiB. Its 15-second read deadline
exceeds the API's ten-second body timeout plus one-second check interval;
slow clients wait 20 seconds. Every slow-body 5xx fails, including 504 at
any elapsed time; 408s, refusals and closed connections are counted separately.
The earlier ten-second proxy deadline raced the API: a measured recheck
returned 25 x 504 and seven x 499 across 32 stalled bodies, while 12-second
and 15-second settings each returned 32 x 408. The temporary 504 exception
is not part of the current bar.

## Completed measurements

| Source | Traffic | Started UTC | Machine run | Artifact |
| --- | ---: | --- | --- | --- |
| `69fdf45c` | 300 s | 2026-11-07T07:35:15.211802Z | `tmph4lkzd46` | `demo-flood-300.json` |
| `2b544c23` | 300 s | 2026-11-07T08:01:47.327910Z | `tmpuhz2spey` | `demo-flood-300-reserved.json` |
| `2b544c23` | 1800 s | 2026-11-07T08:11:35.415971Z | `tmp51y3kn2g` | `demo-flood-quiet.json` |

| Measurement | 300 s without reservation | 300 s with reservation | 1800 s with reservation |
| --- | ---: | ---: | ---: |
| Source | 69fdf45c | 2b544c23 | 2b544c23 |
| Quiet query 200s / attempts | 13 / 71 | 33 / 60 | 131 / 343 |
| Quiet preview 200s / attempts | 17 / 71 | 37 / 60 | 164 / 343 |
| Combined share | 0.211 | 0.583 | 0.430 |
| Answered requests | 247,153 | 172,992 | 903,613 |
| Page p95, ms | 1887.09 | 2813.45 | 3219.78 |
| Allowed query p95, ms | 2876.42 | 4649.47 | 5414.14 |
| Recovery from traffic stop, s | 1.21 | 0.55 | 0.58 |
| App database growth, bytes | 207,323,136 | 219,676,672 | 259,457,024 |
| Peak result tables, bytes | 208,379,904 | 215,089,152 | 223,338,496 |
| Worker transport errors | 0 | 0 | 1 |
| Clean-key 200s | 71 | 60 | 343 |
| Signed-in 200s | 71 | 60 | 343 |
| Query longest success gap, s | 66.293 | 30.023 | 69.470 |
| Preview longest success gap, s | 58.401 | 45.261 | 65.953 |

The five-minute run without reservation recorded 111,558 `demo_busy`
refusals across the run. Its artifact also marks anonymous-query availability
false, with a 66.293-second success gap. The reserved five-minute run has
only `storage_plateau_30m` false, as 300 seconds cannot establish that bar.
Neither five-minute result establishes sustained storage behavior.

The 1800-second run answered 903,613 requests with no 5xx and recovered in
0.58 seconds. All 343 clean-key and all 343 signed-in probes answered 200.
One worker `ConnectTimeout` failed `no_transport_errors`; one proxy-ping
`ConnectTimeout` at 332.602 seconds failed `infrastructure_probes_200`.
Anonymous query and preview availability also failed their 60-second gap
bars. No container restarted, was OOM-killed or made the API unhealthy.
Paid search spend stayed zero, and no VictoriaMetrics label carried a
client address.

| Five-minute interval | Combined quiet-address share |
| --- | ---: |
| 0 to 5 minutes | 0.54 |
| 5 to 10 minutes | 0.46 |
| 10 to 15 minutes | 0.43 |
| 15 to 20 minutes | 0.37 |
| 20 to 25 minutes | 0.41 |
| 25 to 30 minutes | 0.37 |

Other stacks on the machine started during this run. The decline's cause
is not established: this is neither proof of host contention nor proof
that admission alone caused every refusal. It does not show that the
reservation holds 50% over 30 minutes.

Storage passed: the final ten-minute least-squares slope of app database
bytes minus audit and query evidence was 531,856.018 bytes per minute,
about 0.5 MB per minute, below 1 MiB per minute. Eleven fit samples recorded
2,001 additional query-execution rows; peak result tables were 223,338,496
bytes, below 512 MiB. Total app database growth was 259,457,024 bytes.
The raw minute table, filesystem free space, WAL and dead tuples remain in
`demo-flood-quiet.json`; whole-filesystem changes include other stacks on
the machine.

| Container | Peak memory bytes in 1800 s run | Restarts | OOM |
| --- | ---: | ---: | --- |
| alertmanager | 48,444,211 | 0 | no |
| anfra | 1,300,301,348 | 0 | no |
| api | 291,189,555 | 0 | no |
| cerbos | 68,209,868 | 0 | no |
| gatus | 46,137,344 | 0 | no |
| jobs | 85,836,431 | 0 | no |
| node_exporter | 28,112,322 | 0 | no |
| postgres | 502,163,046 | 0 | no |
| postgres_exporter | 26,140,999 | 0 | no |
| restore | 41,062,236 | 0 | no |
| serve_init | 0 | 0 | no |
| victoriametrics | 69,510,103 | 0 | no |
| vmalert | 32,054,968 | 0 | no |
| proxy_fixture | 228,694,425 | 0 | no |

## Storage and credential evidence

The original five-minute runs answered 17,512 and 111,141 requests, at
56.18/s and 366.26/s including drain. Recovery took 0.0616 and 0.1571
seconds. The second included one unexplained 502 whose body was not
recorded. These runs did not establish disk safety: app database growth
was about 3 GB in five minutes, despite a 256 MiB live-result ceiling,
and free space fell about 8 GB.

With 1 MiB per result and CSV, a 64 MiB total live-result ceiling and
heap/TOAST autovacuum, an earlier 1800-second run answered 918,229 requests
at 508.43/s, but failed the then-current flat-storage bar: app growth was
493,166,592 bytes overall and 48,603,136 bytes in the final ten minutes;
result tables grew 33,865,728 bytes in that window. A fixture source-port
failure included 142,453 empty 502s and 24,867 TIME_WAIT sockets. A later
completed run answered 521,972 requests but failed 18 of 240 privileged
probes and had incomplete final diagnostics. Neither is a pass, and their
missing diagnostics do not establish unrelated host load as the cause.
Earlier setup attempts ended dbt build and sample_ecommerce at -9 without
cgroup events; those exits alone do not establish the cause.

The corrected proxy is pinned Traefik, and PostgreSQL wakes autovacuum
every 15 seconds. Anonymous audit and query evidence retain 24 hours;
only anonymous rows may be pruned, including after anonymous access is closed. At the
measured 14.5 MB per ten minutes, the daily job budgets about 2 to 4 GB
across 24 to 48 hours, instead of about 15 GB with seven-day retention.
This is a rate estimate, not a byte ceiling. Below the free disk floor
(default 15%, `MB_DEMO_MIN_FREE_DISK_PERCENT`), anonymous queries remain
refused until an operator frees space or expands the VM disk and filesystem
above it; the next 30-second sample resumes them. This run measured the
default floor; its storage bars do not depend on it.

The largest measured template result was 24,974 bytes and its CSV 21,119
bytes, from customers/retention.html. The heaviest template report,
operations/operations.html, uses 12 queries; its largest result was 2,294
bytes and CSV 1,990 bytes. The real-app 20-address report test preserves
browsing capacity within the 60-query per-address allowance.

The default per-address query allowance is now 180 (pull request 64), so one
Goals load of the sample plan (43 queries) fits four times a minute. The
storage rate and the report test above were measured at 60, and no run has
been made at 180 yet. The owed 1,800-second flood run must use 180.

Real-stack preflight measured 100 requests per junk-credential kind:
malformed API keys, malformed bearers, bad bearer signatures and bad cookie
signatures each cost zero statements; plausible unknown API keys cost one
read each. After 600 failures from an address, 429 costs zero statements.
A valid key at that address shares the temporary failure refusal; a clean
address is unaffected. In the completed 1800-second run the credential
pool recorded 60 queued acquisitions and a 141.524 ms maximum wait; the
data pool recorded no waits. No credential pool was added.

## Cause of the shortfall (23 November 2026)

The reservation let the flood in. Quiet meant at most 20 requests in the
address's own fixed one-minute window, and that window restarts at zero on the
address's first request after it ends. Each of the 500 flood addresses sent
about 60 requests a minute (903,613 answered in 1,800 s), below the 120 cap, so
each looked quiet for its first 20 requests of every window: about a third of
the flood qualified for the four reserved slots. This also fits the decline in
the 30-minute run: the windows start together, so early in each minute the
flood was quiet and later it was not, leaving gaps the probes won. As the
windows drifted apart, part of the flood was quiet at every moment.

The fix estimates the last minute from the current and previous windows, each
weighted by its overlap with the last 60 seconds. A sender at 60 a minute now
estimates about 60 at every moment; a probe at 12 a minute stays quiet. It
still assumes an ended window's requests were spread evenly: a sender that
bunches them at the end of a window can look quiet early in the next, and an
evicted counter starts with no history. No cap,
slot count or wait changes. `stack/e2e/demo_flood.py` now fails the run below
0.5 overall (`anonymous_share_at_least_half`) and in any five-minute interval
(`anonymous_share_half_every_interval`, from `anonymous_share_by_interval`).
This is a code cause with a unit proof; only the quiet run below measures it.

## The 24 November reruns

The harness had stopped running outside pytest; commit d3b617d06 and its
follow-ups restored the documented command. It found one core bug on the way:
a demo that leaves search out could not `mb dev up`.

Both VM runs used 500 workers for 1800 seconds inside the `metrics-book-test`
container on a Linux test VM (12 CPUs, 33.6 GB), with the compose limits
of the real stack. That VM is not the 8 GiB production target.

| Run | Source | Traffic started UTC | Combined share | Five-minute intervals |
| --- | --- | --- | ---: | --- |
| Mac diagnostic, 300 s | `d3b617d06` | 2026-11-24T08:13:55Z | 0.855 | 0.855 |
| VM, shared | `463434081` | 2026-11-24T08:43:29Z | 0.713 | 0.58, 0.86, 0.86, 0.77, 0.80, 0.375 |
| VM, clean | `d12327508` | 2026-11-24T12:40:17Z | 0.839 | 0.78, 0.79, 0.83, 0.98, 0.83, 0.82 |

The shared run is not evidence. A leaked 14-container e2e stack and 18
leaked API test stacks (30 containers) ran beside it, and another project's
hourly chain ran at drive 990 to 1230 seconds. Its last interval fell to 0.375; the clean run's did
not. In the clean run only that hourly chain overlapped, at drive 1270 to
1440 seconds, and no failing bar depends on that window. Both chain windows
come from that project's jobs log on the VM (dbt start to catalog written),
set against each run's traffic start; the flood artifacts do not record them.

The clean run answered 900,100 requests, recovered in 0.45 seconds and passed
the storage plateau. Its failing bars:

- `anonymous_query_available` and `anonymous_preview_available`: the first
  quiet success came at 85 and 89 seconds. 500 new addresses each look quiet
  for their first 20 requests, so they fill the reservation at the start. This
  is the stated limit below: the caps cannot tell a new flood address from a
  new visitor. One more query gap of 66 seconds fell at 295 to 361 seconds.
- `no_unexpected_5xx`: of 476 stalled bodies, 112 got a proxy 504 at the
  proxy's 15-second read deadline; 275 got a 408, 59 a 429 and 30 a 499. The
  Mac run's stalled bodies also ended at 15 to 16 seconds, with no 5xx, so
  the 504s, not the timing, are the failure.
- `slow_connections_closed`: 12 header-slow connections, started at 9, 29 and
  49 seconds, got no 408 within 20 seconds of the API's 5-second header limit.
- `containers_available`: the API turned unhealthy once, about 40 seconds
  into the flood (three failed checks in a row).

Page p95 was 9,808 ms and allowed-query p95 13,253 ms, against 3,220 and
5,414 ms on the Mac on 7 November. The API runs one Node process under
`cpus: 1.0`, and every request reaches it, refused or not. The held
header-slow connections and the failed healthchecks, both at the start, show
it falling behind its own deadlines under 500 addresses. That is an
inference: no artifact measures event-loop lag. A per-address rate limit at the proxy, before Node, is the
candidate fix and is outside this decision.

Artifacts, not committed: `demo-flood-vm-1800-clean.json`,
`demo-flood-vm-1800.json` and `demo-flood-mac-300.json` under
`.metrics_book/state/` in the phase 5 worktree.

## Open before go-live

The 50% share is met on the test VM (above). The availability, 5xx,
slow-connection and container bars are not, for the causes above. A run on
the 8 GiB production target is still owed; Martin schedules it. Rerun from
a checkout with Node 24 on PATH:

```bash
export PATH=/opt/homebrew/opt/node@24/bin:$PATH
uv run python stack/e2e/demo_flood.py --seconds 1800 --workers 500 --output .metrics_book/state/demo-flood-quiet-rerun.json
```

Allow setup and teardown time beyond the 30 minutes of traffic. The
harness owns its container and volume cleanup. The combined quiet query
and preview share must reach 50%; the completed shared-machine run does
not satisfy that requirement. Existing transport, control, availability,
recovery and storage bars still apply. Pool waits are no longer measured
because their flood-only API timing and per-second log were retired; monitoring has no equivalent client-pool queue
count or maximum wait. Pool waits are no longer required for
diagnostics_complete; sampling and log collection remain required and all
other bars are unchanged. No result here establishes an
Internet attack maximum. Cloudflare must absorb volumetric bandwidth
attacks; many fresh addresses can fill the reservation, which remains a
stated limit for Cloudflare and the origin firewall at the Phase 10 deploy.
Completed malformed queries remain outside the measured query mix.
