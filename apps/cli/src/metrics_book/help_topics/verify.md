# Verifying a deployment

Declare `agent_readonly` in your project's service_accounts.yml by pull request:

```yaml
- name: agent_readonly
  owner: <a person's email>
  roles: [ops_reader, viewer]
  attributes: {}
  credential_kinds: [api_key]
  max_key_age_days: 90
```

A person, never an agent, runs `mb sa api-key create agent_readonly --output <file>`.
They supply it through the agent's secret store as `MB_API_KEY`, with its deployment
in `MB_URL`. Never print the key. `mb check` and verification refuse writing roles,
including admin. Domain viewer roles are allowed, and can include restricted data.
The baseline records the account's id, kind and roles. They must match after deploy.
Role names are a conservative filter, not a policy evaluation: a custom role such
as credentials_viewer can be granted writes in project policy. The API's person-only
checks on admin and operational writes remain the guard for service accounts.
A person must review custom viewer grants before supplying the key.

Before merge, run `mb verify-baseline --url URL`. Its default file is
`.metrics_book/state/verify_baseline.json`, covered by the project's gitignore.
It holds business numbers in mode 0600. Keep it private. The command refuses
existing paths, paths git would commit, symlinks and world-writable folders.
`--out FILE` chooses another safe location. `--dry-run` reports names and counts
without writing or printing values. Empty or unanswered baselines refuse.

Save the PR body with `gh pr view N --json body -q .body > pr.md`.
Run `mb verify --url URL --sha SHA --baseline .metrics_book/state/verify_baseline.json --pr-body pr.md`.
The body must have exactly one `## expected_changes` heading outside fenced code
and comments. Its section is `none`, or lines of the form `- metric_name: reason`.
Backticks around the name are allowed. Other list forms or prose refuse.
Raw HTML above or inside the section refuses, including a pasted `<img>`.
The result prints `sha` and `pr_body_sha256`. The person reviewing the pull request
checks both against the merge and saved PR body. Verification does not bind the
local file to the SHA automatically.

Verification reports compared metric and point counts. Comparing zero points
fails. Closed-month changes and backfills require expected_changes; a new month
after the last closed month the baseline covered passes. Months dropped by the sliding window are
reported only up to the number of elapsed calendar months. A shorter period or
further loss requires expected_changes. Each metric's chosen period is recorded.
A baseline at the target SHA refuses: capture it before merging, on the preceding
deployment. After `mb ops rollback` it is accepted only for a confirmed rollback:
the API knows the baseline's served run and the run served now, and the run
served now started first. The result then shows `change: rollback` and both
run ids. Verify refuses if a different run is served when it starts or
finishes reading the numbers. Declare meant changes in a note's `## expected_changes` and
pass it with `--pr-body`. Only overlapping months are compared. The API marks a day-based window's incomplete first month partial. It keeps the final day
of a month partial until it has ended. Passing and expected points print no
business numbers. Failed points include values so a person can act.
A pass says only what it compared, so read the count.

Only authorized datasets and at most 12 months are checked. Restricted datasets
are excluded for the default viewer account; custom domain viewer access changes
that scope. The result names these limits. Each values request costs up to two
query tokens. Capture paces every attempt at 2.1 seconds and honours Retry-After.
It prints the expected duration and a budget of twice that duration plus 120
seconds. For 115 metrics, expect 242 seconds, with a 604-second budget before
new requests stop. An in-flight request retains the transport's timeout.
Metrics unanswered when the budget ends refuse, including during verification.
Error codes and reasons are kept, without the response values. Metadata GETs also
retry 429 within a 120-second budget and honour Retry-After.

Run in the project's checkout, verification also lists what the files in `apps/`
(`apps/<name>.yml`) change between the baseline's commit and `--sha`. For a pull
request, before the merge, `--permissions-from` gives the same list between two
local commits, from git alone, with no deployment, network or credential:

```
mb verify --permissions-from BASE_SHA --sha HEAD_SHA --json
```

`BASE_SHA` is what `git merge-base origin/main HEAD` prints and `HEAD_SHA` what
`git rev-parse HEAD` prints. Uncommitted changes are not listed.

```
App permissions from 1a2b3c4d5e6f to 6f5e4d3c2b1a:
  Purchasing: origin changed from "https://purchasing.example.com" to "https://orders.example.com" [purchasing]
  buyer gains: Create and change purchase orders (Purchasing, changes something): covers operations.create_order [purchasing.edit_orders]
```

It compares:

- the roles that gain or lose a permission, with what a gain covers and unmasks;
- each permission's label, `writes` and `sensitive` marks and `policy:`, and the
  `screens`, `opens`, `reads`, `provides`, `views` and `operations` that name it;
- every other key of the app's file, before and after: `label`, `description`,
  `owner`, `contract`, `origin`, `service_account`, `attributes`, `actions`,
  `records`, `links`, `feeds` and `work`.

It reads `apps/` at both commits with git, so fetch both first. It asks the
deployment nothing and needs no other credential. No policy is evaluated: a
changed file under `access/policies/` is named, so a change to a policy alone
shows as a changed file and not as "a role gains". Who holds a permission in the
running app is in Access, on the tab Apps, and it does not list who has a role.
The list passes and fails nothing. A first deployment has no earlier commit.

`--json` carries it as `app_permissions`: `compared`, `complete`, `from`, `to`,
`apps`, `not_compared_apps`, `policy_files_changed`, `limit`, and `rollback`
where the baseline and `--sha` are one commit. The rows are:

- `gains`, `losses` and `holds`: `role`, `app`, `app_label`, `permission`,
  `label`, `writes`, `sensitive`, `policy` and the `holders` at `--sha`. `gains`
  and `holds` also carry `covers`, each with its `entry`, its `unmask` and
  `changed`, the other keys that read differently in the earlier file, also
  where the entry named another permission there. `holds` is what an app gives
  now where its earlier file did not read.
- `changed`: a permission that stays and reads differently, with `was`,
  `covers_more`, `covers_less` and `covers_differently`.
- `policy_changed`: a permission's `policy:`, `before` and `after`.
- `app_changed`: `app`, `app_label`, `key`, `before` and `after`.

`complete` is false where an app's file did not read. Where it could not look,
`compared` is false and `reason` says why.

For a first deployment use `mb verify --url URL --sha SHA --first-deploy`.
It refuses when previous deployment evidence exists. Use `--without-host-inventory`
on hosts such as Railway without host inventory. This reports container health and
crash dump settings as no evidence. If the api itself sees that the host hands crash
dumps to another program, the result names it without failing. Both commands use GET requests only. Exit 1 reports failures for a
person to fix with `mb ops rollback` for marts or a revert pull request for code.
Verification runs neither.

The baseline is trusted input and has no integrity protection. Whoever can write
it can change captured_at or a period, delete a metric, and change the comparison.
Keep it under the control of the person reviewing the deployment. It is not signed.
A baseline must be no more than one calendar month old and no more than five minutes
ahead of now. Results report its age and SHA. A deploy during capture refuses.
Metrics without complete closed months appear under not_compared, with reasons.
Day-based windows can drop their incomplete first month as its boundary advances.
