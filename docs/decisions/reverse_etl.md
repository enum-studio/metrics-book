# Send published marts through dlt custom destinations

Date: 2026-11-10. Status: approved by Martin on 10 November 2026.
Decision owner: Martin.
Phase placement is provisional and blocks no existing phase.

Martin approved all three recommendations in the spec:

- Recipient approval: the project's data owner, enforced by CODEOWNERS and verified required code-owner review.
- Delivery: send directly from jobs with Postgres authorization grants, an insert-only result role and a guarded Python sender.
- First-version scope: idempotent PUT/PATCH to one public HTTPS origin; 32 KiB requests, 64 KiB responses, 5 seconds per request, 32 requests with retry headroom and 512 KiB per invocation, concurrency one, 600 seconds total.

The recheck refinements stay within these approved choices. The initial payload
cap is tightened below the approved 1 MiB maximum. Component contracts are
implemented. issue 16 owns activation and the end-to-end proofs carried to it;
issue 17 owns the combined integration proof.

Use dlt 1.31.0's `@dlt.destination` for bounded full upserts from published
marts. dlt owns batches, load files, checkpoints and retries. Metrics Book
owns access, audit, transport limits and job records. The
[dated design](../specs/2026-11-10-reverse-etl.md) gives the eight recommendations,
their rejected options, source links and acceptance criteria.

The approved choices are:

- Optional `syncs.yml` in project format 1, checked through the project loader.
  Existing projects without syncs keep their behavior and need no migration.
  Enabled syncs require effective project data-owner CODEOWNERS coverage of
  `syncs.yml`, `access/`, `secrets.yml` and `stack.yml`, plus protection of
  CODEOWNERS itself.
  Cover `transform/`, `semantic/`, `jobs/` and `pipelines/` too. Check all three
  GitHub CODEOWNERS locations, `.github/`, root and `docs/`, using the first
  existing file in that order and protecting against higher-priority shadowing.
  Read-only `mb verify` must confirm branch protection requires code-owner
  review before deployment. A first enabling PR cannot establish its own
  unreviewed approval gate. The project's data owner approves its recipients;
  Martin approves this core design, not other organisations' exports.
- One immutable published generation, read through `Warehouse`, with explicit
  mart columns that are semantic fields of queryable datasets. Classification
  comes from model/column `meta`, including `pii`, not `syncs.yml`. A bounded
  read grant also covers retention against prune. B5 gains a second reader
  outside anfra; Postgres requires `warehouse_export_reader`, and DuckDB grants
  uid 1003 read-only published-input ACLs without build-group access. An owner-login
  fallback is refused without a separate reviewed exception. Cloud support
  waits for its warehouse modules and real contract tests.
- A dedicated service account per sync, resolved by the API from deployed git.
  The API sync service uses Cerbos and atomically commits `audit_event` and
  grants through Postgres. Jobs checks a fresh single-use grant before every
  outbound request and writes result events through an insert-only role.
  No jobs-to-api network or row-bearing control message is introduced.
- Enforce review in the API: no read/preview/send grant without current
  deployment-verification evidence for the exact SHA and checked digests.
  A trusted API verifier writes that authorization record at startup and refresh;
  jobs cannot write it. Its repository-scoped read token requires GitHub
  `Administration: read`, plus contents/pull-request reads. `mb verify` remains
  read-only. Evidence expires within 300 seconds and refreshes every 60 seconds;
  a failed refresh invalidates evidence and unconsumed grants. A proved refresh
  waits up to two seconds for the sync lock or a review read; a recorded
  invalidation lets the next refresh restore evidence, and only one that cannot
  be recorded stops admission until restart.
- Use Postgres `LISTEN/NOTIFY`, a 250 ms recovery scan, one accepted request
  slot with no backlog, at most four requests/second and 16 KiB of metadata.
  Budget 1,000 ms for Cerbos and 500 ms for the commit within the two-second
  admission deadline; late/busy work refuses. Verify under 512 MB/one CPU.
- A core Python sender in jobs, modeled on the API's public-address `vet()`
  and protected by its own security tests. B7 gains direct delivery; B6's API
  fetch and metadata-only embedding controls remain true. Allow only proven
  idempotent PUT/PATCH upserts to one reviewed public HTTPS origin.
  Share one address fixture between both languages: IPv6 only `2000::/3`
  minus refused ranges, with `64:ff9b::/96` judged by its embedded IPv4.
  Python `is_global` is not a replacement for this contract.
