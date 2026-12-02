# Recover after a database connection drops

The API handles errors from checked-out Postgres clients as well as idle ones.
It refuses failed work and lets pg discard the unusable client on release.
It does not retry a request, extend a deadline or restart the API.

## Evidence on 2026-11-06

The original runtime crashed when `pg_terminate_backend` killed a client during
a catalog read. Node reported an unhandled client `error` event and no probe
recovered within 30 seconds. Holding `catalog_node` locked until the API read
waited made the regression repeatable before changing runtime code.

The production entrypoint now uses `databasePool` for its pools. An `acquire`
listener attaches client error reporting and `release` removes it. The existing
pool handler logs the error. pg still rejects failed statements and removes
unqueryable clients. Its idle error handler remains responsible between leases.
The installed pg 8.23.1 and pg-pool 3.14.0 already provide that removal;
the missing part was an error listener while a client was checked out.
See [pg's pool lifecycle](https://node-postgres.com/apis/pool).
The installed @cerbos/http 0.30.1 uses fetch with the supplied abort signal.
The existing authorizer releases its admission slot in finally.
Neither needs another retry layer.

The following measurements use the API image built from this checkout, real
Postgres 18, real Cerbos 0.57.0 and the live anfra fixture on Docker Desktop.
An anonymous viewer reads `/api/v1/catalog/tree` with one synthetic dataset.
Probes start once a second, including while earlier probes are pending.
Each uses a fresh HTTP socket and no retry. The API is never restarted.
Seconds start when restart, termination or unpause completes. Counts include
503s during the disruption. A paused API cannot answer until it resumes.

| Case | 503s | Seconds until first 200 |
|---|---:|---:|
| Restart Postgres | 0 | 0.77 |
| Restart Cerbos | 0 | 0.78 |
| Terminate the API's Postgres connections | 1 | 0.94 |
| Pause the API for 60 seconds | 0 | 0.13 |
| Pause Postgres for 60 seconds | 58 | 0.21 |

Every measured case recovered within 30 seconds. Responses were 200 or the
existing 503 refusal. Zero sampled 503s does not establish zero interruption.
The test also checks new probes stay successful after recovery and successful
reads have audit evidence. An audit insert can commit before its acknowledgement
is lost during a pause, so a 503 can have an allow row too.

The 18-minute refusal did not reproduce. Unlike Mac sleep, these disruptions
leave the host and Docker VM awake. That incident kept `/api/v1/me` answering,
so the process crash found here does not establish its cause. The measurements
prove recovery for the repeatable faults, not recovery from every host sleep.

Run `pnpm --filter @metrics-book/api exec vitest run src/services/connection-recovery.test.ts`.
It exercises all five cases, including an active connection termination, against
containers owned by the worktree. Local measurements and logs are written under
`.metrics_book/state/connection-recovery/` and are not committed.

Security review found no blocking issue at boundary B2. Credentials, hidden
resource behavior, Cerbos decisions, audit, grants and refusal mapping remain
unchanged. No dependency or image pin changed. No trust boundary moved.

Revisit this decision when pg changes its acquire, release or error lifecycle,
when another pool is added, or when a host-sleep trace shows a different failure.
