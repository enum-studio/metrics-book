# Reserve ten connections for API-key authentication

One API process can open at most 71 Postgres connections, or 75 with syncs
configured. API-key authentication
keeps pg's default of ten connections on its own deadlined pool. Ops pools do
not borrow those connections. Two connections were too few for anonymous junk
key traffic and valid-key checks sharing that credential pool.

| Pool | Maximum connections |
|---|---:|
| Main app and auth adapter | 10 |
| Stored query results | 4 |
| Report preview reads | 2 |
| Audit writer | 10 |
| Token revocation, service counters and catalog reads | 10 |
| Work the project's apps set for people | 3 |
| Anonymous auth route counters | 10 |
| API-key checks and counters | 10 |
| Ops reports | 2 |
| Ops writes | 2 |
| Ops request inspection | 2 |
| Query evidence and metadata | 2 |
| Compiled SQL store | 2 |
| Ops metrics | 2 |
| Total for one API process | 71 |
| Sync admission, review and requests, only with syncs configured | 3 |
| Sync listener, only with syncs configured | 1 |
| Total with syncs configured | 75 |

With max_connections=100 and three superuser-reserved connections, the API uses
71 of 97 ordinary slots, or 75 with syncs. The remaining 26, or 22, are shared
across every database on that server. Issues 23 and 39 add no API pool. The API's
report on its secrets uses the main pool.

App work has a pool of its own because its sets wait on one lock an app. At most 30 calls
wait for its three connections, for two seconds each; the rest are refused with 503.

Each pool keeps an idle connection five minutes (`IDLE_CONNECTION_MS` in
`apps/api/src/services/deadlined-pool.ts`), not pg's default 10 seconds. A
reader's next page after a pause then reuses its audit and database
connections instead of signing in again with scram-sha-256: 55 to 80 ms per
warm page read on a quiet test VM (11 December 2026). The maximum per pool is
unchanged, so the most the API holds is the same; a burst's connections now stay
open up to five minutes after it ends instead of ten seconds.

The audit, rate-limit and main pools also keep connections open however long
they sit idle: as many as the anfra queries the API runs at once
(`ANFRA_QUERIES_IN_FLIGHT`, which `mb sizing` sets from the host, 2 to 6),
never more than the pool's maximum. They are opened when the API starts
(`keepOpen` in the same file). Every query in flight writes audit rows, counts
its rate and reads the app database, so the three pools keep the same number.
The first read after a start, or after a quiet spell past five minutes, then
signs in to none of them: on a quiet test VM a read that reconnected paid 40 to
60 ms more audit time and 16 to 26 ms more database time (11 December 2026).
That is 6 to 18 connections held while the API runs, within the 71 above, so
the maximum is unchanged.

The uid split itself opens no database connection, but its schedule socket has
four handlers that can each open one connection.

| Other concurrent core sessions | Connections |
|---|---:|
| Jobs worker queue and run lock | 1 |
| Schedule socket handlers | 4 |
| Optional schedule observer | 1 |
| Backup snapshot keeper and pg_dump | 2 |
| Restore worker queue and run lock | 1 |
| Jobs report on its secrets, for seconds at start and each hour | 1 |
| Total outside the API for these core paths | 10 |

Restore needs one slot here, for its queue. Its control connection, pg_restore and
cleanup probe log in to the sandbox's own server, which allows eight connections
and keeps three for its admin.

These core paths plus the API can use 81 of 97 ordinary slots (85 with syncs), leaving 16 (12) for
warehouse queries, transforms, project jobs, monitoring and maintenance. This
is an allocation calculation, not a server-wide enforced limit: project code
and external clients can open additional sessions. The API's schema-config pool
is build tooling, not imported by main. Startup migrations use a temporary
connection before steady API service. Other migration commands share the
remaining allowance. Additional replicas must reserve their own connections.
Including the preview pool, the previous two-connection credential pool
made the API total 58. The earlier count of 56 omitted preview connections.

The 2026-11-02 security recheck measured twelve valid-key probes during junk-key
traffic from distinct addresses. At 1000 workers, two credential connections
served nine probes and returned three 500s. At 2500 workers they served two.
Ten connections served all twelve probes at both loads. These are reviewer
measurements on a loaded test host, not a throughput guarantee. Pool exhaustion
answers 503 without database details. Failed credentials remain 401 or 429.

The regression pins ten connections and the two-second acquisition deadline,
holds all four ops pools and two credential connections, then runs 64 junk-key
requests alongside twelve valid-key probes under that deadline. Every probe
must answer 200, every junk key 401, and every checkout in the race must be one
`pool.query`, one statement that returns its connection. On 22 November 2026
a loaded full run answered 11 of 12 probes with 503 within about a second: the
test Postgres, at the default 100 connections, refused new ones while eight
api workers and the CLI and runner suites shared it. The test server now allows
200 (`apps/api/test/compose.yml`); production's budget above is unchanged.
With the 28 CLI-stack api files at eight workers the server peaked at 109
sampled connections and 468 MiB of its 1 GiB limit (23 November 2026). The
test does not reproduce an unheld 2500-worker flood on every host.

This budget stops being right with another API replica, another pool, different
Postgres limits, or more than 16 sessions (12 with syncs) beyond the listed core paths. Review the aggregate
budget before those changes. Increasing pools alone is not an admission-control
strategy; multiple API replicas require an explicit shared connection budget.