- Destination credentials are `used_by: [jobs]`, scoped to that sync's `sync`
  step kind. No destination credential reaches API, other syncs or source
  steps. Credentials never enter delivery files, logs or run records.
- A separate worker lane runs sync jobs after recorded live publishes,
  without the build lock. Failures never fail or delay publish. dlt checkpoints
  give replay, not exactly once; non-idempotent destinations are refused.
  Core-only sync children use non-dumpable uid/gid 1003 and private 0700 state
  under ancestors uid 1000 or 1002 cannot rename. The build lane stays uid 1000;
  Phase 8's existing renderer remains uid/gid 1002 with its existing controls.
  Each lane's unprivileged, capability-free reaper may broadcast only as that
  uid inside the container: build reaps 1000 and renderer 1002, sync reaps 1003,
  actions reap the sender 1005 and the handler 1004.
  Privileged container-wide broadcasts and automatic
  whole-container restart are forbidden for lane cleanup; the other lanes stay
  alive. Failure to prove cleanup stops only that lane and alerts.
- `mb sync` offers JSON results and an authorized dry run with exact counts
  and request shape. Row previews use a trusted local development/test runner;
  remote previews contain no values and send no rows through API. Help and
  the managed project instructions explain review and recovery.
- Git-declared quotas bound volume and frequency. The existing
  `metrics_book_job_exit_failed` alert covers unresolved sync failures;
  deadline observations also detect a dead dispatcher.
- `has_pending_data` is the pending-load authority; explicit resume obtains
  fresh grants and explicit discard calls `abort_packages()`. There is no
  separate pause, coalescing or payload-expiry record. Discard cancels delivery
  and erases aborted packages in the next locked session after its run passed.
  Preflight refusals delete their aborted package before returning. Enable
  successful-job cleanup and count all dlt
  storage against the cap. The data owner accepts that retention cost;
  separately reviewed local-state retirement uses dlt's public API only after
  pending work is resolved. Postgres adds only grants, authorization and quotas
  beyond existing job/run/audit records. Verification evidence is authorization
  state, not a delivery checkpoint. Rebuild possible ambiguity, pending status
  and monitoring projections from dlt and existing run records on every read;
  there is no separately authoritative ambiguous flag or durable projection.
  dlt 1.31.0 has no pipeline-level API to remove loaded or aborted packages,
  so the runner calls `PackageStorage.delete_package` under the sync lock.
  It deletes preflight aborts immediately and passed discards on reconciliation;
  other completed packages follow the newest-eight and passed-fact age rules,
  excluding pending or failed loaded jobs. This stops being right when dlt
  adds a pipeline-level removal API.
- Start with 256 KiB and 16 requests per invocation; hard caps are 512 KiB and
  32 requests at concurrency one. Requests have a five-second total deadline
  and a 32 KiB body cap; responses have a 64 KiB cap. The 600-second job cap
  includes preflight, authorization and audit. Joint preflight limits and
  measured acceptance replace the unworkable 64 MiB ceiling.
  Preflight reserves at least four/eight requests at default/hard ceilings,
  or a full replay of the largest callback if larger. Read grants/leases are
  90/150 seconds against 60/120-second preflight, with a final validity recheck.

Rule 5 now states the spec's guarantee: Cerbos and API audit
precede warehouse reads and sends, and grants authorize the isolated sync path
outside anfra. Core/runner/stack rules, `docs/security/agents.md`,
`.semgrep/README.md` and explicit core CODEOWNERS cover sender, reader,
grant/verification migrations, shared fixture and identity/cleanup code.
Issue 14 owns managed project instructions. Operative B4/B5/B7 sections carry
the component contracts and pending activation. Project jobs that retain trusted worker privileges
remain a reason for required data-owner review, not a claimed sandbox boundary.

