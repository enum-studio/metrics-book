# Operate from recorded evidence

Use `mb ops` to inspect a deployment through its API without SSH or prompts.
Read `mb ops <leaf> --help` for that command's arguments, options and refusal
codes. Those command references are authoritative.

| Reference | Use |
|---|---|
| `mb ops top --help` | Rank recorded work by wall time, CPU or memory. |
| `mb ops run --help` | Inspect one run's resources, models and baselines. |
| `mb ops queries --help` | Read query latency and permitted slow SQL evidence. |
| `mb ops diff --help` | Compare a deployed SHA with its previous successful deployment. |
| `mb ops doctor --help` | Check health, disk observations and schedule evidence. |
| `mb ops check --help` | Check the reviewed performance budgets. |
| `mb ops usage --help` | Read CPU, memory, disk projection and query usage series. |
| `mb ops audit --help` | Read audit evidence as an administrator person. |
| `mb ops explain --help` | Queue a plan for a saved query or model, never caller SQL. |
| `mb ops disk --help` | Queue warehouse storage measurements. |
| `mb ops bench --help` | Queue an isolated sample benchmark. |
| `mb ops rollback --help` | Inspect the confirmed run, then explicitly name the run to undo. |
| `mb ops restore-test --help` | Queue a backup restore into the sandbox only. |
| `mb ops refresh --help` | Start a run of the whole chain now, with what it needs confirmed. |
| `mb ops refresh-status --help` | Read the newest run of the whole chain. |
| `mb ops request --help` | Inspect a queued request's actual worker outcome. |

Put `--url` and `--json` after the leaf, for example
`mb ops doctor --url https://metrics.example.com --json`.
Environment credentials are bound to `MB_URL`; a leaf's `--url` does not rebind
them. Remote commands use the fixed Phase 6 client and its packaged contract.
Human output escapes remote text with `remote/display.py`'s `cell()`.

JSON stdout is one Result. Exit 0 means the requested action finished, 1 means
a refusal or failed check, and 2 means misuse. Refusals carry `code`, `field`,
`value`, `rule` and `suggestion`. Remote API codes remain in `api_error`;
local codes include `ops.pending`, `ops.request_failed`, `ops.check_failed`,
`ops.write_uncertain`, `ops.expected_run_required`,
`ops.confirmation_required` and `ops.write_required`.

An enqueue with `--wait 0` finishes the submission and reports acceptance.
`queued` and `running` never mean the job completed. A passed job needs its
persisted result; failed and skipped jobs are refusals. Waiting past the deadline
returns `ops.pending`. Inspect with
`mb ops request <id> --watch --url <origin> --json`.
Keep `job_request_id` and `origin`; `http_request_id` identifies the HTTP call.
An uncertain POST may have committed. Never resubmit it, even after a 404.
Follow the refusal's inspection command or ask an administrator for audit evidence.

Enqueue leaves support offline `--dry-run`. A preview changes no file or
credential, sends no request, and reports `authorization_checked: false`.
It does not establish permission. Rollback previews require an expectation.
All enqueues require a person. Bench, rollback and manual restore-test also
require `ops/rollback`. A CLI bearer needs an explicit, one-hour `ops:write`
device grant, requested with `mb login --scopes ops:write --url <origin>`.
It has no refresh token. Service accounts may inspect authorized evidence but
cannot queue a job. Agents never queue production work, except a run of the whole
chain when a person tells them to: `mb ops refresh`, which needs `ops/run`.

`mb ops refresh` reads `mb ops refresh-status` first. What a start needs confirmed,
a planned run it takes the place of or a served rollback it publishes over, is
refused with `ops.confirmation_required` and the exact command, and spends no
grant. Show the person that refusal and let them decide. A start spends the grant,
checks alert rules and starts the syncs that follow a publish. After
`ops.write_uncertain` read `mb ops refresh-status`; never start another blindly.
Its `--dry-run` makes that one read and sends no start.

Rollback without an expectation reads the confirmed serving run and refuses
without submitting. A person inspects it before using `--expect <run_id>`.
Do not automatically replace that expectation or retry an uncertain rollback.
The worker compares against the warehouse under the build lock.
A rollback can move a closed month's number. After it, check closed months with
`mb verify --url URL --sha SHA --baseline FILE --pr-body NOTE`, where the
baseline was captured before the rollback.

Compiled SQL is bounded to 256 KiB and retained for 30 days. It can contain
another person's filter literals. Reading SQL or a query/model plan needs
`ops/read` and current dataset `query` permission at every inspection.
Hidden evidence answers like missing evidence. A model also needs current
catalog evidence for the API SHA. Plans are plain EXPLAIN, with estimates;
they are still sensitive data. SQL and plans stay out of generic work reports.

Budgets live in `perf/budgets.yml` and change through git. `mb fmt` generates
the matching alert rules. Empty query windows pass as `no_evidence` with a
null value. Missing required evidence and stale or failed transforms fail.
Unknown measurements are null, never invented zeros. Costs and spend limits
use integer micro-dollars; time and memory limits use their original units.

Read the workspace's current warehouse, resource policy, revision and daily reserved
usage with `mb warehouse resources --json`. A UTC-day allowance covers admitted
Metrics Book work. See `mb warehouse set-resources --help` for administrative
changes and `mb warehouse reset-resources --help` to restore project defaults.
The monitoring receiver delivers warnings when a soft threshold is reached.

Bench accepts finite scale greater than 0 and at most 10, with a 900-second
wall cap. It uses bundled sample data, an isolated DuckDB file
and no paid embeddings. It holds the run
and build locks; benchmark evidence does not become live serving evidence.

Nightly backups are local age-encrypted pg_dump archives. Retention targets
30 days while protecting seven valid newest pairs; outages can extend it.
The monthly restore-test runs independently of interactive approval in a capped,
isolated sandbox. Manual full app recovery is a person's procedure in
`docs/operations/backup-restore.md` in the core. Archives have checksums, no
signed manifest or signing key, and do not back up warehouse data.

Monitoring uses native services in the `restarts_only` mode, without cAdvisor.
Container CPU and memory come only from the host collector's Docker CLI stats,
sampled once a minute. The host collector and timer ship as code;
Phase 10 installs them. Gatus alone uses the scratch-image health exemption
and a VictoriaMetrics `up` alert. Arrange a check outside the VM for VM death
and record its https status page as `monitoring.external_check_url` in `stack.yml`.
The URL carries no credentials, query or fragment and is recorded without being
verified or fetched. Never use a ping or heartbeat URL: those carry a credential
in the path. Without it `mb ops doctor` warns with a `no_evidence` row, exits 0,
and `mb ops doctor --strict` exits 1. Strict also refuses a missing row with
`ops.external_check_missing`; upgrade the api.
After a deploy, `catalog`, `deployment`, `first_job` and `transform_freshness`
fail until the version's first jobs have passed. The `version_setup` item then
says why: `status` is `queued`, `running` or `starting` while they are on their
way, `overdue` after 6 hours in one job, `failed` with `step` and `error`, or
`not_started` after 5 minutes without a job. `checks` names the checks that
wait. They fail in the report either way. Read it with `--json`: text output
stops at a page of rows.
`deployment` fails while the version's last deploy chain failed: a catalog that
passed later does not repair it, a passed `mbr run chain --trigger deploy` does.
`first_job` is the first job after the deploy that the deploy did not ask for.
Phase 9 owns the laptop VictoriaMetrics proxy guarded by `ops/read`.
Phase 10 owns off-VM backups, deployment, `agent_readonly` and full `mb verify`.
