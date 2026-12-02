# Closed-period numbers through rollback and prune

Date: 2026-11-19.
Status: approved for build by the phase session, 19 November 2026. Martin reviews it with the phase pull request.
Decision owner: Martin.

Prune cannot change a served number, so it gets a proof test, not a gate.
Rollback can, and no gate can run before its switch, so `mb verify` learns
to check a rollback after it lands, the way it already checks a deploy.
The allowance is the `expected_changes` section verify already reads.
Nothing in the project format changes, and `rollback.py` and `prune.py` stay
as they are.

This is a separate file, not a section of `runner.md` or `warehouses.md`.
`runner.md` owns rollback's mechanics and `warehouses.md` owns prune's.
This decision is about rule 15 across both, and most of its change is in
the CLI's verify.

## What can change a served number today

Prune has two halves in `stack/runner/src/metrics_book_runner/jobs/prune.py`.
Neither removes what a reader is served.

- `prune_published` (`prune.py:188`) retires old mart generations.
  DuckDB skips every run in the served list
  (`warehouses/duckdb.py:1990` and `:1994`), waits out the 300-second reader
  grace (`duckdb.py:115`) and the generation lease.
  Postgres skips every schema named in `serving.served_run`
  (`warehouses/postgres.py:939` and `:953`).
  The current run is always in that list, so it is never removed.
  What prune removes shortens rollback history, not what is served.
- `plan_prune` and `apply_prune` (`prune.py:139`, `:245`) apply reviewed
  `warehouse_drops.yml` entries. Those may name only `raw_<pipeline>` schemas
  and `staging` or `intermediate` relations
  (`apps/cli/src/metrics_book/project/warehouse_drops.py:21` and `:75`).
  Marts are never listed, every drop uses RESTRICT, and anything current SQL
  still references is excluded (`prune_current_sql`, `prune_dependent`).
  The entry itself arrives through a reviewed pull request, which is rule
  15's own channel.

Rollback does switch the serving pointer to an older generation.

- `jobs/rollback.py:84` calls `warehouse.rollback`.
- DuckDB rewrites the served history and switches the catalog
  (`duckdb.py:2115`).
- Postgres deletes the newer `serving.served_run` rows
  (`postgres.py:1096`).
- The target is the newest retained non-empty run other than the current one
  (`warehouses.md`, "Rollback picks the newest retained non-empty run").

So rollback can change a closed month's number. Two cases matter:

- Undoing a data refresh: late data for a closed month reverts. That is
  symmetric to the daily publish, which rule 15 does not gate either.
- Undoing a deploy's marts while the code stays at the new SHA: anfra's
  definitions at the new SHA read the old marts. That pairing was never
  served before, so its numbers are new. This is the case worth checking.

The audit's sentence was half right: rollback can change a served number,
prune cannot.

## Why rollback gets a check after the switch, not a gate before it

A gate before the switch needs the target generation's metric numbers.
Only anfra computes metrics, only the api reaches anfra (rule 4), and anfra
serves only the current generation. The runner cannot compute them without a
second metrics implementation. Serving the target through a second anfra data
source would move the anfra proxy boundary, and does not fit 350 lines.

The only rule 15 enforcement today is also after the fact:
`apps/cli/src/metrics_book/verify/checks.py:243` fails a moved number after
a deploy has landed. Rollback gets the same check, not a stronger one.

Rollback is also the recovery that check prescribes (`checks.py:28`,
`RECOVERY`). A refusal by default would block the fix rule 15 asks for.

## What a rollback compares

It reuses `_numbers` in `checks.py`. No second comparison is written.
`_numbers` takes `rolled_back_to`, the run verify confirmed, and refuses
unless that run is served when the numbers are first and last read.

- Generations: the baseline's served run against the run served after the
  rollback.
- Metrics: every metric the baseline holds plus new ones, as today.
- Closed periods: complete months inside the baseline's 12-month window, as
  `capture` in `verify/baseline.py:179` already selects them.

What changes:

1. `capture` records `served_run_id`, read through `ops_rollback_current`
   (`GET /api/v1/ops/rollback/current`) before and after the capture.
   A capture refuses when the served run changes during it, the same way it
   already refuses a changed SHA (`baseline.py:281-285`).
   The field is optional in the baseline file, so older files still load.
2. `verify` refuses a baseline at the same SHA, except after a confirmed
   rollback. A rollback is confirmed when the api knows both the baseline's
   `served_run_id` and the run served now, and the run served now started
   strictly earlier. Verify reads each run's `started_at` through
   `ops_run` (`GET /api/v1/ops/runs/{id}`). Run ids are random UUIDs, so
   only the api's record of each run can order them. A forward publish after
   the capture is a different served run too, and it must still refuse.
   Then verify reports `change: "rollback"` and both run ids in `details`,
   and runs `_numbers`. The confirmed run must still be served when the read
   of the numbers starts and when it ends, or verify refuses on
   `served_run_id`. A publish followed by a rollback to that run in between is
   not detected, as for a deploy baseline.
3. `ops_run` returns the run's own `started_at`, read from the `run` row, in
   its own `OpsRunReport` schema. The route, permission and audit row are
   unchanged.