Reject a new sync engine, arbitrary project sinks, direct vendor SDK sockets,
export inside the chain, and unreviewed private-host exceptions. Keep an API
relay as a rejected option for Martin: it broadens the existing renderer/API
transport into a row-bearing export path, adds buffering and load to the API's
512 MB/one CPU budget, and moves credential custody without containing a
compromised jobs process. Sync must not repurpose `report_preview` or add a
jobs-to-api connection. A separate relay listener would need another design.

The installed callback wrapper treats `TerminalException` subclasses and
`AssertionError` as terminal; other ordinary exceptions, including a bare
`ValueError`, are retryable. Terminal failure stops an invocation but may leave
pending data. The fifth-retry threshold is periodic, not a lifetime cap.
Any retained pending work requires explicit resume or discard after an
invocation fails; dlt, not a Postgres pause flag, records that condition.

This choice stops being right if volumes exceed the bounded full-upsert model,
a required recipient lacks replay-safe writes, private networking is required,
or direct delivery cannot meet the measured resource budget. Revisit the design
then, rather than adding a second checkpoint engine or bypassing the sender.

This record enables no runtime, real destination or credential.
Implementation must match the approved design and pass a security review of
the moved boundaries in [the threat model](../security/threat_model.md).

The host-read credential is a fine-grained personal access token, not a GitHub
App installation token. Limit it to the one repository and the three read
permissions above. Revisit this narrowing if GitHub changes these permissions,
or if the API can no longer receive a repository-scoped token with only those
reads.

## The review proof is anchored in history

Decided by a maintainer on 15 November 2026 after
security review finding M4. A proof of the last merge alone trusts
whatever CODEOWNERS its base holds. Two histories pass it: a delegation of
`jobs/` that the delegate then uses and a revert hides, and a push made while
an admin had protection off.

The verifier now walks first parents from the deployed SHA back to an
`activation_sha`. A person records that SHA in the deployment's operator
configuration, never in the tree being verified. Issue 16 loads it;
until then it is an injected field of the review deployment. A missing or
malformed value refuses before any host request.

- Every merge on the walk passes the full per-merge proof: one merged pull
  request, every base owner approving the exact head, coverage, regular files
  on guarded paths.
- The reviewed head commit's tree must equal the merge commit's tree. Branch
  protection must require up-to-date heads (`required_status_checks.strict`),
  so an honest GitHub merge has its head's tree and an admin-pushed merge with
  another tree refuses.
- The effective CODEOWNERS bytes must be identical on every commit of the walk.
  A delegation, its revert and any change of owners break the chain.
- A commit without exactly two parents breaks the chain. This catches a direct
  push, a squash merge and the root.
- The activation must be a strict first-parent ancestor of the tip. The tip is
  always a reviewed merge. A commit reached only through a second parent is
  never accepted.
- A broken chain refuses until a person records a new activation at a commit
  they have checked.

Issue 16 records an activation by these rules:
- It is a lowercase 40-hex SHA of a first-parent ancestor of the deployed tip,
  never the tip itself. An activation equal to the tip refuses.
- The person who records it vouches for that commit's whole tree. The walk
  proves only the merges after it.
- To resume exports at once after the six-merge bound or a broken chain, check
  the deployed merge's first parent and record it. The walk is then one merge.
  A tip that is not itself a reviewed merge still refuses until one lands.

The walk proves at most six merges (`MAX_REVIEWED_MERGES`) and refuses beyond
them. A cold walk costs 11 fixed GETs, one permission read per owner, and 9 GETs
per merge. Six merges with three owners is 68 GETs per refresh, 4,080 an hour at
one refresh a minute. Each response stays under the 8 MiB review cap, and a
refresh reads at most seven trees.

Commits, trees and contents at a commit SHA never change, so the verifier keeps
them across refreshes, up to 16 Mi characters of JSON, oldest out first. The
tip, protection, rulesets, pull requests, reviews and permissions are read
fresh on every refresh. A warm refresh costs 6 GETs, one per owner and 3 per
merge: 27 for six merges and three owners, 1,620 an hour. A new merge adds six
reads once. A restart, or a working set larger than the bound, costs the cold
68 again.

GitHub's 5,000 GETs an hour for a personal access token are per user: every
token, `gh` session and script of that account draws on them. The token must
belong to a dedicated machine account that runs one verifier and nothing else.
A second verifier on the same account, such as staging or a demo, would need
8,160 an hour cold; GitHub then answers 403 and exports pause.

