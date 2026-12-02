# Keep query-result test data on disk

The API test Postgres uses the image's anonymous disk volume at the unchanged
1 GiB limit. The harness's existing `down --volumes` removes it. Production
already uses a disk volume at this limit. Test server settings match production's
defaults: `max_wal_size=1GB`, `work_mem=4MB`, `shared_buffers=128MB` and
`max_connections=100`. The audit pool stays at ten connections and the result
pool stays at four. No API limit or existing assertion changes.

PGDATA on tmpfs charged retained tables, indexes, WAL and temporary query files
against container memory. `work_mem` makes sorts spill, but a spill to tmpfs
still consumes memory. A recheck on 2 November 2026 sampled a 963 MiB
working-set peak and backend signal 9 after earlier runs. The old 615 MiB
comment described neither repeated runs nor this workload.

Results can outlive their test users: `query_result` has no foreign key to
`user`, and the query-memory file's teardown deletes audits and rate counters,
not stored results. Other files, including query-results-store tests, delete
some fixtures, but dead tuples and relation files can remain until vacuum.
Emptying tables before the read would remove retained-data pressure while
leaving tmpfs spills. The measurements below deliberately retain earlier runs'
data and leave cleanup unchanged.

## The production read

Measured on 2 November 2026 at `781c5b32`,
using the pinned Postgres 18 image on Docker Desktop. `df -T` reported ext4 for
`/var/lib/postgresql`. This was a throwaway test server, not a production VM.

After three complete query-memory runs, the database held 567.7 MiB and WAL
held 864 MiB. A separate probe held 64 audit_writer, ten api_rw and three
migrator connections open. One sampler and one result reader made exactly 79
client backends throughout both reads. The reader used the production
`createQueryResultStore`, a four-connection pool, `pageSize=1000` and
`fct_orders_base__order_lines->payload:asc`. It read the existing 1,000-row,
99,019,000-byte result, then its next cursor. Both pages returned 21 rows,
each within the unchanged 2 MiB page budget.

The sampled working-set peak was 296.8 MiB. Raw cgroup `memory.peak` reached
1,024 MiB and `memory.events max` increased by 766 as disk cache was reclaimed.
Both `oom` and `oom_kill` stayed zero. `temp_bytes` increased by 595,839,814
bytes, or 568.2 MiB, across the two reads. Disk-backed spills are reclaimable;
the same files on tmpfs compete directly with backend memory and retained data.
The reported wide-page read did not kill disk-backed Postgres at the production
limit, so this issue makes no production reader change.

The sampler read `memory.current`, `memory.peak`, `memory.events` and
`memory.stat` every 500 ms, alongside `pg_stat_activity`, database size,
relation size, WAL size, temporary bytes and postmaster start time. Working set
means `memory.current - inactive_file`, as in Docker's displayed usage. It is
a sampled peak, not an exact backend RSS maximum. Raw cgroup peak includes
reclaimable cache and was read separately. Logs and the probe scripts are in
`.metrics_book/state/i-2kos/production-disk-fixed79*` and `disk-read.mts` in the
implementing worktree.

This decision needs another measurement if the reader, cell or page limits,
connection limits, `work_mem`, memory limit or storage medium changes. This
single-reader result does not establish a bound for four simultaneous wide
sorts or unrelated production workloads sharing Postgres.

## Repeated-load verification

Three consecutive runs of
`pnpm --filter @metrics-book/api exec vitest run src/rest/query-memory_security_test.ts --hookTimeout=240000`
passed all 32 cases each on one stack without a restart or fixture cleanup.

| Run | Database MiB, start to finish | Sampled peak working set MiB | Duration |
| --- | --- | --- | --- |
| 4 | 567.7 to 748.7 | 338.6 | 63.06 s |
| 5 | 748.7 to 934.5 | 336.3 | 74.80 s |
| 6 | 934.5 to 1,111.1 | 347.4 | 68.27 s |

The sampler observed 77 client backends in each run. All shared container
`f97c809e7159` and postmaster start `2026-11-02T17:43:45.253Z`. No OOM kill
occurred. Runs 1 and 2 also passed; run 3 failed an unchanged one-second
`auditWaiting` poll with 31 cases passing and no OOM kill. The final three-run
sequence kept that assertion unchanged and retained the earlier data.

The subsequent `pnpm --filter @metrics-book/api test --hookTimeout=240000`
passed 1,859 tests in 90 files in 680.30 seconds, with no skips. Its sampled
working-set peak was 414.1 MiB; cache-inclusive cgroup peak was 1,025.3 MiB.
The configured limit remained 1 GiB. It used the same postmaster, and both OOM
counters stayed zero. The Postgres log contained no signal 9 or reinitialization.

## Rule 13 line accounting

Every original security assertion, load size, page read and timeout remains.
The only removed security-test line is the old one-line database import.
The commit message carries the exact old and new lines with their reasons.

| Old line | New lines | Reason |
| --- | --- | --- |
| 37, database import | 37-42 | Preserve both imports and add the checkout container selector and throwaway admin URL. |
| None | 91-93 | Log idle audit connection failures without an uncaught pool error. |
| None | 441-461 | Read only storage and memory metadata from the actual checkout container; parse its shape. |
| None | 462 | Guard the unchanged production memory limit. |
| None | 463 | Refuse a tmpfs overlay even when Compose also reports an old anonymous volume. |
| None | 464-468 | Require disk volume storage. |
| None | 469-475 | Create and release a real idle audit backend; separate the added cases. |
| None | 476-481 | Observe its real termination through the throwaway server's admin connection. |
| None | 482 | Require an observable logged failure; an empty handler fails. |
| None | 483-489 | Prove the pool reconnects and close the probe's admin client. |

Restoring the PGDATA tmpfs mount failed the storage case. Removing the audit
handler failed the logging case. Restoring both fixes passed both cases.

## Stream verified CSV batches

Signed-in CSV downloads stream each verified batch and abort on a refused later batch because whole-file buffering costs too much memory on one VM; revisit if clients cannot detect an aborted stream or earlier verified batches must be withheld (a maintainer, 22 November 2026).