A person who rolls back a bad deploy usually holds the baseline taken before
it, captured at the run they return to. Then `expected_changes: none` is the
right declaration. Verify then shows whether the numbers match that baseline;
a moved number means the code at the new SHA still changes them.

## Where the allowance comes from without a pull request

Recommended: the same `## expected_changes` section verify already parses
(`verify/pr_body.py:14`), in a note file passed to the existing `--pr-body`.
It is `none` or `- metric_name: reason` lines. The person keeps the note with
the incident. No new parser, flag or file format.

Who: a person with `ops/rollback`, their own sign-in and the one-hour
`ops:write` grant runs the rollback (`docs/decisions/ops.md`). The api already
records the decision and the request in `audit_event`. Verify needs only a
read credential. No agent holds a write credential (rule 14), and an agent may
run the verify.

Weighed and not chosen:

- An operator flag on `mb ops rollback` naming the expected change, written
  to the run record. The runner cannot measure numbers, so it could only
  store the claim. Verify would still need it, so it would be a second copy.
- The project's own `expected_changes` declaration. There is none: it lives
  only in pull request bodies.
- Refusal by default. Nothing before the switch can measure what would move,
  and it would block the recovery rule 15 prescribes.

## What an operator sees

`mb ops rollback` is unchanged, except its success JSON adds `next`, a
command line to fill in: `mb verify --url <origin> --sha SHA --baseline FILE
--pr-body NOTE --json`. The text form prints it after "Check closed months:".

After a rollback that moved `net_sales` for September 2026 without declaring
it, `mb verify --json` exits 1 and prints, in part, with illustrative values:

```json
{
  "command": "verify",
  "ok": false,
  "refusals": [
    {
      "code": "verify.number_moved",
      "field": "net_sales@2026-09-01",
      "value": "25923.75 -> 25101.20",
      "rule": "Closed-period changes require the metric in expected_changes.",
      "suggestion": "A person rolls back with mb ops rollback for marts, or opens a revert pull request for code; or list the metric under expected_changes if the change was meant"
    }
  ],
  "details": {
    "change": "rollback",
    "baseline_served_run_id": "<run undone>",
    "served_run_id": "<run served now>",
    "expected_moved": [],
    "compared": {"metrics": 115, "metrics_total": 115, "points": 1380}
  }
}
```

The text form is the existing verify table with the same row.

A baseline at the same SHA without `served_run_id`, or with the run served
now, keeps the refusal it always had: `verify.baseline_unreadable`, field
`git_sha`. Any other same-SHA baseline that is not a confirmed rollback exits
1 with `verify.baseline_unreadable`, field `served_run_id`, value
`<baseline run> -> <run served now>`. That covers a run the api does not know
and a run that is not newer than the run served now. A malformed baseline run
id is refused when the file loads, so the check never sees one; a malformed run id from the api is refused
with that id alone as the value. An api whose run has no `started_at`, or one that is not a time with a zone,
refuses with a suggestion to upgrade the deployment. A run published after verify confirmed
the rollback refuses with value `<confirmed run> -> <run served now>` and a
suggestion to run verify again once no build is publishing.

`--dry-run` is unchanged on both commands. `mb ops rollback --dry-run` sends
nothing. `mb verify` makes only GET requests and has no dry run.

Exit codes: 0 when every compared number is unchanged or declared, 1 for a
moved undeclared number or an unusable baseline, 2 for misuse such as a
missing `--sha`.

## Project format

None. `served_run_id` is an optional field in the private baseline state file
under `.metrics_book/state/`, which is never committed and lives at most one
month. Older baselines load and only lose the rollback case.
The note file uses the existing `expected_changes` section.

## Open

- Settled: the verify principal can read `ops_rollback_current`. Verify runs
  as `agent_readonly` and refuses any key outside `ops_reader` and `viewer`
  (`verify/__init__.py:22`, `verify/roles.py:3`). The route takes the same
  `credential` as every ops route (`apps/api/src/ops/job-routes.ts:229`) and
  asks Cerbos for `read` on `ops` (`apps/api/src/services/ops-jobs.ts:244`),
  as `ops_doctor` does (`ops-health.ts:548`), which verify already calls.
  `ops.yaml:14` in the default and example policies allows `read` on `ops` to
  `ops_reader`. `ops-action.ts:94` refuses only MCP, and service accounts
  only for `queue` and `rollback`. The origin check refuses only cross-site
  browser headers, which the CLI does not send.
- A same-SHA baseline was always refused before this decision, so accepting
  one is a new way in. It is held shut by the api's own record: both runs must
  exist and the run served now must have started first. The confirmed run must
  still be served when the read of the numbers starts and when it ends. A
  publish followed by a rollback to that run in between is not detected, as for
  a deploy baseline.
- Residual: the baseline is a local file a person can edit, as its numbers
  always were.
- The api's rollback stamp can be stale (`mb ops rollback --help`). For a
  check after the fact that only shows in `details`, and the numbers compared
  are what anfra actually answered.
- Daily publishes change closed months without any gate. That is rule 15's
  scope as written ("the pull request says"), not this issue's.

## When this stops being right

When anfra can answer for a generation that is not served, a rollback can be
compared before its switch and should refuse by default instead. When a run's
`started_at` stops reflecting when its marts were built, verify needs another
order for runs. When prune may drop marts or served schemas, it needs the gate this decision skips.