The cost: after six merges, or after any CODEOWNERS change, exports pause until
a person records a new activation. After a CODEOWNERS change the new activation
is the merge that changed it, and exports resume at the next reviewed merge.

This stops being right if a project merges more than six pull requests between
activations as a matter of course. Revisit it then: anchor on earlier
`sync_verification` evidence. Do not raise the
bound past the rate limit. It also stops being right if GitHub's rate limit for
the token changes, or if exports need to survive CODEOWNERS changes without a
person.

## Who asked, and where classification comes from

Decided 15 November 2026, within the approved design.

A manual or preview sync proves its caller only through `sync_caller`
(migration 0040). The API inserts the job request and its caller in one call,
`sync_enqueue_manual`, with the caller's connection (session, OAuth, API key or
key pair id, never a secret) and address. Jobs cannot insert, bind or read it.
Before any manual or preview grant the API finds the one unexpired caller of the
request's invocation, sync, source and operation, revalidates its credential and
current roles as a download link does, asks Cerbos, binds the caller to that
invocation once and audits the caller's decision. Missing, expired, rebound or
revoked callers refuse as `sync.caller_unverified`. `requested_by` stays display
text. Scheduled requests need no caller: the API requires the deployed
`after_publish` declaration and the newest non-benchmark publish with no later
rollback, whatever the runner asked. `sync_decide` refuses the same stale
source itself; the trigger lives only in the catalog, so the API alone checks
it.

`sync_caller.selection` records how the caller chose the publish. `served`
grants only while the source run is still the served generation; after a newer
publish or a rollback it refuses `sync.snapshot_unavailable`. `named` grants for
a passed non-benchmark publish the caller named, even one later rolled back.
The API cannot see retention, so the warehouse reader enforces it: a publish
whose files or schema are gone fails closed in jobs with the same code.

Discard and retained preview use the same path. A discard is a
fourth operation with zero counts, for a person's caller only. Cerbos decides
it with ops `discard`, admin only like `rollback`, because it drops pending
deliveries; run and resume keep ops `queue`. `sync_decide` refuses a discard
grant without a bound discard caller or for a scheduled invocation, and grants
nothing but discard to such a caller. A discard grant reads and sends nothing:
release and send consumption refuse it, and `sync_consume` refuses it with
`Sync busy` while a delivery of the same sync is in flight. A preview job
request may name `failed_run_id`, as resume and discard do. `sync_decide`
refuses unless it names a failed sync run of the same sync. The jobs
container binds that run's dlt package and never substitutes a fresh extraction.

