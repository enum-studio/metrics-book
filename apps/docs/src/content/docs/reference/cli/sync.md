---
title: Sync published marts
---

`mb sync list --json` lists visible syncs. `mb sync status NAME --json` reads the
latest request, pinned source and safe counts. Unknown counts, pending state and
ambiguity are null remotely, with observed false and a fixed explanation.
The trusted jobs-host runner fills both from the existing uid-1003 observer;
request arguments cannot select that runner.

A person with ops write may queue `mb sync run NAME --json`, selecting the served
generation once, or `--source-run-id UUID` for a retained publish. The caller and
the dedicated sync account must both qualify. Production agents remain read-only.
Definitions and recipients change through data-owner review in git, including
jobs/, pipelines/, classification and all CODEOWNERS locations.

`mb sync run NAME --dry-run --json` queues an authorized counts-only preview.
It returns exact rows, serialized bytes, field mappings, types and callback
sizes through status when complete. It sends zero destination requests, reads no
destination credential, changes no live dlt state and reserves no delivery quota.
Remote `--preview-rows` must be zero. Bounded row previews belong only to a trusted
local development/test runner attached directly to the authorized caller's terminal.
No request can claim to be that runner.

`mb sync run NAME --resume FAILED_RUN_ID --json` pins the failed invocation's exact
source and retained package, including with `--dry-run`. Lost or changed pending
work refuses. There is no force flag or silent reset. A person can instead use
`mb sync discard NAME --expect FAILED_RUN_ID --json`. Discard cancels delivery but
cannot undo remote writes. Its dry-run returns only the failed run id and bounded
package, delivery-file and byte counts without consuming a grant or recording a
delivery result. Aborted payloads can remain until locked
reconciliation after an audited discard; data owners must accept retention costs.

Delivery is replayable, without an exactly-once guarantee. Recipients must prove
idempotent upserts, including downstream effects. An invocation has hard caps of
512 KiB, 2,000 rows and 32 requests. Replay headroom reserves at least eight
requests at the hard ceiling, or a full largest-callback replay when larger.
Authorization evidence expires within 300 seconds. Resuming requires fresh grants.

On DuckDB and Postgres a sync reads only the eligible marts selected at publish.
After adding a sync, build and publish a new run. On Postgres, publish seals runs
with selected eligible marts and grants the export reader SELECT only on those
marts. A run with no selected eligible marts stays unsealed. Reading it refuses
with `export_not_captured` and says to build and publish a new run.

On DuckDB, a run published before the sync existed refuses with
`export_not_captured` or `export_permissions` and says to publish again. Publish
copies every served mart into supervisor-owned files and seals the generation,
including projects without syncs. Only sync-selected marts receive sync read
grants and recorded fingerprints. All served marts together must fit
`warehouse.settings.export_max_bytes` in `stack.yml` (512 GiB by default).
Publish needs free space for every served mart's size plus 1 GiB on the marts volume.
It refuses while a build step process is still alive.

Syncs are not available on BigQuery or Snowflake, which are in early access,
not yet supported. `mb check` refuses a sync on a warehouse that declares no sync, or has
no declaration, with `sync_warehouse_unsupported`, field `warehouse.type` and the
suggestion to remove the sync from `syncs.yml`.

Every command prints one JSON document with `--json` and never prompts. Exit 0
means done, 1 means refused or an observed failed run, and 2 means incorrect use.
A queued request is accepted work; poll status before treating delivery as done.
An uncertain enqueue must be reconciled before another request is submitted.
