# Operations

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you read or start an operations job: refresh, rollback, restore test, usage, budgets or monitoring.

Phase 7 ops reads are `mb ops top`, `mb ops run`, `mb ops queries`, `mb ops diff`,
`mb ops doctor`, `mb ops check` and `mb ops audit`. Audit requires an admin person;
`ops_reader` asks an administrator for audit evidence.
`mb ops usage [--since 24h|7d|31d] [--json]` reads usage series and the shared disk
projection. The default window is 24h. Enqueue leaves are
`mb ops explain`, `mb ops disk`, `mb ops bench`, `mb ops rollback` and
`mb ops restore-test`. Only people may enqueue. Mutation jobs also require
`ops/rollback` permission. `mb ops request <id> --watch --json --url <origin>`
inspects the actual worker outcome; `--wait 0` on enqueue means accepted, not done.

`mb ops refresh --json` starts a run of the whole chain now (`ops/run`, admins by
default). Run it only when a person tells you to: it sends alerts and starts syncs
that follow a publish, and its answer counts both. It refuses with
`ops.confirmation_required` when it takes the place of a planned run or publishes
over a rollback, and prints the command that confirms it; let the person decide.
`--wait N` follows it, `--dry-run` starts nothing, and
`mb ops refresh-status --json` reads the newest run. Both say in `start.blocked`
why a start would be refused. `manual_runs_per_day` in `stack.yml` (10, from 0 to
100, 0 for none) limits the runs started by hand in one UTC day;
`max_chain_runs_per_day` can allow fewer. The schedule stays in git.

Request `ops:write` explicitly with `mb login --scopes ops:write --url <origin>`
after an ordinary read login. A person approves on the device page. The grant
lasts at most one hour, has no refresh token, and stays separate from the read
login in `~/.config/mb/ops-write.json`, mode 0600. Rollback and refresh spend the local copy
under the credential lock before sending, and restore it only for a definite
refusal. Other jobs retain it until expiry. An enqueue 401 removes a rejected
grant. `mb logout --url <origin> --json` removes both local credentials, including
a corrupt write file. Same-user processes can read and copy the grant; the server
does not revoke it when the CLI spends its copy.

Keep `origin` and `job_request_id` from an enqueue result. Job commands name the
HTTP correlation id `http_request_id`; ordinary reads still use `request_id`.
Enqueue prints the job id to stderr before polling. Do not submit again after
`ops.write_uncertain`, even if inspection returns 404. Follow the inspection
command with its `--url`. If no id arrived, an administrator uses
`mb ops audit --from <post_started_at> --limit 20 --json --url <origin>` and shares
the row's `resource_id` for `mb ops request`. A person with `ops_reader` requests
that lookup from an administrator.

A person runs `mb ops rollback --json` to read the confirmed serving run. It
refuses with `ops.expected_run_required`, queues nothing and spends no approval.
A person decides which run to undo, then uses
`mb ops rollback --expect <run_id> --json`. With `--expect`, the CLI skips the
read and sends `expected_run_id`. A preview sends nothing; without an expectation
it refuses without reading. Null and nil UUIDs are refused.

Do not automatically retry a rollback or replace its expectation. Do not resubmit
an uncertain POST, even after inspection returns 404. Follow its inspection and
audit guidance. A person must inspect the outcome before deciding on any new
request, including recovery of a completed `rollback_switch_uncertain` failure.
Under the build lock, the worker compares with the warehouse and never reads the
stamp. A saved intent only tells it whether a switch between distinct runs
landed. If it landed without a record, the baseline is the intent's original run
and confirmation records the saved target without another switch. Otherwise the
baseline is the served run: the worker chooses a fresh previous run and saves a
new intent, including after a pre-switch failure. It also checks the current run
returned by target selection against the expectation. A mismatch fails
`rollback_run_changed` and switches nothing. Inspect the refusal and pass its
`value` with `--expect` after deciding again; a new approval may be needed.
A forged or stale stamp cannot move what is served. The stamp only supplies the
API display and no-flag discovery value, so that first expectation may be refused.
Missing recorded steps do not block rollback of physically published runs.
A run that served a saved target counts as one with the run it was built on, so
rollback goes to the chain before both.
A malformed intent refuses with `rollback_intent` as a deliberate alarm; a
recorded live publish clears it.

Accepted residual: a forged passed live `rollback` row closes a landed intent.
A later request naming the served run with `--expect` can then undo that run.
The caller still explicitly names the run that moves.

Named residual: ABA with an unexecuted request. A delayed POST can become valid
if a publish and rollback restore its expected run UUID within the write token's
one-hour life. An earlier retained run and a valid ops:write bearer are also
needed. A run UUID is not a generation counter.

Phase 7 also owns budgets and monitoring.
With the Codex filesystem deny, read-only `mb verify` inside the sandbox needs approval
to run because the CLI cannot read its saved credentials there.

Read `mb help ops` for every ops leaf and follow its `--help` command reference.
Commands finish without prompts or SSH. JSON stdout is one Result with structured
refusal code, field, value, rule and suggestion. Exit 0 means the requested action
finished, 1 means refusal or failed checks, and 2 means misuse. Offline enqueue
previews send nothing and report authorization unchecked. Pending means accepted,
not completed; inspect the persisted result with `mb ops request`.
SQL traces expire after 30 days and may contain another person's filter literals.
Every SQL or plan inspection needs current dataset query permission.
Quiet query budgets pass as `no_evidence` with null values; missing required or
stale/failed transform evidence fails. Unknown measurements stay null. Spending
and spend limits use integer micro-dollars. Bench uses isolated sample data,
one scratch role, scale at most 10, 900 seconds and no paid embeddings.
Bench, rollback and manual restore-test require a person with ops/rollback;
all enqueues require a person. Monthly restore-tests are scheduled independently.
Nightly encrypted app backups remain local, with a 30-day retention target and
seven valid newest pairs protected. Warehouse data is reloaded from sources.
Manual full recovery requires an operator. Monitoring uses restarts_only;
container CPU/memory come only from the host unit's Docker CLI stats. A person
installs that host unit with `mb host-metrics install`, above. Copying the
encrypted backups off the VM is a host timer a person installs from the core's
`docs/operations/backup-offsite.md`. An external check must detect VM death.
Phase 9 owns the laptop VictoriaMetrics ops/read proxy.