Classification and field mappings come from `catalog/syncs.json` in the api
image, root-owned. `python -m metrics_book.sync_catalog` writes it with the
reader `mb check` uses, from the manifest `dbt parse` wrote for the deployed
commit. It carries the definition digest of the files it read, from
`definition_digest.py`, which one shared fixture pins to the API's
`definitionDigest()`. Both use the shipped `definition_paths.json` list, copied
to the API by `sync_assets.py`. It covers `syncs.yml`, `secrets.yml`, `stack.yml`,
`access/`, `transform/`, `semantic/`, `jobs/` and `pipelines/`, and the page
definitions: `shell.yml`, `pages/`, `blocks/`, `actions/`, `records/`,
`connections/` and `alerts/`. The api's CODEOWNERS coverage and `mb check` read
the same list, so each of them needs a review owner. `apps/` and `handlers/` need
one only in a commit that holds them ([apps](apps.md)). A commit that changes only
a page definition changes the digest, so a grant issued before it is refused
with one `definition_digest` refusal; a person asks again after the upgrade.
That is acceptable before the first release. The digest includes a tracked
`transform/package-lock.yml`: its resolved packages are reviewed inputs.
Within `semantic/`, the digest and the jobs image use the same explicit file
allow-list. Notes, golden queries and development scripts are outside it.
The pre-release change requires fresh sync review evidence for development projects.
For every dbt project, every resolved entry, including transitive dependencies, must use
`git` and a lowercase full 40-character commit SHA in `revision`.
Otherwise the offline and build gates refuse `sync.package_contents_unpinned`.
For a sync image built through `mb build`, every installed dbt package is a
Git commit named by a full SHA-1 in a lock covered by the reviewed digest.
Changing a package's files needs a lock change and fresh review. Known package
versions also match the core pin table. A SHA does not prove that a commit is
safe. For unknown packages, it does not prove that the commit belongs to that
repository's history. Packages outside the table stay a human review.
`mb init` and template edits write known Git pins while keeping Hub declarations.
`mb packages lock` regenerates known pins and retains directly declared reviewed
unknown pins. It refuses retained dependencies that need an explicit declaration.
Managed project checks retain lexical paths, reject links, require a current lock and
never rewrite it. The harness reinstalls managed package checkouts in temporary
state and verifies them before replacing generated packages. Declaration readers
count only files with a packages key; empty documents are empty mappings.
The package build stage refuses any lock change from dbt-core 1.12.6.
It checks installed folders, project names and HEADs against the lock before
deleting Git metadata. Git comes from a signed fixed Debian snapshot and stays
in the package build stage. Private Git credentials are unsupported.
Repository URLs must use canonical HTTPS syntax and dotted DNS names, excluding
a named list of special use suffixes and wildcard DNS services. This syntax
check does not prove that a host is publicly reachable. Package symlinks and lock subdirectories are refused. The build checks the complete declared dependency
closure and rejects unrelated entries.
Updating declarations or using `dbt deps --upgrade` needs another pin review.
The whole `stack.yml` is covered because its warehouse type and settings select
the sync's data source. Hashing its bytes keeps both digests identical without
a second YAML interpretation or a field allowlist that could miss future source
settings. Unrelated stack edits also require fresh review evidence; this is the
cost of keeping the review bound to the complete configuration.
Both sides exclude `transform/target/`, `transform/dbt_packages/`,
`transform/logs/` and `semantic/.anfra/`, plus any `__pycache__`, `.DS_Store`
or `.git` component, any component starting with `.env` and any component
ending with `.key`. The jobs build context ignores these same paths.
The API refuses a catalog for another SHA or digest at
start. Per request it
refuses `sync.mapping_invalid` when a column lacks exactly one field in every
dataset of its mart or a dataset is unknown, and `sync.classification_invalid`
when a restricted dataset carries an unrestricted field.

Rejected sources:

- The saved build bundle in jobs' storage. Jobs writes both the bundle and the
  `artifact_sha256` recorded for it, so a compromised jobs could rewrite
  `pii: true` and its digest together.
- The bundle checked by the API against the recorded publish. The api mounts
  neither the build nor the marts volume, and the recorded digest is jobs'
  own claim, so the check proves agreement with jobs, not integrity.

The grant still binds the recorded `artifact_sha256`: it selects which saved
bundle the reader authenticates, and cannot change the fields, account, origin
or classification the API decided. A compromised jobs keeps the read power of
the export reader, as the spec accepts.

Issue 16 owns the image: build the project's jobs image first, run the
catalog writer in an api image stage from it, and copy `syncs.yml` into the jobs
image. The manual sync route calls `enqueueManualSync` from its authenticated route.
Its list/status/run/discard adapters and migration 0041 include discard dry run:
authorize without grant consumption, delivery quota or retained-payload changes.
Remote status returns no private pending/ambiguity observation. Host observation,
startup wiring and carried API review follow-ups remain with 16. See the spec's
"Approval and implementation work" for component sources and real-service tests.

Revocation before consumption stops a send. A request already consumed stays in
flight for at most its 10-second grant and 5-second HTTP deadline.

The admission tests run in process against real Postgres and Cerbos: 16 ms by
NOTIFY, 249 ms through a lost NOTIFY, 251 ms with a dead listener, 14 ms beside
two busy threads. The required 512 MB/one CPU container measurement is owned
by issue 16.

This stops being right if `meta` can differ between build-time parse and a
job's build at the same SHA (environment-dependent `meta`, or dbt or package
versions resolved differently), or if exports from an older SHA are needed.

## Declared connection actions

The Pages action lane also uses the guarded sender. Its operation comes from
one deployed HTTP connection allow entry, with an exact POST, PUT or PATCH
method, origin and path. Declared path fields are encoded as scalar values.
One TOKEN becomes a Bearer authorization header; one API_KEY becomes X-API-Key.
An API-issued single-use grant binds the canonical JSON body and a digest of
origin, method, path and credential name. A changed declaration consumes the
queued grant and records `connection_changed` without sending. The existing
five-second, 32 KiB request and 64 KiB response bounds apply. Actions send once,
with no retry, through the same isolated sender as syncs, in a lane of their own:
uid 1005, a handler as uid 1004, and the lock `metrics_book.action_lane`. Only
that action's declared credential reaches its child.

Two limits hold for each caller, both constants, because a project has no reason
to change them:

- **120 calls a minute** to any declared action, dry runs included. A save on the
  Targets screen is two calls, the review and the save, and `mb budgets set` is
  one, each with up to 400 targets. A call counts once whatever it holds, so the
  limit never depends on how many targets are saved. `mb` takes over half a second
  to start, so a backfill that runs it for one metric after another in a loop
  stays under two calls a second.
- **20 sends waiting.** One lane sends for everyone and gives a send 15 seconds at
  most, so a full 20 are five minutes of sending, half the ten minutes another
  caller's send may wait. Syncs and notifications have a lane of their own. A handler
  may take the time its action allows, so behind one the wait can still pass ten
  minutes. A send whose handler waits to look again counts until it ends, or one
  caller could fill the lane. The database counts them, since sends arrive
  together.

A person's send leaves only while they are not suspended, still hold every role
they queued it with, have the same row attributes, and have not ended the
sign-in they asked with: by signing out everywhere, a new password or a revoked
`mb`. A service account's leaves only while the key it asked with is not
revoked. The database checks that when the lane takes the send, so none of these
needs to cancel anything. Every take asks it: the first, the one after a release
(an action with a policy, or a field of type `row` or with `within` or
`options_from`) and the one after each wait of a
handler. Continue asks it of the send it goes on from. Any change of an attribute
counts, a higher number and a longer list too: what a person holds then is not
what the send was decided with, and they can press again. This stops being right
when a project queues sends in bulk, or when more than one lane sends actions.

Delivery activation is explicit operator work. `mb secrets provision
--enable-delivery` prepares the reviewed project's role credentials and a
names-only override; it does not contact Postgres. A separate person-invoked
operator script enables the selected logins only after checking their restricted
attributes, settings, memberships and ownership. Action and notification
projects need only the grant consumer. Result writers require syncs; export
readers require Postgres syncs. Default HBA and roles remain inert, and health
replay cannot undo an operator's NOLOGIN stop. This stops being right if delivery
needs another database identity or an additional outbound transport; review that
boundary before extending the role selection. Security review of this opt-in
workflow remains required before deployment.

### A read, and an action with no row

Added on 23 December 2026. The method may also be GET, which like DELETE is sent without
a body. An action with `does: read` reaches only an operation that reads: a GET, or a POST
whose allow entry says `reads: true`. The lane decides that from the deployed action file
right before the call. An action the files no longer declare sends nothing and
records `connection_changed`; a call its file does not allow records `request_refused`.
A lost answer to an action with `does: read` is `destination_unavailable`, since a repeat
cannot write twice. To any other action it is `sender_failed`, also over a GET. So is every
other answer that is neither a 2xx nor a 4xx, and one that is too large to read.

**No upgrade step for deletes.** The spec asks `mb upgrade` to handle a DELETE action with
`confirm: false`. `mb check` has refused every DELETE action without `confirm: true` since the
release that added DELETE, 0.5.19, so no project that passes its checks has one. Two things
are new: `confirm: false` has a code of its own, `actions.delete_unconfirmed`, and the build
writes `confirm: true` for every delete, whatever the file says. Were a step wanted for a
project that skips its checks, its rule is: in each `actions/*.yml` whose target operation is
a DELETE, set `confirm: true`. Its words: "actions/<name>.yml deletes at <connection>, so it
now asks the person first."

An action with a handler calls several operations, so it has one reason for the whole run
and a record of each call ([Calling outside APIs from an action](connections.md)).

This stops being right when an operation that reads can use another method than GET or
POST.

## Policy tags: a sync sends a tagged column masked unless it unmasks the tag

Decided by a maintainer on 29 November 2026 for policy tags task 4B, from
decision 5 of the
[column policy tags spec](../specs/2026-11-28-column-policy-tags-and-masking.md).

- **Where tags come from.** `metrics_book.sync_catalog` records every field's
  `policy_tags` in the root-owned `catalog/syncs.json`, with each carried tag's
  mask and round step from `access/policy_tags.yml`. A field takes the tags its
  column's YAML declares, the same tags the runner's catalog publishes, plus
  the AML dimension's `policy:` tags. Nothing is inherited (spec decision 1,
  explicit tags, 29 November 2026): `mb check` refuses a column whose lineage
  reaches a tag it does not declare, failing closed where it cannot trace.
  The API never reads tags from `catalog_node`, which the jobs lane writes.
- **Primary keys.** The destination upserts on the key, so a key column is
  sent only in the clear. `mb check`, `syncTagPlan` and the sender each refuse
  a key carrying a tag the sync does not unmask (`sync.key_masked`).
- **The format.** A sync takes `unmask: [<tag>]`. `mb check` refuses an
  undeclared tag (`sync.unmask_undeclared`), a tag no column of the sync
  carries (`sync.unmask_unused`), and a column whose tag is `deny` or does not
  fit it unless that tag is under `unmask` (`sync.field_denied`). A sync without
  `unmask` still passes; its tagged columns are now sent masked.
- **The decision.** The API asks Cerbos `policy_tag` `unmask` for the sync's
  service account, through `decideTags`, only for the tags under `unmask`. Any
  other tag is masked without asking. A refused `unmask` refuses the whole sync
  with `sync.unmask_refused`: the declaration passed review, so failing to
  unmask is an error, not a silent mask. The pii and restricted grant
  requirement is unchanged. The sync's `sync_decision` audit row keeps
  `{unmasked, masked}` in `after`, as every data request does.
- **The refusal reaches the caller.** A refused sync's row also keeps
  `refusal: {code, field, value}` for `sync.unmask_refused` (field
  `syncs.<name>.unmask`, value the refused tags), `sync.field_denied` and
  `sync.key_masked`. `sync_decide` accepts only those codes and bounded
  strings, never on a grant. Jobs reads it back by the admitted request id
  through the security definer `sync_refusal`, granted to
  `sync_grant_consumer`, and the run fails with that code, field, value and
  the code's suggestion instead of `sync.unavailable`. `mb sync` shows it.
- **The grant.** Migration 0093 adds `sync_grant.masks`: column to
  `{mask, round_step}`, the strictest mask of the column's masked tags. A column
  it does not name is sent in the clear. `sync_masks_valid` refuses `deny`, an
  unknown mask, a column outside the grant's fields and a malformed round step.
  Only `sync_decide` writes it. `sync_consume` requires a send grant's masks to
  equal its invocation's read grant's, as it does for fields and limits.
- **The sender.** The sync worker reads the masks from `sync_poll` and masks
  every row before it is formatted, kept by dlt or sent. The masks give exactly
  what the API's `maskCell` gives; one vector file,
  `stack/tests/fixtures/sync_masking_vectors.json`, drives a TypeScript and a
  Python test. A retained package was masked when it was packaged; the masks of
  one definition digest are the same on every grant, because a refused
  `unmask` refuses the sync, so a resume sends what the original run masked.
- **Keyed masks.** `sha256` and `sha256_number` use the sync's own
  `SYNC_MASKING_KEY` through HKDF-SHA256 with the label
  `"metrics-book sync masking"`. Jobs never holds `AUTH_SECRET`. The key is a
  core secret, `used_by: [jobs]`, at least 32 characters, routed only to the
  sync child and popped in `take_credentials`. A sync's hashes are stable across
  its runs while the key is, and differ from the API's query hashes, so a synced
  hash does not join to a hash from a query answer. A grant with a keyed mask
  and no key refuses `sync.masking_key_missing` before the lease is consumed or
  any row is read.
- **Text for `last4`.** The sender reads the value as the sync sends it:
  decimals in plain notation, dates and timestamps in ISO 8601 with their
  offset. A timestamp's `last4` can therefore differ from a query answer's for
  the same instant; the vectors pin the shared cases.

This stops being right if one exact column lineage becomes available to every
reader, so tags could be resolved at runtime instead of written in git.
