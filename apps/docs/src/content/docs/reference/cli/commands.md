---
title: Commands
description: Every mb command and subcommand, generated from its help.
tableOfContents:
  maxHeadingLevel: 4
---

`mb` is the command line for a Metrics Book project. It works locally on a
checkout and reaches deployed data through the API. Install it with
`uv tool install metrics-book`.
Every command takes `--json` to print one JSON document. See the
[output format](/docs/reference/cli/output/) and
[refusal codes](/docs/reference/cli/refusal-codes/).

`mb secrets run` returns its child's exit code; with `--json`, that code is in
`exit_code`. The child's output has secret values redacted.

Remote leaves take `--url`, then use `MB_URL`, then the saved active origin.
Environment credentials require `MB_URL` and cannot go to another explicit
origin. Credential precedence is `MB_API_KEY`, then `MB_CLIENT_ID` with
`MB_PRIVATE_KEY_FILE`, then that origin's device login. An invalid higher source
refuses without fallback. Login, logout, key creation and revocation accept
`--dry-run`; they make no request or write and report `authorization_checked: false`.
Credential management requires a person-admin. Definitions, policies, service-account declarations
and pipelines change in git. People's assignments are database state.

Device credentials live outside projects at `~/.config/mb/credentials.json`, mode
0600 under 0700. A selected private JWK must be an absolute caller-owned 0400/0600
file. Agents never inspect real keys or tokens. Only a person pipes `mb auth token`
to a trusted stdin consumer. Logout deletes local state; it does not revoke the
server grant. A lost reply or failed persistence can leave a live credential.
Inspect connections and revoke it before trying another creation.

In a project, `mb dev up` uses the core version `stack.yml` pins. In the core
checkout, it builds and runs `examples/ecommerce`. The compose project name and
API port depend on the project's path, so checkouts can run side by side.
`MB_DEV_PORT` overrides that port for a tool that needs a fixed address.

`mb verify-baseline` captures authorized metrics before a deployment change.
`mb verify` checks the deployed commit and compares those metrics with the saved
baseline and reviewed `expected_changes`. Both require a person-provided
`agent_readonly` account and use GET requests only. See their generated help below.

## Query results and warnings

`mb query` returns the first page, `result_id`, `total_rows` and
`next_cursor`. The row limit defaults to 1,000 and caps at 50,000; pages
default to 100 and cap at 1,000. Page reads and CSV downloads use the stored
result, never rerun anfra, and check ownership and dataset access each time.
Keep the cursor's sort when continuing. Results expire after 24 hours and
may be evicted earlier to meet storage caps.

Read `warnings` before using the answer. They leave the numbers unchanged and
reach REST, MCP and CLI through the same query service. Each names the `field` and
`metric` and carries a `suggestion`:

- `filter_not_applied`: the filter field does not reach the metric.
- `filter_applied_through_relationship`: the field reaches only across a fan-out,
  named in `relationship`, so it keeps whole key values rather than matching rows.
- `breakdown_not_applied`: the field does not split the metric. Repeated rows can
  exceed the true total when added.

`repeated_total` still flags a constant measure under a varying dimension.
`warnings_incomplete` means the dataset's relationships were still being read: repeat
the query to receive them. Silence does not prove every part of a composite was filtered.
`warnings_not_checked` means repeating will not help. Only dataset metrics requested
by name are checked. Ad hoc expressions and model measures are not, queries using
`with_relationships`, explore-level `relationships`, `of_all`, `of_all_except`, `select` or `where` are not at all, and a breakdown
with two or more fields is not checked. A filter clause is checked only when it
names one distinct field: use separate comma clauses or same-field `and`.
Multi-field `and` and `or`, structured aggregate filters and multiple explores
are not checked. A metric definition the api cannot read, such as `keep_grains` or
`of_all` of a whole model, is not checked. Nor is a field that could reach the metric
only through a `many_to_many` join, or one that reaches another metric of the query
where such a join is in the dataset and the two switch different joins. An
empty catalog read is not checked. Missing dependency definitions,
`dimensionalize` and relationships overridden inside a metric also leave those
path or breakdown checks undecided. Queries over 64 KiB are not checked either.

Read the first page to understand an answer. When you need every row, use
`mb query --csv result.csv` with the dataset and AQL options, or download an
existing result with `mb query-results csv ID --output result.csv`.
The CLI uses its credential and omits `csv_url` from output. MCP agents get
an absolute `csv_url`: download it into the workspace and work from the file.
REST returns a path relative to the deployment origin. Each link grants its
holder the whole result for 15 minutes while the owner's access holds;
keep it out of transcripts, logs and other tools. MCP pages also cap at
2 MiB serialized; `get_query_page` reads another stored page.

CSV downloads refuse existing paths and publish a 0600 file only after the
stream completes. A failed `mb query --csv` returns the stored `result_id`
for a download retry. The CLI caps downloads at 512 MiB with a 60 s budget.
Do not commit warehouse CSV files. CSV quotes follow RFC 4180; decimal strings
stay unrounded, null is empty, and formula-like text gets a leading apostrophe.

```bash
mb login --url https://metrics.example.com --web --json
export MB_URL=https://metrics.example.com
mb auth status --json
mb search 'net sales' --json
mb metric ecommerce_sales.total_net_sales_excl_vat --json
mb query --dataset ecommerce_sales --file sales.aql --limit 1000 --json
mb query --dataset ecommerce_sales --file sales.aql --csv result.csv --json
mb query-results show RESULT_ID --page-size 100 --json
mb query-results csv RESULT_ID --output result.csv --json
mb reports definition sales/daily.html --json
mb connections revoke CONNECTION_ID --url https://metrics.example.com --dry-run --json
mb auth logout --json
```

## Rollback with an explicit expectation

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
A malformed intent refuses with `rollback_intent` as a deliberate alarm; a
recorded live publish clears it.

Accepted residual: a forged passed live `rollback` row closes a landed intent.
A later request naming the served run with `--expect` can then undo that run.
The caller still explicitly names the run that moves.

Named residual: ABA with an unexecuted request. A delayed POST can become valid
if a publish and rollback restore its expected run UUID within the write token's
one-hour life. An earlier retained run and a valid ops:write bearer are also
needed. A run UUID is not a generation counter.

`GET /api/v1/ops/rollback/current` (`ops_rollback_current`) returns
`{"run_id": "<uuid>"}` or null before the first confirmed publish. It requires an
API credential and ops/read, and audits its decision. It can be rate limited.
`POST /api/v1/ops/jobs/rollback` requires `{"expected_run_id": "<uuid>"}` and
person-only ops/rollback with ops:write for bearer callers. Acceptance is not
completion. Inspect the job with `mb ops request <id> --watch --json`.

Trusted operators can queue the same request with
`mbr request rollback --expect <run_id>`. Direct execution remains available as
`mbr run rollback --args '{"expected_run_id":"<run_id>"}'`. Both run inside the trusted
runner environment and use the same worker precondition. An absent expectation
cannot switch data.

## Team curation

`mb curation home`, `teams list` and `teams view ROLE` read with metrics:read.
Lists accept `--limit` and `--cursor`; `--manage` reads redacted editable slots.
Agents do not run curation-changing commands unless a person tells them to.
Use `mb login --scopes access:write --url <origin>` for the separate write grant.
`teams edit ROLE --from FILE --expect-revision N` replaces the heading and items.
FILE is a one-shot JSON object with optional `heading` and required `items`:
each item is `{ "kind": "metric", "target_name": "sales.total_sales" }`,
an `area` or `report` reference, a Page link such as
`{ "kind": "page", "target_name": "management/overview" }`, or
`{ "id": "<existing slot UUID>" }` to retain a slot. Use a Page path without parameters.
`teams clear ROLE --expect-revision N` clears safely and reports affected counts.
Both writes have offline redacted `--dry-run`; every leaf has `--json`.
Database constraints return `curation.invalid_home`; stale edits return
`access.stale_revision`. After a lost reply, inspect `teams view ROLE --manage`
and `mb ops audit`. Writes never retry automatically. Payload files stay inert.

## People's access

`mb access` uses the signed-in person's permissions. Agents do not run
access-changing commands unless a person tells them to. Impersonation is browser only.
Run `mb login --scopes access:write --url <origin>` for a separate write grant.
It expires within one hour without refresh. Read and ops grants stay separate.
Writes support `--dry-run`: a redacted local proposal with
`authorization_checked: false`, without a request or login refresh.

- `mb access people list`, `view ID`, `suspend ID --reason TEXT`, `unsuspend ID`.
- `mb access assignments list`, `view ID`, `create --email ADDRESS|--domain DOMAIN|--idp-group GROUP --provider ID --role ROLE`, `edit ID --revision REVISION --role ROLE`, `revoke ID --revision REVISION`.
- `mb access invitations list`, `view ID`, `create --email ADDRESS --provider ID --role ROLE`, `revoke ID --revision REVISION`.
- `mb access roles` lists the roles access can be given with and what each opens by itself.
- `mb access test --email ADDRESS` reports conditional matches without a change.
- `mb access pauses` lists the apps and connections and which are paused; `pause app|connection NAME` stops one for everyone at once, `resume app|connection NAME` starts it again.
- `mb access password-link ADDRESS` issues a one-time set-password link, valid 24 hours, for an address invited with `--provider password`; a newer link replaces an unused one and resets a forgotten password.

Repeat `--role`; use `--attributes FILE` for attributes: a JSON object whose values are string arrays or numbers.
Lists accept `--limit` and `--cursor`. Every leaf accepts `--json`.
Writes never retry automatically. After a lost reply, inspect the target and audit.
Revoke, suspend and unsuspend report zero affected rows on a safe repeat.
Invitations return manual-delivery status and a sign-in URL; no email is sent.

The VM operator runs `mb access bootstrap --email ADDRESS --provider ID` from
the project through the local migrator launch environment. `mb access recover-admin
--email ADDRESS --provider ID --reason TEXT` adds a pending admin claim to
initialized state. Both have `--dry-run` and `--json`, take no URL or password,
and issue no session. Provider ownership proof remains required. Recovery preserves anchors.
With `--provider password`, both also print a one-time set-password link for the named person: the whole link when `PUBLIC_BASE_URL` is set, otherwise its path (`set_password_path`) to append to the deployment's address. Both refuse `--provider password` with `access.password_sign_in_off` while `stack.yml` does not declare it. Run again while the claim is pending, they issue a fresh link and end the earlier one (`link_reissued: true`); the claim stays as it was.

`mb agents eval` lets Docker choose subnets by default. If its address pool is exhausted, set `MB_EVAL_SUBNET_POOL` to an unused private IPv4 CIDR. Evals then allocate /28 subnets from that pool.

<!-- cli-reference:generated -->

<!-- Generated from mb --help --json. Edit command help, then run:
uv run python apps/cli/scripts/sync_cli_reference.py
The introduction above the marker is kept. -->

Exit codes: 0 done, 1 refused or a check failed, 2 used wrongly.

## access

### `mb access actions`

List the actions, and what each role may do with them.

**Usage**

```text
mb access actions [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access actions --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

### access assignments

#### `mb access assignments create`

Create exactly one address, domain or group assignment. Duplicate creates refuse.

**Usage**

```text
mb access assignments create [OPTIONS]
```

**Options**

- `--provider VALUE`: Provider that proves the identity. Required.
- `--role VALUE`: Replacement role; repeat for each role. Required.
- `--email VALUE`: Address matcher.
- `--domain VALUE`: Domain matcher.
- `--idp-group VALUE`: Provider group matcher.
- `--attributes VALUE`: JSON file of attributes, each a string array or one number, the most the person may, like {"markets": ["DK"], "refund_limit": 1000}; default is an empty object.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--preview`: Ask the deployment what the change would open in the project's apps, for whom, and who is told; change nothing. Needs a login, not access:write. Not with --dry-run. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access assignments create --domain x.io --provider oidc --role viewer
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

#### `mb access assignments edit`

Replace roles and attributes at an explicit revision. Never retries writes.

**Usage**

```text
mb access assignments edit [OPTIONS] IDENTIFIER
```

**Options**

- `--revision VALUE`: Current displayed revision; stale revisions refuse. Required.
- `--role VALUE`: Replacement role; repeat for each role. Required.
- `--attributes VALUE`: JSON file of attributes, each a string array or one number, the most the person may, like {"markets": ["DK"], "refund_limit": 1000}; default is an empty object.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--preview`: Ask the deployment what the change would open in the project's apps, for whom, and who is told; change nothing. Needs a login, not access:write. Not with --dry-run. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access assignments edit ID --revision 1 --role viewer --dry-run
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

#### `mb access assignments list`

List assignments, including stable IDs and revisions.

**Usage**

```text
mb access assignments list [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--limit VALUE`: Page size, from 1 to 200. Default: `50`.
- `--cursor VALUE`: Cursor from the previous page.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access assignments list --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

#### `mb access assignments revoke`

Revoke an assignment at its displayed revision. Repeats are safe.

**Usage**

```text
mb access assignments revoke [OPTIONS] IDENTIFIER
```

**Options**

- `--revision VALUE`: Current displayed revision; stale revisions refuse. Required.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--preview`: Ask the deployment what the change would open in the project's apps, for whom, and who is told; change nothing. Needs a login, not access:write. Not with --dry-run. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access assignments revoke ID --revision 1 --dry-run --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

#### `mb access assignments view`

Find an assignment by stable ID in the authorized pages.

**Usage**

```text
mb access assignments view [OPTIONS] IDENTIFIER
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access assignments view f6cce546-f39c-444e-9d01-65ab4af16c7a --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

### `mb access bootstrap`

Stage the first admin locally. No session is issued.

**Usage**

```text
mb access bootstrap [OPTIONS]
```

**Options**

- `--email VALUE`: First admin address. Required.
- `--provider VALUE`: Provider that proves ownership. Required.
- `--if-needed`: Keep an existing live dev claim; requires both dev locks. Default: `false`.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access bootstrap --email a@x.test --provider oidc --dry-run --json
```

**Refusal codes**

`access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

### access invitations

#### `mb access invitations create`

Create an address grant with manual delivery. No email is sent.

**Usage**

```text
mb access invitations create [OPTIONS]
```

**Options**

- `--email VALUE`: Address that must prove provider ownership. Required.
- `--provider VALUE`: Sign-in provider. Required.
- `--role VALUE`: Replacement role; repeat for each role. Required.
- `--attributes VALUE`: JSON file of attributes, each a string array or one number, the most the person may, like {"markets": ["DK"], "refund_limit": 1000}; default is an empty object.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--preview`: Ask the deployment what the change would open in the project's apps, for whom, and who is told; change nothing. Needs a login, not access:write. Not with --dry-run. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access invitations create --email a@x.test --provider oidc --role viewer
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

#### `mb access invitations list`

List pending address invitations, including expiry.

**Usage**

```text
mb access invitations list [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--limit VALUE`: Page size, from 1 to 200. Default: `50`.
- `--cursor VALUE`: Cursor from the previous page.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access invitations list --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

#### `mb access invitations revoke`

Revoke an invitation at its displayed revision. Repeats are safe.

**Usage**

```text
mb access invitations revoke [OPTIONS] IDENTIFIER
```

**Options**

- `--revision VALUE`: Current displayed revision; stale revisions refuse. Required.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--preview`: Ask the deployment what the change would open in the project's apps, for whom, and who is told; change nothing. Needs a login, not access:write. Not with --dry-run. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access invitations revoke ID --revision 1 --dry-run --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

#### `mb access invitations view`

Find a pending invitation by stable ID in the authorized pages.

**Usage**

```text
mb access invitations view [OPTIONS] IDENTIFIER
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access invitations view f6cce546-f39c-444e-9d01-65ab4af16c7a --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

### `mb access password-link`

Issue a one-time set-password link for a person who signs in with a password.

**Usage**

```text
mb access password-link [OPTIONS] EMAIL
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access password-link person@example.com --dry-run --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

### `mb access pause`

Stop an app or a connection at once, for everyone. Repeats are safe.

**Usage**

```text
mb access pause [OPTIONS] KIND NAME
```

**Options**

- `--reason VALUE`: Why: one line, at most 200 characters, for those who can read Access or the audit log.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access pause connection shop --reason "Double orders" --dry-run --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

### `mb access pauses`

List the project's apps and connections, and which are paused by whom and why.

**Usage**

```text
mb access pauses [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access pauses --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

### access people

#### `mb access people actions`

Show what one person may do with each action now, and through which role.

**Usage**

```text
mb access people actions [OPTIONS] PERSON
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access people actions person@example.com --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

#### `mb access people explain`

Show what one person can do now, and which of their roles gives it.

**Usage**

```text
mb access people explain [OPTIONS] PERSON
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access people explain person@example.com --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

#### `mb access people list`

List people visible to the signed-in administrator.

**Usage**

```text
mb access people list [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--limit VALUE`: Page size, from 1 to 200. Default: `50`.
- `--cursor VALUE`: Cursor from the previous page.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access people list --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

#### `mb access people suspend`

Suspend sign-in and revoke the person's connections. Repeats are safe.

**Usage**

```text
mb access people suspend [OPTIONS] IDENTIFIER
```

**Options**

- `--reason VALUE`: Audit reason for suspension. Required.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--preview`: Ask the deployment what the change would open in the project's apps, for whom, and who is told; change nothing. Needs a login, not access:write. Not with --dry-run. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access people suspend person_id --reason "Operator request" --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

#### `mb access people unsuspend`

Restore sign-in eligibility. Repeats are safe.

**Usage**

```text
mb access people unsuspend [OPTIONS] IDENTIFIER
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--preview`: Ask the deployment what the change would open in the project's apps, for whom, and who is told; change nothing. Needs a login, not access:write. Not with --dry-run. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access people unsuspend person_id --dry-run --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

#### `mb access people view`

Find a person by ID in the authorized people pages.

**Usage**

```text
mb access people view [OPTIONS] IDENTIFIER
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access people view person_id --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

### access policies

#### `mb access policies new`

Write an action's own Cerbos policy and its test, to change into your rule.

**Usage**

```text
mb access policies new [OPTIONS] NAME
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access policies new refund --json
```

**Refusal codes**

`access.policy_exists`, `access.policy_name`, `project.unusable`, `filesystem.error`, `brand.symlink`, `usage`.

#### `mb access policies sync`

Copy the core's access policies and their tests over the project's.

**Usage**

```text
mb access policies sync [OPTIONS]
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.
- `--overwrite VALUE`: A shipped file the project changed to replace, as access/policies/<name>; repeat for each.

**Example**

```bash
mb access policies sync --dry-run --json
```

**Refusal codes**

`project.unusable`, `filesystem.error`, `brand.symlink`, `access.policies_overwrite`, `usage`.

### `mb access recover-admin`

Add a local pending admin claim while preserving initialized state and anchors.

**Usage**

```text
mb access recover-admin [OPTIONS]
```

**Options**

- `--email VALUE`: Recovery admin address. Required.
- `--provider VALUE`: Provider that proves ownership. Required.
- `--reason VALUE`: Operator's audited recovery reason. Required.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access recover-admin --email a@x.test --provider oidc --reason recovery
```

**Refusal codes**

`access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

### `mb access resume`

Let a paused app or connection work again. Repeats are safe.

**Usage**

```text
mb access resume [OPTIONS] KIND NAME
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access resume app purchasing --dry-run --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

### `mb access roles`

List the roles access can be given with, and what each opens by itself.

**Usage**

```text
mb access roles [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access roles --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

### `mb access test`

Read the conditional address match report; never grants access.

**Usage**

```text
mb access test [OPTIONS]
```

**Options**

- `--email VALUE`: Address to preview conditionally. Required.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access test --email person@example.com --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

### `mb access title`

Set a person's title as an admin with access:write.

**Usage**

```text
mb access title [OPTIONS] EMAIL TITLE
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb access title person@example.com "Finance lead" --dry-run --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

## actions

### `mb actions can`

Say whether someone may run an action with these values, and which rule says so.

**Usage**

```text
mb actions can [OPTIONS] NAME
```

**Options**

- `--role VALUE`: A role they hold; repeat for each. Required.
- `--attr VALUE`: name=a,b: an assigned value, as a list of text; name= for none, name=[] for an empty list; repeat.
- `--number VALUE`: name=1000: an assigned value that is a number; name= for none; repeat.
- `--field VALUE`: name=value: what they type; name= for none; repeat.
- `--row VALUE`: name=value: a column of the row under decide_on; name= for one that is empty or masked; repeat.
- `--total VALUE`: name=4200: what counts in a total before this press, in the unit of this row; its own amount is added; repeat.
- `--email VALUE`: The address their sign-in verified; '' for none.
- `--id VALUE`: Their id, for a policy that reads it.
- `--via VALUE`: The door they come through. Default: browser, or api for a service account.
- `--service-account`: Ask for a service account. Default: `false`.
- `--does VALUE`: What the request does, for an action on a record. Default: a new one.
- `--project VALUE`: A folder in the project. Default: the working directory.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb actions can refund --role support --attr markets=DK
```

**Refusal codes**

`actions.cerbos_unavailable`, `actions.everyone_invalid`, `actions.outside_within`, `actions.policy_invalid`, `actions.policy_missing`, `actions.refused`, `actions.unknown`, `actions.value_missing`, `usage`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

### `mb actions continue`

Go on with your own send that stopped halfway, from where it stopped.

**Usage**

```text
mb actions continue [OPTIONS] SEND_ID
```

**Options**

- `--press-id VALUE`: The UUID of an earlier run whose answer was lost, to repeat it safely. A new one is made when left out.
- `--confirm VALUE`: What a refused or dry-run delete asked to be sent back.
- `--confirm-row VALUE`: The digest of the row's name and values that a refused or dry run printed.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb actions continue <send_id> --dry-run --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `actions.batch_duplicate`, `actions.batch_size`, `actions.choice_not_fetched`, `actions.row_unknown`, `action_not_found`, `actions.field_unknown`, `actions.field_required`, `actions.connection_not_yet`, `actions.press_id_required`, `actions.press_reused`, `actions.not_approved`, `actions.not_continued`, `actions.outcome_unknown`, `actions.outside_within`, `actions.paused`, `actions.key_held`, `actions.row_changed`, `actions.row_held`, `actions.row_too_large`, `actions.row_unconfirmed`, `actions.row_unsendable`, `actions.unconfirmed`, `records.field_unknown`, `records.field_required`, `records.field_type`, `records.field_too_long`, `records.field_out_of_range`, `records.field_scale`, `records.choice_unknown`, `records.choice_count`, `records.choice_repeated`, `records.person_unknown`, `records.type_retired`, `records.type_unknown`, `records.target_invalid`, `records.record_unknown`, `records.edit_own`, `records.edit_none`, `records.follow_up_action_required`, `records.period_taken`, `records.split_and_total`, `records.split_conflict`, `records.split_value_case`, `records.metric_qualified`, `records.filter_form`, `records.filter_not_choice`, `records.filter_value`, `records.find_period_type`, `records.find_needs_metric`, `records.cursor_invalid`, `records.period_overlaps`, `records.days_incomplete`, `records.replace_uncovered`, `records.period_closed`, `records.period_closed_has_target`, `usage`.

### `mb actions list`

List actions from the local project's files, with what each does.

**Usage**

```text
mb actions list [OPTIONS]
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb actions list --json
```

**Refusal codes**

`project.unusable`, `filesystem.error`, `usage`.

### `mb actions options`

Print the choices of a field with options_from.

**Usage**

```text
mb actions options [OPTIONS] NAME FIELD
```

**Options**

- `--entity-key VALUE`: The row's key, where the read starts from a row.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb actions options add_member list --json
```

**Refusal codes**

`project.unusable`, `filesystem.error`, `usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `actions.batch_duplicate`, `actions.batch_size`, `actions.choice_not_fetched`, `actions.row_unknown`, `action_not_found`, `actions.field_unknown`, `actions.field_required`, `actions.connection_not_yet`, `actions.press_id_required`, `actions.press_reused`, `actions.not_approved`, `actions.not_continued`, `actions.outcome_unknown`, `actions.outside_within`, `actions.paused`, `actions.key_held`, `actions.row_changed`, `actions.row_held`, `actions.row_too_large`, `actions.row_unconfirmed`, `actions.row_unsendable`, `actions.unconfirmed`, `records.field_unknown`, `records.field_required`, `records.field_type`, `records.field_too_long`, `records.field_out_of_range`, `records.field_scale`, `records.choice_unknown`, `records.choice_count`, `records.choice_repeated`, `records.person_unknown`, `records.type_retired`, `records.type_unknown`, `records.target_invalid`, `records.record_unknown`, `records.edit_own`, `records.edit_none`, `records.follow_up_action_required`, `records.period_taken`, `records.split_and_total`, `records.split_conflict`, `records.split_value_case`, `records.metric_qualified`, `records.filter_form`, `records.filter_not_choice`, `records.filter_value`, `records.find_period_type`, `records.find_needs_metric`, `records.cursor_invalid`, `records.period_overlaps`, `records.days_incomplete`, `records.replace_uncovered`, `records.period_closed`, `records.period_closed_has_target`, `usage`.

### `mb actions run`

Run an action with your own sign-in, if its roles and its policy let you.

**Usage**

```text
mb actions run [OPTIONS] NAME
```

**Options**

- `--entity-key VALUE`: The row's key, for a new record or an action on a row, or the object's key in an app.
- `--metric VALUE`: Bare METRIC name for a new annotation, without its dataset.
- `--from VALUE`: First date (YYYY-MM-DD).
- `--to VALUE`: Last date of a range.
- `--narrow VALUE`: dimension=value; repeat as needed.
- `--field VALUE`: name=value as text; repeat for each field.
- `--json-field VALUE`: name=<json> for numbers, booleans and other JSON values; repeat.
- `--record-id VALUE`: Existing record to version or hide.
- `--hide`: Hide the existing record. Default: `false`.
- `--press-id VALUE`: The UUID of an earlier run whose answer was lost, to repeat it safely. A new one is made when left out.
- `--confirm VALUE`: What a refused or dry-run delete asked to be sent back.
- `--confirm-row VALUE`: The digest of the row's name and values that a refused or dry run, or `mb actions show`, printed.
- `--wait`: Wait until the person answers in their browser, or say how it stands now. Default: `true`.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb actions run add_note --entity-key P1 --field text=Called --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `actions.batch_duplicate`, `actions.batch_size`, `actions.choice_not_fetched`, `actions.row_unknown`, `action_not_found`, `actions.field_unknown`, `actions.field_required`, `actions.connection_not_yet`, `actions.press_id_required`, `actions.press_reused`, `actions.not_approved`, `actions.not_continued`, `actions.outcome_unknown`, `actions.outside_within`, `actions.paused`, `actions.key_held`, `actions.row_changed`, `actions.row_held`, `actions.row_too_large`, `actions.row_unconfirmed`, `actions.row_unsendable`, `actions.unconfirmed`, `records.field_unknown`, `records.field_required`, `records.field_type`, `records.field_too_long`, `records.field_out_of_range`, `records.field_scale`, `records.choice_unknown`, `records.choice_count`, `records.choice_repeated`, `records.person_unknown`, `records.type_retired`, `records.type_unknown`, `records.target_invalid`, `records.record_unknown`, `records.edit_own`, `records.edit_none`, `records.follow_up_action_required`, `records.period_taken`, `records.split_and_total`, `records.split_conflict`, `records.split_value_case`, `records.metric_qualified`, `records.filter_form`, `records.filter_not_choice`, `records.filter_value`, `records.find_period_type`, `records.find_needs_metric`, `records.cursor_invalid`, `records.period_overlaps`, `records.days_incomplete`, `records.replace_uncovered`, `records.period_closed`, `records.period_closed_has_target`, `usage`.

### `mb actions sent`

List what you sent through actions on a connection, a handler or an app.

**Usage**

```text
mb actions sent [OPTIONS]
```

**Options**

- `--everyone`: What everyone sent. Administrators only. Default: `false`.
- `--limit VALUE`: How many sends to a page. Default: `25`.
- `--cursor VALUE`: Continue from next_cursor.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb actions sent --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `actions.batch_duplicate`, `actions.batch_size`, `actions.choice_not_fetched`, `actions.row_unknown`, `action_not_found`, `actions.field_unknown`, `actions.field_required`, `actions.connection_not_yet`, `actions.press_id_required`, `actions.press_reused`, `actions.not_approved`, `actions.not_continued`, `actions.outcome_unknown`, `actions.outside_within`, `actions.paused`, `actions.key_held`, `actions.row_changed`, `actions.row_held`, `actions.row_too_large`, `actions.row_unconfirmed`, `actions.row_unsendable`, `actions.unconfirmed`, `records.field_unknown`, `records.field_required`, `records.field_type`, `records.field_too_long`, `records.field_out_of_range`, `records.field_scale`, `records.choice_unknown`, `records.choice_count`, `records.choice_repeated`, `records.person_unknown`, `records.type_retired`, `records.type_unknown`, `records.target_invalid`, `records.record_unknown`, `records.edit_own`, `records.edit_none`, `records.follow_up_action_required`, `records.period_taken`, `records.split_and_total`, `records.split_conflict`, `records.split_value_case`, `records.metric_qualified`, `records.filter_form`, `records.filter_not_choice`, `records.filter_value`, `records.find_period_type`, `records.find_needs_metric`, `records.cursor_invalid`, `records.period_overlaps`, `records.days_incomplete`, `records.replace_uncovered`, `records.period_closed`, `records.period_closed_has_target`, `usage`.

### `mb actions show`

Say what you may do with an action, before you try: "Amount at most 1,000 EUR.".

**Usage**

```text
mb actions show [OPTIONS] NAME
```

**Options**

- `--entity-key VALUE`: The key of one row: the limits then hold for that row.
- `--metric VALUE`: Bare METRIC name, for an action on a metric.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb actions show refund --entity-key 1001 --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `actions.batch_duplicate`, `actions.batch_size`, `actions.choice_not_fetched`, `actions.row_unknown`, `action_not_found`, `actions.field_unknown`, `actions.field_required`, `actions.connection_not_yet`, `actions.press_id_required`, `actions.press_reused`, `actions.not_approved`, `actions.not_continued`, `actions.outcome_unknown`, `actions.outside_within`, `actions.paused`, `actions.key_held`, `actions.row_changed`, `actions.row_held`, `actions.row_too_large`, `actions.row_unconfirmed`, `actions.row_unsendable`, `actions.unconfirmed`, `records.field_unknown`, `records.field_required`, `records.field_type`, `records.field_too_long`, `records.field_out_of_range`, `records.field_scale`, `records.choice_unknown`, `records.choice_count`, `records.choice_repeated`, `records.person_unknown`, `records.type_retired`, `records.type_unknown`, `records.target_invalid`, `records.record_unknown`, `records.edit_own`, `records.edit_none`, `records.follow_up_action_required`, `records.period_taken`, `records.split_and_total`, `records.split_conflict`, `records.split_value_case`, `records.metric_qualified`, `records.filter_form`, `records.filter_not_choice`, `records.filter_value`, `records.find_period_type`, `records.find_needs_metric`, `records.cursor_invalid`, `records.period_overlaps`, `records.days_incomplete`, `records.replace_uncovered`, `records.period_closed`, `records.period_closed_has_target`, `usage`.

### `mb actions status`

Read a connection action's status as its requester or an admin.

**Usage**

```text
mb actions status [OPTIONS] SEND_ID
```

**Options**

- `--wait`: Poll with backoff for up to 60 seconds. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb actions status <send_id> --wait --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `actions.batch_duplicate`, `actions.batch_size`, `actions.choice_not_fetched`, `actions.row_unknown`, `action_not_found`, `actions.field_unknown`, `actions.field_required`, `actions.connection_not_yet`, `actions.press_id_required`, `actions.press_reused`, `actions.not_approved`, `actions.not_continued`, `actions.outcome_unknown`, `actions.outside_within`, `actions.paused`, `actions.key_held`, `actions.row_changed`, `actions.row_held`, `actions.row_too_large`, `actions.row_unconfirmed`, `actions.row_unsendable`, `actions.unconfirmed`, `records.field_unknown`, `records.field_required`, `records.field_type`, `records.field_too_long`, `records.field_out_of_range`, `records.field_scale`, `records.choice_unknown`, `records.choice_count`, `records.choice_repeated`, `records.person_unknown`, `records.type_retired`, `records.type_unknown`, `records.target_invalid`, `records.record_unknown`, `records.edit_own`, `records.edit_none`, `records.follow_up_action_required`, `records.period_taken`, `records.split_and_total`, `records.split_conflict`, `records.split_value_case`, `records.metric_qualified`, `records.filter_form`, `records.filter_not_choice`, `records.filter_value`, `records.find_period_type`, `records.find_needs_metric`, `records.cursor_invalid`, `records.period_overlaps`, `records.days_incomplete`, `records.replace_uncovered`, `records.period_closed`, `records.period_closed_has_target`, `usage`.

### `mb actions test`

Run what an action sends against the answers in its test.

**Usage**

```text
mb actions test [OPTIONS] NAME
```

**Options**

- `--project VALUE`: A folder in the project. Default: the working directory.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb actions test create_product --json
```

**Refusal codes**

`actions.test_failed`, `actions.test_invalid`, `actions.test_missing`, `actions.unknown`, `scenarios.failed`, `scenarios.unknown_name`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

## agents

### `mb agents eval`

Grade fresh worktrees and save pass rate, tokens, cost, turns and duration.

**Usage**

```text
mb agents eval [OPTIONS]
```

**Options**

- `--task VALUE`: Folder name in stack/agent_evals/tasks/. Required.
- `--runs VALUE`: Repetitions per arm. Default: `3`.
- `--agent VALUE`: Headless coding agent. Default: `"claude"`.
- `--skills VALUE`: Place skills on, off, or compare both. Default: `"both"`.
- `--yes-spend`: Consent to the estimated model calls. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
MB_EVAL_TOKEN_CAP=5000000 mb agents eval --task discount_share --json
```

**Refusal codes**

`usage.conflict`, `check.run`, `check.eval_token_cap`, `secrets.not_set`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

## alerts

### `mb alerts create`

Activate an alert for yourself. --dry-run previews the request locally.

**Usage**

```text
mb alerts create [OPTIONS] METRIC
```

**Options**

- `--label VALUE`: Name shown in your notifications. Required.
- `--above VALUE`: Trigger above this value.
- `--below VALUE`: Trigger below this value.
- `--at-most VALUE`: With --above: stop at this value, which is included.
- `--at-least VALUE`: With --below: stop at this value, which is included.
- `--change VALUE`: Signed percentage, such as -10%.
- `--against VALUE`: Compare with prior_period or prior_year.
- `--grain VALUE`: Use day, week or month. Default: `"week"`.
- `--severity VALUE`: Use info, warning or critical. Default: `"warning"`.
- `--channel VALUE`: Repeat inbox, email or slack, or use none. Omit to inherit defaults.
- `--filter VALUE`: Keep rows whose dimension is this value, as model.field=value. Repeat the flag for more; the same field repeated means is one of. A comma is part of the value, not a list. A value with no rows in a period never triggers the alert.
- `--by VALUE`: Check each value of one dimension (model.field) on its own. A breakdown over 1000 values fails each check; filter it first.
- `--max-messages VALUE`: At most this many emails and this many Slack messages of the alert, per person and per calendar day, week or month, such as 3/week. none means no limit. The inbox always shows what was held back, unread.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb alerts create shop.sales --label "Sales drop" --change=-10% --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

### `mb alerts history`

Read who changed a team alert and its before and after conditions.

**Usage**

```text
mb alerts history [OPTIONS] ALERT_ID
```

**Options**

- `--team VALUE`: Team role. Required.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb alerts history ALERT_ID --team finance --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `alerts.not_team_editor`, `alerts.stale_revision`, `alerts.team_limit`, `alerts.no_change`, `alert_editors.not_member`, `alert_editors.unknown_team`, `usage`.

### `mb alerts list`

List personal, team and project rules with edit and mute status.

**Usage**

```text
mb alerts list [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb alerts list --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `alerts.not_team_editor`, `alerts.stale_revision`, `alerts.team_limit`, `alerts.no_change`, `alert_editors.not_member`, `alert_editors.unknown_team`, `usage`.

### `mb alerts mute`

Mute a team alert for yourself only. Example: mb alerts mute ALERT_ID --json

**Usage**

```text
mb alerts mute [OPTIONS] ALERT_ID
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb alerts mute ALERT_ID --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `alerts.not_team_editor`, `alerts.stale_revision`, `alerts.team_limit`, `alerts.no_change`, `alert_editors.not_member`, `alert_editors.unknown_team`, `usage`.

### `mb alerts preview`

Show how an alert would have fired over its last periods, as you.

**Usage**

```text
mb alerts preview [OPTIONS] [TARGET]
```

**Options**

- `--team`: TARGET is a team alert's id. Default: `false`.
- `--metric VALUE`: A draft's qualified dataset.metric, not saved.
- `--above VALUE`: Draft: trigger above this value.
- `--below VALUE`: Draft: trigger below this value.
- `--at-most VALUE`: Draft: with --above, stop at this value.
- `--at-least VALUE`: Draft: with --below, stop at this value.
- `--change VALUE`: Draft: signed percentage, such as -10%.
- `--against VALUE`: Draft: compare with prior_period or prior_year.
- `--grain VALUE`: Draft: day, week or month. Defaults to week.
- `--severity VALUE`: Draft: info, warning or critical. Defaults to warning.
- `--label VALUE`: Draft: the name its message would carry.
- `--filter VALUE`: Keep rows whose dimension is this value, as model.field=value. Repeat the flag for more; the same field repeated means is one of. A comma is part of the value, not a list. A value with no rows in a period never triggers the alert.
- `--by VALUE`: Check each value of one dimension (model.field) on its own. A breakdown over 1000 values fails each check; filter it first.
- `--periods VALUE`: How many complete periods back, 1 to 12. Default: `6`.
- `--period VALUE`: The first day (YYYY-MM-DD) of the latest period to read, as an alert's notification names it. Defaults to the latest complete one.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb alerts preview net_sales_down --json
```

**Refusal codes**

`usage`, `alerts.invalid_period`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

### `mb alerts recipients`

List active people for shared alerts, by name.

**Usage**

```text
mb alerts recipients [OPTIONS]
```

**Options**

- `--cursor VALUE`: Continue from next_cursor.
- `--email VALUE`: Find one person by their whole email address.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb alerts recipients --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

### `mb alerts remove`

Remove a personal alert or a team's alert for everyone.

**Usage**

```text
mb alerts remove [OPTIONS] ALERT_ID
```

**Options**

- `--team VALUE`: Team role; omit for personal.
- `--expect-revision VALUE`: Current team alert revision.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb alerts remove ALERT_ID --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `alerts.not_team_editor`, `alerts.stale_revision`, `alerts.team_limit`, `alerts.no_change`, `alert_editors.not_member`, `alert_editors.unknown_team`, `usage`.

### `mb alerts reset`

Start an alert over for its current period and check it again now.

**Usage**

```text
mb alerts reset [OPTIONS] ALERT_ID
```

**Options**

- `--team VALUE`: Team role; omit for personal.
- `--dry-run`: Ask the API whether the reset works; change nothing. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb alerts reset ALERT_ID --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `alerts.not_team_editor`, `alerts.stale_revision`, `alerts.project_alert`, `alerts.paused`, `alerts.being_checked`, `alerts.being_sent`, `alerts.reset_recently`, `usage`.

### `mb alerts set`

Create or change a team alert, or limit your own. Dry-run is local.

**Usage**

```text
mb alerts set [OPTIONS] [METRIC]
```

**Options**

- `--team VALUE`: Team role; required, except for a personal alert's limit.
- `--id VALUE`: Existing alert ID; a team's, or yours for a limit.
- `--expect-revision VALUE`: Current alert revision for a change.
- `--label VALUE`: Notification label; required on create.
- `--above VALUE`: Trigger above this value.
- `--below VALUE`: Trigger below this value.
- `--at-most VALUE`: With --above: stop at this value, which is included. A new condition replaces the old one, so repeat it to keep a range.
- `--at-least VALUE`: With --below: stop at this value, which is included. A new condition replaces the old one, so repeat it to keep a range.
- `--change VALUE`: Signed percentage, such as -10%.
- `--against VALUE`: prior_period or prior_year.
- `--grain VALUE`: day, week or month; week on create.
- `--severity VALUE`: info, warning or critical; warning on create.
- `--outside-expected`: Trigger outside the metric's expected range. Default: `false`.
- `--pause`: Pause an existing alert for everyone. Default: `false`.
- `--resume`: Resume an existing alert for everyone. Default: `false`.
- `--filter VALUE`: Keep rows whose dimension is this value, as model.field=value. Repeat the flag for more; the same field repeated means is one of. A comma is part of the value, not a list. A value with no rows in a period never triggers the alert. On a change, the filters you give replace all.
- `--no-filters`: Remove every filter on a change. Default: `false`.
- `--by VALUE`: Check each value of one dimension (model.field) on its own. A breakdown over 1000 values fails each check; filter it first.
- `--no-by`: Remove the breakdown on a change. Default: `false`.
- `--max-messages VALUE`: At most this many emails and this many Slack messages of the alert, per person and per calendar day, week or month, such as 3/week. none means no limit. The inbox always shows what was held back, unread.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb alerts set shop.sales --team finance --label Sales --below 38 --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `alerts.not_team_editor`, `alerts.stale_revision`, `alerts.team_limit`, `alerts.no_change`, `alert_editors.not_member`, `alert_editors.unknown_team`, `usage`.

### `mb alerts test`

Evaluate now through the API as each recipient. Requires admin permission.

**Usage**

```text
mb alerts test [OPTIONS] RULE
```

**Options**

- `--as VALUE`: Show the preview for this recipient's email.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb alerts test net_sales_down --dry-run --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

### `mb alerts unmute`

Unmute a team alert for yourself. Example: mb alerts unmute ALERT_ID --json

**Usage**

```text
mb alerts unmute [OPTIONS] ALERT_ID
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb alerts unmute ALERT_ID --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `alerts.not_team_editor`, `alerts.stale_revision`, `alerts.team_limit`, `alerts.no_change`, `alert_editors.not_member`, `alert_editors.unknown_team`, `usage`.

## apps

### `mb apps feed`

Write the models and the dataset that make metrics of an app's feeds.

**Usage**

```text
mb apps feed [OPTIONS] NAME
```

**Options**

- `--domain VALUE`: The domain of access/domains.yml the datasets are in. It decides who reads them, so it is asked for and not guessed.
- `--feed VALUE`: A feed to write. Repeat it. Left out: every one.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb apps feed purchasing --domain supply --dry-run --json
```

**Refusal codes**

`apps.invalid`, `apps.not_found`, `repository.not_found`, `project.unusable`, `filesystem.error`, `apps.exists`, `apps.feed_untagged_personal`, `apps.secret_missing`, `apps.unknown_column`, `apps.unknown_policy_tag`, `domains.invalid`, `domains.undeclared`, `usage`.

### `mb apps list`

List the apps in apps/ with their screens and the roles that may open them.

**Usage**

```text
mb apps list [OPTIONS]
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb apps list --json
```

**Refusal codes**

`apps.invalid`, `apps.not_found`, `repository.not_found`, `project.unusable`, `filesystem.error`, `usage`.

### `mb apps new`

Declare an app with its own backend in apps/NAME.yml, and start its code.

**Usage**

```text
mb apps new [OPTIONS] NAME
```

**Options**

- `--starter VALUE`: Also copy a working app to this new or empty folder outside the project's own: an order app with a server that checks the person, a pretend supplier and its tests, in TypeScript.
- `--origin VALUE`: Where the app will run, such as https://purchasing.example.com.
- `--owner VALUE`: The email address of who answers for the app.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb apps new purchasing --starter ../purchasing --json
```

**Refusal codes**

`apps.invalid`, `apps.not_found`, `repository.not_found`, `project.unusable`, `filesystem.error`, `apps.exists`, `apps.name_taken`, `apps.origin_invalid`, `apps.origin_not_bare`, `apps.origin_not_https`, `apps.origin_shared`, `apps.starter_folder`, `usage`.

### `mb apps preview`

Take pictures of an app in the shell, at four sizes, light and dark.

**Usage**

```text
mb apps preview [OPTIONS] NAME
```

**Options**

- `--role VALUE`: Look as a dev person who holds this role. Left out: the dev admin.
- `--path VALUE`: Another of the app's addresses, such as /orders/PO-1042.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb apps preview purchasing --json
```

**Refusal codes**

`apps.invalid`, `apps.not_found`, `repository.not_found`, `project.unusable`, `filesystem.error`, `apps.not_answering`, `apps.preview_not_installed`, `apps.preview_no_address`, `apps.preview_not_local`, `apps.preview_no_holder`, `apps.preview_no_frame`, `apps.preview_font_missing`, `dev.refused`, `dev.remote_target`, `dev.stack_stopped`, `kit.render.contrast`, `kit.render.overflow`, `kit.render.error`, `usage.conflict`, `usage`.

### `mb apps show`

Show who can do what in an app, and what it reads, feeds and accepts.

**Usage**

```text
mb apps show [OPTIONS] NAME
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb apps show purchasing --json
```

**Refusal codes**

`apps.invalid`, `apps.not_found`, `repository.not_found`, `project.unusable`, `filesystem.error`, `usage`.

### `mb apps try`

Send an app's operation to the app running on this machine, as an action would.

**Usage**

```text
mb apps try [OPTIONS] NAME [OPERATION]
```

**Options**

- `--object VALUE`: The key of the object it is about.
- `--field VALUE`: A field as name=value. Repeat it.
- `--attribute VALUE`: An assigned value of the invented person, as name=a,b. Repeat it.
- `--expect VALUE`: done: one signed send, which the app must answer 2xx. refused: the sends it must refuse, and a repeat it must answer as the first. Default: `"done"`.
- `--app VALUE`: Where the app runs here, as mb dev up takes it: NAME=http://NAME.localhost:PORT, or the origin alone.
- `--queued`: Deliver what was pressed on this checkout's development stack and still waits for this app. Default: `false`.
- `--watch`: With --queued: go on delivering each press until stopped. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. With --watch, one a line, for each send. Default: `false`.

**Example**

```bash
mb apps try purchasing receive_order --object PO-1042 --json
```

**Refusal codes**

`apps.invalid`, `apps.not_found`, `repository.not_found`, `project.unusable`, `filesystem.error`, `apps.not_answering`, `apps.try_not_local`, `apps.try_no_key`, `apps.try_unexpected`, `dev.refused`, `dev.remote_target`, `dev.stack_stopped`, `usage.conflict`, `usage`.

### `mb apps verify`

Check a running app against its file, changing nothing and holding no secret.

**Usage**

```text
mb apps verify [OPTIONS] NAME
```

**Options**

- `--url VALUE`: Where the app runs, when that is not the origin in its file: a staging address, or http://NAME.localhost:PORT on this machine.
- `--stack VALUE`: The address of the Metrics Book the app opens in. With it, frame-ancestors must name that address and no other.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb apps verify purchasing --stack https://metrics.example.com --json
```

**Refusal codes**

`apps.invalid`, `apps.not_found`, `repository.not_found`, `project.unusable`, `filesystem.error`, `apps.frame_ancestors`, `apps.manifest_differs`, `apps.manifest_invalid`, `apps.not_answering`, `apps.origin_invalid`, `apps.token_accepted`, `remote.network`, `usage`.

## ask

### ask limits

#### `mb ask limits set`

Change the limits of AI spend using an administrator's limits:write grant.

**Usage**

```text
mb ask limits set [OPTIONS]
```

**Options**

- `--project-day VALUE`: The project's limit a day: a USD amount from 0 to 10000 with at most 6 decimals, or none.
- `--project-month VALUE`: The project's limit a month: a USD amount from 0 to 10000 with at most 6 decimals, or none.
- `--person-month VALUE`: What each person may spend a month: a USD amount from 0 to 10000 with at most 6 decimals, or none.
- `--person VALUE`: The email of one person, with --month.
- `--month VALUE`: That person's own limit a month: a USD amount from 0 to 10000 with at most 6 decimals, or none; default removes it.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb ask limits set --project-month 25 --dry-run
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

#### `mb ask limits show`

Read the limits of AI spend and what has been spent, as an administrator.

**Usage**

```text
mb ask limits show [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb ask limits show --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

## assistants

### `mb assistants can`

Say whether one person's assistants get a tool, and what says no where not.

**Usage**

```text
mb assistants can [OPTIONS] TOOL
```

**Options**

- `--as VALUE`: The person's address or ID. Required.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb assistants can approve_order --as buyer@example.com --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `assistants.tool_unknown`, `usage`.

### `mb assistants show`

List every tool the assistants of a role get, with its level.

**Usage**

```text
mb assistants show [OPTIONS]
```

**Options**

- `--role VALUE`: One role. Default: every role.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb assistants show --role buyer --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

### `mb assistants try`

List an app's tools as an assistant sees them, and call each with sample values.

**Usage**

```text
mb assistants try [OPTIONS] APP_NAME
```

**Options**

- `--role VALUE`: Try it as a dev person who holds this role. Default: the dev administrator.
- `--entity-key VALUE`: The row's key, for each tool that starts from a row.
- `--changes`: Call the tools at the level ask too. On a development stack that changes something at once. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb assistants try purchasing --role buyer --json
```

**Refusal codes**

`project.unusable`, `dev.refused`, `dev.stack_stopped`, `apps.preview_no_holder`, `assistants.tool_unknown`, `assistants.try_failed`, `usage`.

## auth

### `mb auth login`

Sign in with the same device flow as mb login.

**Usage**

```text
mb auth login [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--web`: Open the verified approval page in the system browser. Default: `false`.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb auth login --url https://metrics.example.com --web --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `auth.interrupted`, `usage`.

### `mb auth logout`

Remove this deployment's local device login; keep environment credentials.

**Usage**

```text
mb auth logout [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb auth logout --url https://metrics.example.com --dry-run --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

### `mb auth status`

Verify the selected credential online using the report list.

**Usage**

```text
mb auth status [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb auth status --url https://metrics.example.com --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

### `mb auth token`

Reveal the selected bearer credential for deliberate piping into another tool.

**Usage**

```text
mb auth token [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb auth token --url https://metrics.example.com --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

## blocks

### `mb blocks list`

List every built-in block with its inputs schema and example.

**Usage**

```text
mb blocks list [OPTIONS]
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb blocks list --json
```

**Refusal codes**

`filesystem.error`, `usage`.

## book

### `mb book coverage`

List the metrics no guide of the book names, by area, most important first.

**Usage**

```text
mb book coverage [OPTIONS]
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb book coverage --json
```

**Refusal codes**

`project.unusable`, `repository.not_found`, `usage`.

## brand

### `mb brand accent`

Set the accent: writes palettes/<project>.yml and names it in stack.yml.

**Usage**

```text
mb brand accent [OPTIONS] COLOUR
```

**Options**

- `--dark VALUE`: The accent for dark mode; derived when left out.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb brand accent "#0b6e4f" --json
```

**Refusal codes**

`accent_format`, `alert_editors.not_member`, `alert_editors.unknown_team`, `apps.contract_newer`, `apps.exists`, `apps.feed_type_changed`, `apps.feed_untagged_personal`, `apps.frame_ancestors`, `apps.guests_closed`, `apps.invalid`, `apps.live_no_metric`, `apps.live_not_served`, `apps.live_order`, `apps.live_repeated`, `apps.live_sort`, `apps.manifest_differs`, `apps.manifest_invalid`, `apps.masked_filter`, `apps.name_repeated`, `apps.name_taken`, `apps.not_answering`, `apps.not_found`, `apps.not_https`, `apps.open_conflict`, `apps.open_entity`, `apps.open_key`, `apps.open_not_entity_key`, `apps.origin_invalid`, `apps.origin_not_bare`, `apps.origin_not_https`, `apps.origin_shared`, `apps.owner_missing`, `apps.owner_unreviewed`, `apps.permission_unheld`, `apps.policies_outdated`, `apps.policy_invalid`, `apps.policy_untested`, `apps.preview_font_missing`, `apps.preview_no_address`, `apps.preview_no_frame`, `apps.preview_no_holder`, `apps.preview_not_installed`, `apps.preview_not_local`, `apps.provides_key`, `apps.redirect_invalid`, `apps.scope_not_allowed`, `apps.screen_unreachable`, `apps.secret_missing`, `apps.sensitive_for_everyone`, `apps.service_account_shared`, `apps.starter_folder`, `apps.token_accepted`, `apps.try_no_key`, `apps.try_not_local`, `apps.try_unexpected`, `apps.unknown_action`, `apps.unknown_app`, `apps.unknown_column`, `apps.unknown_dimension`, `apps.unknown_metric`, `apps.unknown_open`, `apps.unknown_page`, `apps.unknown_part`, `apps.unknown_permission`, `apps.unknown_policy`, `apps.unknown_policy_tag`, `apps.unknown_record_type`, `apps.unknown_role`, `apps.unknown_screen`, `apps.unknown_service_account`, `apps.unknown_view`, `apps.view_entity`, `apps.view_key`, `apps.view_limit`, `apps.view_takes`, `apps.wildcard`, `apps.write_without_mark`, `areas.metric_domain`, `areas.unknown_domain`, `areas.unknown_metric`, `asset_conflict`, `assistants.allow_without_effect`, `assistants.client_unproven`, `assistants.deny_by_role`, `assistants.hard_to_choose`, `assistants.level_not_fitting`, `assistants.metric_by_name`, `assistants.name_taken`, `assistants.never_asked`, `assistants.policies_outdated`, `assistants.run_not_allowed`, `assistants.sends_out`, `assistants.tool_unknown`, `assistants.try_failed`, `bad_document`, `benchmark_warehouse_bills`, `brand.component`, `brand.contrast`, `brand.default_mode`, `brand.default_mode_one_mode`, `brand.density`, `brand.font_block_faces`, `brand.font_family`, `brand.font_files`, `brand.font_name`, `brand.font_no_regular`, `brand.font_not_font`, `brand.font_too_large`, `brand.font_too_many`, `brand.font_twice`, `brand.icon_wide_logo`, `brand.labels`, `brand.logo.text`, `brand.look_key`, `brand.material`, `brand.material.opaque`, `brand.media_metadata`, `brand.modes`, `brand.outside_project`, `brand.radius`, `brand.rail.logo`, `brand.rail.palette`, `brand.reset_part`, `brand.shadow`, `brand.sign_in_image_missing`, `brand.sign_in_image_too_large`, `brand.sign_in_image_too_small`, `brand.sign_in_image_type`, `brand.sign_in_video_audio`, `brand.sign_in_video_missing`, `brand.sign_in_video_too_large`, `brand.sign_in_video_too_long`, `brand.sign_in_video_type`, `brand.sign_in_video_without_image`, `brand.source_not_regular`, `brand.source_unreadable`, `brand.svg.not_clean`, `brand.svg.processing_instruction`, `brand.symlink`, `brand.tracking`, `budgets.metric_unlisted`, `budgets.no_owner_tag`, `budgets.no_plan_metric`, `budgets.not_additive`, `budgets.owner_cannot_run`, `budgets.owner_tag_invalid`, `budgets.owner_tag_unlisted`, `budgets.policies_outdated`, `budgets.several_owner_tags`, `budgets.split_binding_conflict`, `budgets.split_not_a_dimension`, `budgets.split_not_in_plan`, `budgets.split_unlisted`, `chain_argument_unknown`, `chain_load_incomplete`, `chain_skip_load_invalid`, `currency_unknown`, `data_source_environment_reference`, `domains.changed`, `domains.compiled_outdated`, `domains.dataset_missing`, `domains.groups_stale`, `domains.invalid`, `domains.literal_restricted_read`, `domains.manifest_unavailable`, `domains.metric_mismatch`, `domains.misplaced`, `domains.policies_outdated`, `domains.restricted_exposed`, `domains.undeclared`, `domains.unknown`, `domains.unresolved_model`, `domains.unresolved_relation`, `entity_keys.unknown_field`, `entity_keys.unknown_page`, `entity_keys.untested`, `entity_keys.worked_out`, `font_unknown`, `image_format`, `image_missing`, `kit.block.duplicate`, `kit.block.foreign`, `kit.block.missing`, `kit.block.stale`, `kit.chart.stretched`, `kit.compose.glow`, `kit.compose.kpi_row`, `kit.compose.primary`, `kit.file.encoding`, `kit.literal.focus`, `kit.literal.font`, `kit.literal.motion`, `kit.literal.radius`, `kit.literal.shadow`, `kit.literal.size`, `kit.literal.space`, `kit.literal.weight`, `kit.look.duplicate`, `kit.look.foreign`, `kit.look.missing`, `kit.look.stale`, `kit.preview.failed`, `kit.preview.no_stack`, `kit.preview.pending`, `kit.preview.symlink`, `kit.preview.target`, `kit.render.chart_label`, `kit.render.clipped`, `kit.render.contrast`, `kit.render.error`, `kit.render.min_size`, `kit.render.overflow`, `kit.render.series`, `kit.render.tap`, `kit.render.zoom`, `kit.role.property`, `kit.variant.stale`, `labels.edit_unsafe`, `labels.invalid`, `labels.misplaced`, `labels.undeclared`, `labels.unknown`, `labels.unknown_resource`, `lake.catalog_missing`, `lake.location_refused`, `lake.option_refused`, `lake.setting_out_of_range`, `lane.arguments_invalid`, `load.scratch_ceiling`, `load_sources_invalid`, `local_uri_invalid`, `locale_invalid`, `map_tiles.archive_invalid`, `map_tiles.fetch_refused`, `map_tiles.places_invalid`, `map_tiles.setting_invalid`, `map_tiles.too_large`, `mark_not_square`, `marts.build_failed`, `marts.date_unordered`, `marts.differ`, `marts.extension_unpinned`, `marts.not_found`, `marts.out_not_empty`, `marts.path_glob`, `marts.unknown_column`, `marts.unreadable`, `metric_values.rows_no_key`, `metric_values.rows_repeat`, `metric_values.rows_two_way`, `metric_values.rows_unknown_model`, `metric_values.rows_unreachable`, `metric_values.rows_unused`, `model_description.only_grain`, `model_folder.no_readme`, `model_folder.readme_unusable`, `name_control_character`, `name_length`, `notifications.secret_missing`, `page.many_queries`, `page.too_many_queries`, `palette.categorical.chroma`, `palette.categorical.lightness`, `palette.categorical.separation.deutan`, `palette.categorical.separation.normal`, `palette.categorical.separation.protan`, `palette.contrast.change`, `palette.contrast.ink`, `palette.contrast.input`, `palette.contrast.mark`, `palette.contrast.text`, `palette.cycle`, `palette.grounds.order`, `palette.invalid`, `palette.report.colour`, `palette.report.duplicate`, `palette.report.missing`, `palette.report.stale`, `palette.role.missing`, `palette.sequential.order`, `palette.sidebar.rail`, `palette.unknown`, `partial_build_mart_unserved`, `partial_build_synced_mart_skipped`, `partial_build_unsupported`, `partial_build_view_skipped`, `pipelines.catalog_invalid`, `pipelines.column_conflict`, `pipelines.pseudonymize_key`, `pipelines.pseudonymize_value`, `pipelines.reserved_name`, `pipelines.resource_unknown`, `pipelines.settings_invalid`, `pipelines.source_database`, `pipelines.store_moved`, `png_invalid`, `png_too_large`, `png_too_small`, `png_unsupported`, `publish.lake_refused`, `publish.served_tables`, `quality.documentation_missing`, `quality.freshness_missing`, `quality.manifest_unavailable`, `quality.ownership_missing`, `quality.questions_not_all_served`, `quality.questions_not_local`, `quality.response_invalid`, `quality.tests_missing`, `rollback_before_upgrade`, `run.failed`, `schedule_source_unknown`, `schedule_sources_job`, `semantic.ai_context_unread`, `semantic.average_of_averages`, `semantic.bracket_open`, `semantic.breakdown_metric`, `semantic.file_linked`, `semantic.format_invalid`, `semantic.formula_other_dataset`, `semantic.importance_required`, `semantic.left_out_form`, `semantic.metric_link_spelling`, `semantic.moves_with_form`, `semantic.moves_with_repeated`, `semantic.moves_with_twice`, `semantic.name_shared`, `semantic.raw_sql_reads_beyond_arguments`, `semantic.read_it_by_unknown`, `semantic.section_aliases`, `semantic.section_comparison`, `semantic.section_form`, `semantic.section_generated`, `semantic.section_link_unknown`, `semantic.section_missing`, `semantic.section_short_name`, `semantic.section_wording`, `semantic.sql_not_kept`, `semantic.tag_count`, `semantic.tag_value`, `semantic.unique_source_other_fact`, `serving_directory_unsafe`, `serving_limits_invalid`, `serving_manifest_unsupported`, `serving_retirement_unreadable`, `sign_in_line_control_character`, `sign_in_line_length`, `social_size`, `stack_invalid`, `state_baseline_missing`, `state_baseline_project_changed`, `state_baseline_unreadable`, `statement_footer_control_character`, `statement_footer_length`, `step.host_out_of_memory`, `step.out_of_memory`, `support_invalid`, `svg_attribute`, `svg_doctype`, `svg_element`, `svg_event_handler`, `svg_external_reference`, `svg_not_utf8`, `svg_not_xml`, `svg_reference_cycle`, `svg_root`, `svg_size_unknown`, `svg_style_url`, `svg_too_large`, `svg_use_limit`, `svg_value`, `time_zone_unknown`, `transform_full_refresh_invalid`, `transform_selector_invalid`, `unknown_field`, `value_descriptions.hidden`, `value_descriptions.key_collision`, `value_descriptions.link`, `value_descriptions.not_text`, `value_descriptions.shape`, `value_descriptions.text`, `value_descriptions.two_sources`, `value_descriptions.unknown_field`, `value_descriptions.unquoted_key`, `week_starts_unknown`, `project.unusable`, `usage`.

### `mb brand apply`

Set the whole brand from one document, all of it or none of it.

**Usage**

```text
mb brand apply [OPTIONS] DOCUMENT
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb brand apply brand.yml --dry-run --json
```

**Refusal codes**

`accent_format`, `alert_editors.not_member`, `alert_editors.unknown_team`, `apps.contract_newer`, `apps.exists`, `apps.feed_type_changed`, `apps.feed_untagged_personal`, `apps.frame_ancestors`, `apps.guests_closed`, `apps.invalid`, `apps.live_no_metric`, `apps.live_not_served`, `apps.live_order`, `apps.live_repeated`, `apps.live_sort`, `apps.manifest_differs`, `apps.manifest_invalid`, `apps.masked_filter`, `apps.name_repeated`, `apps.name_taken`, `apps.not_answering`, `apps.not_found`, `apps.not_https`, `apps.open_conflict`, `apps.open_entity`, `apps.open_key`, `apps.open_not_entity_key`, `apps.origin_invalid`, `apps.origin_not_bare`, `apps.origin_not_https`, `apps.origin_shared`, `apps.owner_missing`, `apps.owner_unreviewed`, `apps.permission_unheld`, `apps.policies_outdated`, `apps.policy_invalid`, `apps.policy_untested`, `apps.preview_font_missing`, `apps.preview_no_address`, `apps.preview_no_frame`, `apps.preview_no_holder`, `apps.preview_not_installed`, `apps.preview_not_local`, `apps.provides_key`, `apps.redirect_invalid`, `apps.scope_not_allowed`, `apps.screen_unreachable`, `apps.secret_missing`, `apps.sensitive_for_everyone`, `apps.service_account_shared`, `apps.starter_folder`, `apps.token_accepted`, `apps.try_no_key`, `apps.try_not_local`, `apps.try_unexpected`, `apps.unknown_action`, `apps.unknown_app`, `apps.unknown_column`, `apps.unknown_dimension`, `apps.unknown_metric`, `apps.unknown_open`, `apps.unknown_page`, `apps.unknown_part`, `apps.unknown_permission`, `apps.unknown_policy`, `apps.unknown_policy_tag`, `apps.unknown_record_type`, `apps.unknown_role`, `apps.unknown_screen`, `apps.unknown_service_account`, `apps.unknown_view`, `apps.view_entity`, `apps.view_key`, `apps.view_limit`, `apps.view_takes`, `apps.wildcard`, `apps.write_without_mark`, `areas.metric_domain`, `areas.unknown_domain`, `areas.unknown_metric`, `asset_conflict`, `assistants.allow_without_effect`, `assistants.client_unproven`, `assistants.deny_by_role`, `assistants.hard_to_choose`, `assistants.level_not_fitting`, `assistants.metric_by_name`, `assistants.name_taken`, `assistants.never_asked`, `assistants.policies_outdated`, `assistants.run_not_allowed`, `assistants.sends_out`, `assistants.tool_unknown`, `assistants.try_failed`, `bad_document`, `benchmark_warehouse_bills`, `brand.component`, `brand.contrast`, `brand.default_mode`, `brand.default_mode_one_mode`, `brand.density`, `brand.font_block_faces`, `brand.font_family`, `brand.font_files`, `brand.font_name`, `brand.font_no_regular`, `brand.font_not_font`, `brand.font_too_large`, `brand.font_too_many`, `brand.font_twice`, `brand.icon_wide_logo`, `brand.labels`, `brand.logo.text`, `brand.look_key`, `brand.material`, `brand.material.opaque`, `brand.media_metadata`, `brand.modes`, `brand.outside_project`, `brand.radius`, `brand.rail.logo`, `brand.rail.palette`, `brand.reset_part`, `brand.shadow`, `brand.sign_in_image_missing`, `brand.sign_in_image_too_large`, `brand.sign_in_image_too_small`, `brand.sign_in_image_type`, `brand.sign_in_video_audio`, `brand.sign_in_video_missing`, `brand.sign_in_video_too_large`, `brand.sign_in_video_too_long`, `brand.sign_in_video_type`, `brand.sign_in_video_without_image`, `brand.source_not_regular`, `brand.source_unreadable`, `brand.svg.not_clean`, `brand.svg.processing_instruction`, `brand.symlink`, `brand.tracking`, `budgets.metric_unlisted`, `budgets.no_owner_tag`, `budgets.no_plan_metric`, `budgets.not_additive`, `budgets.owner_cannot_run`, `budgets.owner_tag_invalid`, `budgets.owner_tag_unlisted`, `budgets.policies_outdated`, `budgets.several_owner_tags`, `budgets.split_binding_conflict`, `budgets.split_not_a_dimension`, `budgets.split_not_in_plan`, `budgets.split_unlisted`, `chain_argument_unknown`, `chain_load_incomplete`, `chain_skip_load_invalid`, `currency_unknown`, `data_source_environment_reference`, `domains.changed`, `domains.compiled_outdated`, `domains.dataset_missing`, `domains.groups_stale`, `domains.invalid`, `domains.literal_restricted_read`, `domains.manifest_unavailable`, `domains.metric_mismatch`, `domains.misplaced`, `domains.policies_outdated`, `domains.restricted_exposed`, `domains.undeclared`, `domains.unknown`, `domains.unresolved_model`, `domains.unresolved_relation`, `entity_keys.unknown_field`, `entity_keys.unknown_page`, `entity_keys.untested`, `entity_keys.worked_out`, `font_unknown`, `image_format`, `image_missing`, `kit.block.duplicate`, `kit.block.foreign`, `kit.block.missing`, `kit.block.stale`, `kit.chart.stretched`, `kit.compose.glow`, `kit.compose.kpi_row`, `kit.compose.primary`, `kit.file.encoding`, `kit.literal.focus`, `kit.literal.font`, `kit.literal.motion`, `kit.literal.radius`, `kit.literal.shadow`, `kit.literal.size`, `kit.literal.space`, `kit.literal.weight`, `kit.look.duplicate`, `kit.look.foreign`, `kit.look.missing`, `kit.look.stale`, `kit.preview.failed`, `kit.preview.no_stack`, `kit.preview.pending`, `kit.preview.symlink`, `kit.preview.target`, `kit.render.chart_label`, `kit.render.clipped`, `kit.render.contrast`, `kit.render.error`, `kit.render.min_size`, `kit.render.overflow`, `kit.render.series`, `kit.render.tap`, `kit.render.zoom`, `kit.role.property`, `kit.variant.stale`, `labels.edit_unsafe`, `labels.invalid`, `labels.misplaced`, `labels.undeclared`, `labels.unknown`, `labels.unknown_resource`, `lake.catalog_missing`, `lake.location_refused`, `lake.option_refused`, `lake.setting_out_of_range`, `lane.arguments_invalid`, `load.scratch_ceiling`, `load_sources_invalid`, `local_uri_invalid`, `locale_invalid`, `map_tiles.archive_invalid`, `map_tiles.fetch_refused`, `map_tiles.places_invalid`, `map_tiles.setting_invalid`, `map_tiles.too_large`, `mark_not_square`, `marts.build_failed`, `marts.date_unordered`, `marts.differ`, `marts.extension_unpinned`, `marts.not_found`, `marts.out_not_empty`, `marts.path_glob`, `marts.unknown_column`, `marts.unreadable`, `metric_values.rows_no_key`, `metric_values.rows_repeat`, `metric_values.rows_two_way`, `metric_values.rows_unknown_model`, `metric_values.rows_unreachable`, `metric_values.rows_unused`, `model_description.only_grain`, `model_folder.no_readme`, `model_folder.readme_unusable`, `name_control_character`, `name_length`, `notifications.secret_missing`, `page.many_queries`, `page.too_many_queries`, `palette.categorical.chroma`, `palette.categorical.lightness`, `palette.categorical.separation.deutan`, `palette.categorical.separation.normal`, `palette.categorical.separation.protan`, `palette.contrast.change`, `palette.contrast.ink`, `palette.contrast.input`, `palette.contrast.mark`, `palette.contrast.text`, `palette.cycle`, `palette.grounds.order`, `palette.invalid`, `palette.report.colour`, `palette.report.duplicate`, `palette.report.missing`, `palette.report.stale`, `palette.role.missing`, `palette.sequential.order`, `palette.sidebar.rail`, `palette.unknown`, `partial_build_mart_unserved`, `partial_build_synced_mart_skipped`, `partial_build_unsupported`, `partial_build_view_skipped`, `pipelines.catalog_invalid`, `pipelines.column_conflict`, `pipelines.pseudonymize_key`, `pipelines.pseudonymize_value`, `pipelines.reserved_name`, `pipelines.resource_unknown`, `pipelines.settings_invalid`, `pipelines.source_database`, `pipelines.store_moved`, `png_invalid`, `png_too_large`, `png_too_small`, `png_unsupported`, `publish.lake_refused`, `publish.served_tables`, `quality.documentation_missing`, `quality.freshness_missing`, `quality.manifest_unavailable`, `quality.ownership_missing`, `quality.questions_not_all_served`, `quality.questions_not_local`, `quality.response_invalid`, `quality.tests_missing`, `rollback_before_upgrade`, `run.failed`, `schedule_source_unknown`, `schedule_sources_job`, `semantic.ai_context_unread`, `semantic.average_of_averages`, `semantic.bracket_open`, `semantic.breakdown_metric`, `semantic.file_linked`, `semantic.format_invalid`, `semantic.formula_other_dataset`, `semantic.importance_required`, `semantic.left_out_form`, `semantic.metric_link_spelling`, `semantic.moves_with_form`, `semantic.moves_with_repeated`, `semantic.moves_with_twice`, `semantic.name_shared`, `semantic.raw_sql_reads_beyond_arguments`, `semantic.read_it_by_unknown`, `semantic.section_aliases`, `semantic.section_comparison`, `semantic.section_form`, `semantic.section_generated`, `semantic.section_link_unknown`, `semantic.section_missing`, `semantic.section_short_name`, `semantic.section_wording`, `semantic.sql_not_kept`, `semantic.tag_count`, `semantic.tag_value`, `semantic.unique_source_other_fact`, `serving_directory_unsafe`, `serving_limits_invalid`, `serving_manifest_unsupported`, `serving_retirement_unreadable`, `sign_in_line_control_character`, `sign_in_line_length`, `social_size`, `stack_invalid`, `state_baseline_missing`, `state_baseline_project_changed`, `state_baseline_unreadable`, `statement_footer_control_character`, `statement_footer_length`, `step.host_out_of_memory`, `step.out_of_memory`, `support_invalid`, `svg_attribute`, `svg_doctype`, `svg_element`, `svg_event_handler`, `svg_external_reference`, `svg_not_utf8`, `svg_not_xml`, `svg_reference_cycle`, `svg_root`, `svg_size_unknown`, `svg_style_url`, `svg_too_large`, `svg_use_limit`, `svg_value`, `time_zone_unknown`, `transform_full_refresh_invalid`, `transform_selector_invalid`, `unknown_field`, `value_descriptions.hidden`, `value_descriptions.key_collision`, `value_descriptions.link`, `value_descriptions.not_text`, `value_descriptions.shape`, `value_descriptions.text`, `value_descriptions.two_sources`, `value_descriptions.unknown_field`, `value_descriptions.unquoted_key`, `week_starts_unknown`, `project.unusable`, `usage`.

### `mb brand check`

Run only the brand and palette checks, each with the number it measured.

**Usage**

```text
mb brand check [OPTIONS]
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb brand check --json
```

**Refusal codes**

`accent_format`, `alert_editors.not_member`, `alert_editors.unknown_team`, `apps.contract_newer`, `apps.exists`, `apps.feed_type_changed`, `apps.feed_untagged_personal`, `apps.frame_ancestors`, `apps.guests_closed`, `apps.invalid`, `apps.live_no_metric`, `apps.live_not_served`, `apps.live_order`, `apps.live_repeated`, `apps.live_sort`, `apps.manifest_differs`, `apps.manifest_invalid`, `apps.masked_filter`, `apps.name_repeated`, `apps.name_taken`, `apps.not_answering`, `apps.not_found`, `apps.not_https`, `apps.open_conflict`, `apps.open_entity`, `apps.open_key`, `apps.open_not_entity_key`, `apps.origin_invalid`, `apps.origin_not_bare`, `apps.origin_not_https`, `apps.origin_shared`, `apps.owner_missing`, `apps.owner_unreviewed`, `apps.permission_unheld`, `apps.policies_outdated`, `apps.policy_invalid`, `apps.policy_untested`, `apps.preview_font_missing`, `apps.preview_no_address`, `apps.preview_no_frame`, `apps.preview_no_holder`, `apps.preview_not_installed`, `apps.preview_not_local`, `apps.provides_key`, `apps.redirect_invalid`, `apps.scope_not_allowed`, `apps.screen_unreachable`, `apps.secret_missing`, `apps.sensitive_for_everyone`, `apps.service_account_shared`, `apps.starter_folder`, `apps.token_accepted`, `apps.try_no_key`, `apps.try_not_local`, `apps.try_unexpected`, `apps.unknown_action`, `apps.unknown_app`, `apps.unknown_column`, `apps.unknown_dimension`, `apps.unknown_metric`, `apps.unknown_open`, `apps.unknown_page`, `apps.unknown_part`, `apps.unknown_permission`, `apps.unknown_policy`, `apps.unknown_policy_tag`, `apps.unknown_record_type`, `apps.unknown_role`, `apps.unknown_screen`, `apps.unknown_service_account`, `apps.unknown_view`, `apps.view_entity`, `apps.view_key`, `apps.view_limit`, `apps.view_takes`, `apps.wildcard`, `apps.write_without_mark`, `areas.metric_domain`, `areas.unknown_domain`, `areas.unknown_metric`, `asset_conflict`, `assistants.allow_without_effect`, `assistants.client_unproven`, `assistants.deny_by_role`, `assistants.hard_to_choose`, `assistants.level_not_fitting`, `assistants.metric_by_name`, `assistants.name_taken`, `assistants.never_asked`, `assistants.policies_outdated`, `assistants.run_not_allowed`, `assistants.sends_out`, `assistants.tool_unknown`, `assistants.try_failed`, `bad_document`, `benchmark_warehouse_bills`, `brand.component`, `brand.contrast`, `brand.default_mode`, `brand.default_mode_one_mode`, `brand.density`, `brand.font_block_faces`, `brand.font_family`, `brand.font_files`, `brand.font_name`, `brand.font_no_regular`, `brand.font_not_font`, `brand.font_too_large`, `brand.font_too_many`, `brand.font_twice`, `brand.icon_wide_logo`, `brand.labels`, `brand.logo.text`, `brand.look_key`, `brand.material`, `brand.material.opaque`, `brand.media_metadata`, `brand.modes`, `brand.outside_project`, `brand.radius`, `brand.rail.logo`, `brand.rail.palette`, `brand.reset_part`, `brand.shadow`, `brand.sign_in_image_missing`, `brand.sign_in_image_too_large`, `brand.sign_in_image_too_small`, `brand.sign_in_image_type`, `brand.sign_in_video_audio`, `brand.sign_in_video_missing`, `brand.sign_in_video_too_large`, `brand.sign_in_video_too_long`, `brand.sign_in_video_type`, `brand.sign_in_video_without_image`, `brand.source_not_regular`, `brand.source_unreadable`, `brand.svg.not_clean`, `brand.svg.processing_instruction`, `brand.symlink`, `brand.tracking`, `budgets.metric_unlisted`, `budgets.no_owner_tag`, `budgets.no_plan_metric`, `budgets.not_additive`, `budgets.owner_cannot_run`, `budgets.owner_tag_invalid`, `budgets.owner_tag_unlisted`, `budgets.policies_outdated`, `budgets.several_owner_tags`, `budgets.split_binding_conflict`, `budgets.split_not_a_dimension`, `budgets.split_not_in_plan`, `budgets.split_unlisted`, `chain_argument_unknown`, `chain_load_incomplete`, `chain_skip_load_invalid`, `currency_unknown`, `data_source_environment_reference`, `domains.changed`, `domains.compiled_outdated`, `domains.dataset_missing`, `domains.groups_stale`, `domains.invalid`, `domains.literal_restricted_read`, `domains.manifest_unavailable`, `domains.metric_mismatch`, `domains.misplaced`, `domains.policies_outdated`, `domains.restricted_exposed`, `domains.undeclared`, `domains.unknown`, `domains.unresolved_model`, `domains.unresolved_relation`, `entity_keys.unknown_field`, `entity_keys.unknown_page`, `entity_keys.untested`, `entity_keys.worked_out`, `font_unknown`, `image_format`, `image_missing`, `kit.block.duplicate`, `kit.block.foreign`, `kit.block.missing`, `kit.block.stale`, `kit.chart.stretched`, `kit.compose.glow`, `kit.compose.kpi_row`, `kit.compose.primary`, `kit.file.encoding`, `kit.literal.focus`, `kit.literal.font`, `kit.literal.motion`, `kit.literal.radius`, `kit.literal.shadow`, `kit.literal.size`, `kit.literal.space`, `kit.literal.weight`, `kit.look.duplicate`, `kit.look.foreign`, `kit.look.missing`, `kit.look.stale`, `kit.preview.failed`, `kit.preview.no_stack`, `kit.preview.pending`, `kit.preview.symlink`, `kit.preview.target`, `kit.render.chart_label`, `kit.render.clipped`, `kit.render.contrast`, `kit.render.error`, `kit.render.min_size`, `kit.render.overflow`, `kit.render.series`, `kit.render.tap`, `kit.render.zoom`, `kit.role.property`, `kit.variant.stale`, `labels.edit_unsafe`, `labels.invalid`, `labels.misplaced`, `labels.undeclared`, `labels.unknown`, `labels.unknown_resource`, `lake.catalog_missing`, `lake.location_refused`, `lake.option_refused`, `lake.setting_out_of_range`, `lane.arguments_invalid`, `load.scratch_ceiling`, `load_sources_invalid`, `local_uri_invalid`, `locale_invalid`, `map_tiles.archive_invalid`, `map_tiles.fetch_refused`, `map_tiles.places_invalid`, `map_tiles.setting_invalid`, `map_tiles.too_large`, `mark_not_square`, `marts.build_failed`, `marts.date_unordered`, `marts.differ`, `marts.extension_unpinned`, `marts.not_found`, `marts.out_not_empty`, `marts.path_glob`, `marts.unknown_column`, `marts.unreadable`, `metric_values.rows_no_key`, `metric_values.rows_repeat`, `metric_values.rows_two_way`, `metric_values.rows_unknown_model`, `metric_values.rows_unreachable`, `metric_values.rows_unused`, `model_description.only_grain`, `model_folder.no_readme`, `model_folder.readme_unusable`, `name_control_character`, `name_length`, `notifications.secret_missing`, `page.many_queries`, `page.too_many_queries`, `palette.categorical.chroma`, `palette.categorical.lightness`, `palette.categorical.separation.deutan`, `palette.categorical.separation.normal`, `palette.categorical.separation.protan`, `palette.contrast.change`, `palette.contrast.ink`, `palette.contrast.input`, `palette.contrast.mark`, `palette.contrast.text`, `palette.cycle`, `palette.grounds.order`, `palette.invalid`, `palette.report.colour`, `palette.report.duplicate`, `palette.report.missing`, `palette.report.stale`, `palette.role.missing`, `palette.sequential.order`, `palette.sidebar.rail`, `palette.unknown`, `partial_build_mart_unserved`, `partial_build_synced_mart_skipped`, `partial_build_unsupported`, `partial_build_view_skipped`, `pipelines.catalog_invalid`, `pipelines.column_conflict`, `pipelines.pseudonymize_key`, `pipelines.pseudonymize_value`, `pipelines.reserved_name`, `pipelines.resource_unknown`, `pipelines.settings_invalid`, `pipelines.source_database`, `pipelines.store_moved`, `png_invalid`, `png_too_large`, `png_too_small`, `png_unsupported`, `publish.lake_refused`, `publish.served_tables`, `quality.documentation_missing`, `quality.freshness_missing`, `quality.manifest_unavailable`, `quality.ownership_missing`, `quality.questions_not_all_served`, `quality.questions_not_local`, `quality.response_invalid`, `quality.tests_missing`, `rollback_before_upgrade`, `run.failed`, `schedule_source_unknown`, `schedule_sources_job`, `semantic.ai_context_unread`, `semantic.average_of_averages`, `semantic.bracket_open`, `semantic.breakdown_metric`, `semantic.file_linked`, `semantic.format_invalid`, `semantic.formula_other_dataset`, `semantic.importance_required`, `semantic.left_out_form`, `semantic.metric_link_spelling`, `semantic.moves_with_form`, `semantic.moves_with_repeated`, `semantic.moves_with_twice`, `semantic.name_shared`, `semantic.raw_sql_reads_beyond_arguments`, `semantic.read_it_by_unknown`, `semantic.section_aliases`, `semantic.section_comparison`, `semantic.section_form`, `semantic.section_generated`, `semantic.section_link_unknown`, `semantic.section_missing`, `semantic.section_short_name`, `semantic.section_wording`, `semantic.sql_not_kept`, `semantic.tag_count`, `semantic.tag_value`, `semantic.unique_source_other_fact`, `serving_directory_unsafe`, `serving_limits_invalid`, `serving_manifest_unsupported`, `serving_retirement_unreadable`, `sign_in_line_control_character`, `sign_in_line_length`, `social_size`, `stack_invalid`, `state_baseline_missing`, `state_baseline_project_changed`, `state_baseline_unreadable`, `statement_footer_control_character`, `statement_footer_length`, `step.host_out_of_memory`, `step.out_of_memory`, `support_invalid`, `svg_attribute`, `svg_doctype`, `svg_element`, `svg_event_handler`, `svg_external_reference`, `svg_not_utf8`, `svg_not_xml`, `svg_reference_cycle`, `svg_root`, `svg_size_unknown`, `svg_style_url`, `svg_too_large`, `svg_use_limit`, `svg_value`, `time_zone_unknown`, `transform_full_refresh_invalid`, `transform_selector_invalid`, `unknown_field`, `value_descriptions.hidden`, `value_descriptions.key_collision`, `value_descriptions.link`, `value_descriptions.not_text`, `value_descriptions.shape`, `value_descriptions.text`, `value_descriptions.two_sources`, `value_descriptions.unknown_field`, `value_descriptions.unquoted_key`, `week_starts_unknown`, `project.unusable`, `usage`.

### `mb brand font`

Set the typeface; without a name, list the choices.

**Usage**

```text
mb brand font [OPTIONS] [VALUE]
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb brand font ibm-plex-sans --json
```

**Refusal codes**

`accent_format`, `alert_editors.not_member`, `alert_editors.unknown_team`, `apps.contract_newer`, `apps.exists`, `apps.feed_type_changed`, `apps.feed_untagged_personal`, `apps.frame_ancestors`, `apps.guests_closed`, `apps.invalid`, `apps.live_no_metric`, `apps.live_not_served`, `apps.live_order`, `apps.live_repeated`, `apps.live_sort`, `apps.manifest_differs`, `apps.manifest_invalid`, `apps.masked_filter`, `apps.name_repeated`, `apps.name_taken`, `apps.not_answering`, `apps.not_found`, `apps.not_https`, `apps.open_conflict`, `apps.open_entity`, `apps.open_key`, `apps.open_not_entity_key`, `apps.origin_invalid`, `apps.origin_not_bare`, `apps.origin_not_https`, `apps.origin_shared`, `apps.owner_missing`, `apps.owner_unreviewed`, `apps.permission_unheld`, `apps.policies_outdated`, `apps.policy_invalid`, `apps.policy_untested`, `apps.preview_font_missing`, `apps.preview_no_address`, `apps.preview_no_frame`, `apps.preview_no_holder`, `apps.preview_not_installed`, `apps.preview_not_local`, `apps.provides_key`, `apps.redirect_invalid`, `apps.scope_not_allowed`, `apps.screen_unreachable`, `apps.secret_missing`, `apps.sensitive_for_everyone`, `apps.service_account_shared`, `apps.starter_folder`, `apps.token_accepted`, `apps.try_no_key`, `apps.try_not_local`, `apps.try_unexpected`, `apps.unknown_action`, `apps.unknown_app`, `apps.unknown_column`, `apps.unknown_dimension`, `apps.unknown_metric`, `apps.unknown_open`, `apps.unknown_page`, `apps.unknown_part`, `apps.unknown_permission`, `apps.unknown_policy`, `apps.unknown_policy_tag`, `apps.unknown_record_type`, `apps.unknown_role`, `apps.unknown_screen`, `apps.unknown_service_account`, `apps.unknown_view`, `apps.view_entity`, `apps.view_key`, `apps.view_limit`, `apps.view_takes`, `apps.wildcard`, `apps.write_without_mark`, `areas.metric_domain`, `areas.unknown_domain`, `areas.unknown_metric`, `asset_conflict`, `assistants.allow_without_effect`, `assistants.client_unproven`, `assistants.deny_by_role`, `assistants.hard_to_choose`, `assistants.level_not_fitting`, `assistants.metric_by_name`, `assistants.name_taken`, `assistants.never_asked`, `assistants.policies_outdated`, `assistants.run_not_allowed`, `assistants.sends_out`, `assistants.tool_unknown`, `assistants.try_failed`, `bad_document`, `benchmark_warehouse_bills`, `brand.component`, `brand.contrast`, `brand.default_mode`, `brand.default_mode_one_mode`, `brand.density`, `brand.font_block_faces`, `brand.font_family`, `brand.font_files`, `brand.font_name`, `brand.font_no_regular`, `brand.font_not_font`, `brand.font_too_large`, `brand.font_too_many`, `brand.font_twice`, `brand.icon_wide_logo`, `brand.labels`, `brand.logo.text`, `brand.look_key`, `brand.material`, `brand.material.opaque`, `brand.media_metadata`, `brand.modes`, `brand.outside_project`, `brand.radius`, `brand.rail.logo`, `brand.rail.palette`, `brand.reset_part`, `brand.shadow`, `brand.sign_in_image_missing`, `brand.sign_in_image_too_large`, `brand.sign_in_image_too_small`, `brand.sign_in_image_type`, `brand.sign_in_video_audio`, `brand.sign_in_video_missing`, `brand.sign_in_video_too_large`, `brand.sign_in_video_too_long`, `brand.sign_in_video_type`, `brand.sign_in_video_without_image`, `brand.source_not_regular`, `brand.source_unreadable`, `brand.svg.not_clean`, `brand.svg.processing_instruction`, `brand.symlink`, `brand.tracking`, `budgets.metric_unlisted`, `budgets.no_owner_tag`, `budgets.no_plan_metric`, `budgets.not_additive`, `budgets.owner_cannot_run`, `budgets.owner_tag_invalid`, `budgets.owner_tag_unlisted`, `budgets.policies_outdated`, `budgets.several_owner_tags`, `budgets.split_binding_conflict`, `budgets.split_not_a_dimension`, `budgets.split_not_in_plan`, `budgets.split_unlisted`, `chain_argument_unknown`, `chain_load_incomplete`, `chain_skip_load_invalid`, `currency_unknown`, `data_source_environment_reference`, `domains.changed`, `domains.compiled_outdated`, `domains.dataset_missing`, `domains.groups_stale`, `domains.invalid`, `domains.literal_restricted_read`, `domains.manifest_unavailable`, `domains.metric_mismatch`, `domains.misplaced`, `domains.policies_outdated`, `domains.restricted_exposed`, `domains.undeclared`, `domains.unknown`, `domains.unresolved_model`, `domains.unresolved_relation`, `entity_keys.unknown_field`, `entity_keys.unknown_page`, `entity_keys.untested`, `entity_keys.worked_out`, `font_unknown`, `image_format`, `image_missing`, `kit.block.duplicate`, `kit.block.foreign`, `kit.block.missing`, `kit.block.stale`, `kit.chart.stretched`, `kit.compose.glow`, `kit.compose.kpi_row`, `kit.compose.primary`, `kit.file.encoding`, `kit.literal.focus`, `kit.literal.font`, `kit.literal.motion`, `kit.literal.radius`, `kit.literal.shadow`, `kit.literal.size`, `kit.literal.space`, `kit.literal.weight`, `kit.look.duplicate`, `kit.look.foreign`, `kit.look.missing`, `kit.look.stale`, `kit.preview.failed`, `kit.preview.no_stack`, `kit.preview.pending`, `kit.preview.symlink`, `kit.preview.target`, `kit.render.chart_label`, `kit.render.clipped`, `kit.render.contrast`, `kit.render.error`, `kit.render.min_size`, `kit.render.overflow`, `kit.render.series`, `kit.render.tap`, `kit.render.zoom`, `kit.role.property`, `kit.variant.stale`, `labels.edit_unsafe`, `labels.invalid`, `labels.misplaced`, `labels.undeclared`, `labels.unknown`, `labels.unknown_resource`, `lake.catalog_missing`, `lake.location_refused`, `lake.option_refused`, `lake.setting_out_of_range`, `lane.arguments_invalid`, `load.scratch_ceiling`, `load_sources_invalid`, `local_uri_invalid`, `locale_invalid`, `map_tiles.archive_invalid`, `map_tiles.fetch_refused`, `map_tiles.places_invalid`, `map_tiles.setting_invalid`, `map_tiles.too_large`, `mark_not_square`, `marts.build_failed`, `marts.date_unordered`, `marts.differ`, `marts.extension_unpinned`, `marts.not_found`, `marts.out_not_empty`, `marts.path_glob`, `marts.unknown_column`, `marts.unreadable`, `metric_values.rows_no_key`, `metric_values.rows_repeat`, `metric_values.rows_two_way`, `metric_values.rows_unknown_model`, `metric_values.rows_unreachable`, `metric_values.rows_unused`, `model_description.only_grain`, `model_folder.no_readme`, `model_folder.readme_unusable`, `name_control_character`, `name_length`, `notifications.secret_missing`, `page.many_queries`, `page.too_many_queries`, `palette.categorical.chroma`, `palette.categorical.lightness`, `palette.categorical.separation.deutan`, `palette.categorical.separation.normal`, `palette.categorical.separation.protan`, `palette.contrast.change`, `palette.contrast.ink`, `palette.contrast.input`, `palette.contrast.mark`, `palette.contrast.text`, `palette.cycle`, `palette.grounds.order`, `palette.invalid`, `palette.report.colour`, `palette.report.duplicate`, `palette.report.missing`, `palette.report.stale`, `palette.role.missing`, `palette.sequential.order`, `palette.sidebar.rail`, `palette.unknown`, `partial_build_mart_unserved`, `partial_build_synced_mart_skipped`, `partial_build_unsupported`, `partial_build_view_skipped`, `pipelines.catalog_invalid`, `pipelines.column_conflict`, `pipelines.pseudonymize_key`, `pipelines.pseudonymize_value`, `pipelines.reserved_name`, `pipelines.resource_unknown`, `pipelines.settings_invalid`, `pipelines.source_database`, `pipelines.store_moved`, `png_invalid`, `png_too_large`, `png_too_small`, `png_unsupported`, `publish.lake_refused`, `publish.served_tables`, `quality.documentation_missing`, `quality.freshness_missing`, `quality.manifest_unavailable`, `quality.ownership_missing`, `quality.questions_not_all_served`, `quality.questions_not_local`, `quality.response_invalid`, `quality.tests_missing`, `rollback_before_upgrade`, `run.failed`, `schedule_source_unknown`, `schedule_sources_job`, `semantic.ai_context_unread`, `semantic.average_of_averages`, `semantic.bracket_open`, `semantic.breakdown_metric`, `semantic.file_linked`, `semantic.format_invalid`, `semantic.formula_other_dataset`, `semantic.importance_required`, `semantic.left_out_form`, `semantic.metric_link_spelling`, `semantic.moves_with_form`, `semantic.moves_with_repeated`, `semantic.moves_with_twice`, `semantic.name_shared`, `semantic.raw_sql_reads_beyond_arguments`, `semantic.read_it_by_unknown`, `semantic.section_aliases`, `semantic.section_comparison`, `semantic.section_form`, `semantic.section_generated`, `semantic.section_link_unknown`, `semantic.section_missing`, `semantic.section_short_name`, `semantic.section_wording`, `semantic.sql_not_kept`, `semantic.tag_count`, `semantic.tag_value`, `semantic.unique_source_other_fact`, `serving_directory_unsafe`, `serving_limits_invalid`, `serving_manifest_unsupported`, `serving_retirement_unreadable`, `sign_in_line_control_character`, `sign_in_line_length`, `social_size`, `stack_invalid`, `state_baseline_missing`, `state_baseline_project_changed`, `state_baseline_unreadable`, `statement_footer_control_character`, `statement_footer_length`, `step.host_out_of_memory`, `step.out_of_memory`, `support_invalid`, `svg_attribute`, `svg_doctype`, `svg_element`, `svg_event_handler`, `svg_external_reference`, `svg_not_utf8`, `svg_not_xml`, `svg_reference_cycle`, `svg_root`, `svg_size_unknown`, `svg_style_url`, `svg_too_large`, `svg_use_limit`, `svg_value`, `time_zone_unknown`, `transform_full_refresh_invalid`, `transform_selector_invalid`, `unknown_field`, `value_descriptions.hidden`, `value_descriptions.key_collision`, `value_descriptions.link`, `value_descriptions.not_text`, `value_descriptions.shape`, `value_descriptions.text`, `value_descriptions.two_sources`, `value_descriptions.unknown_field`, `value_descriptions.unquoted_key`, `week_starts_unknown`, `project.unusable`, `usage`.

### `mb brand locale`

Set how numbers read.

**Usage**

```text
mb brand locale [OPTIONS] VALUE
```

**Options**

- `--currency VALUE`: The default for money without a defined currency, like DKK. No conversion.
- `--week-starts VALUE`: The first day of the week.
- `--time-zone VALUE`: The IANA time zone the project's days end in, like Europe/Copenhagen.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb brand locale da-DK --currency DKK --json
```

**Refusal codes**

`accent_format`, `alert_editors.not_member`, `alert_editors.unknown_team`, `apps.contract_newer`, `apps.exists`, `apps.feed_type_changed`, `apps.feed_untagged_personal`, `apps.frame_ancestors`, `apps.guests_closed`, `apps.invalid`, `apps.live_no_metric`, `apps.live_not_served`, `apps.live_order`, `apps.live_repeated`, `apps.live_sort`, `apps.manifest_differs`, `apps.manifest_invalid`, `apps.masked_filter`, `apps.name_repeated`, `apps.name_taken`, `apps.not_answering`, `apps.not_found`, `apps.not_https`, `apps.open_conflict`, `apps.open_entity`, `apps.open_key`, `apps.open_not_entity_key`, `apps.origin_invalid`, `apps.origin_not_bare`, `apps.origin_not_https`, `apps.origin_shared`, `apps.owner_missing`, `apps.owner_unreviewed`, `apps.permission_unheld`, `apps.policies_outdated`, `apps.policy_invalid`, `apps.policy_untested`, `apps.preview_font_missing`, `apps.preview_no_address`, `apps.preview_no_frame`, `apps.preview_no_holder`, `apps.preview_not_installed`, `apps.preview_not_local`, `apps.provides_key`, `apps.redirect_invalid`, `apps.scope_not_allowed`, `apps.screen_unreachable`, `apps.secret_missing`, `apps.sensitive_for_everyone`, `apps.service_account_shared`, `apps.starter_folder`, `apps.token_accepted`, `apps.try_no_key`, `apps.try_not_local`, `apps.try_unexpected`, `apps.unknown_action`, `apps.unknown_app`, `apps.unknown_column`, `apps.unknown_dimension`, `apps.unknown_metric`, `apps.unknown_open`, `apps.unknown_page`, `apps.unknown_part`, `apps.unknown_permission`, `apps.unknown_policy`, `apps.unknown_policy_tag`, `apps.unknown_record_type`, `apps.unknown_role`, `apps.unknown_screen`, `apps.unknown_service_account`, `apps.unknown_view`, `apps.view_entity`, `apps.view_key`, `apps.view_limit`, `apps.view_takes`, `apps.wildcard`, `apps.write_without_mark`, `areas.metric_domain`, `areas.unknown_domain`, `areas.unknown_metric`, `asset_conflict`, `assistants.allow_without_effect`, `assistants.client_unproven`, `assistants.deny_by_role`, `assistants.hard_to_choose`, `assistants.level_not_fitting`, `assistants.metric_by_name`, `assistants.name_taken`, `assistants.never_asked`, `assistants.policies_outdated`, `assistants.run_not_allowed`, `assistants.sends_out`, `assistants.tool_unknown`, `assistants.try_failed`, `bad_document`, `benchmark_warehouse_bills`, `brand.component`, `brand.contrast`, `brand.default_mode`, `brand.default_mode_one_mode`, `brand.density`, `brand.font_block_faces`, `brand.font_family`, `brand.font_files`, `brand.font_name`, `brand.font_no_regular`, `brand.font_not_font`, `brand.font_too_large`, `brand.font_too_many`, `brand.font_twice`, `brand.icon_wide_logo`, `brand.labels`, `brand.logo.text`, `brand.look_key`, `brand.material`, `brand.material.opaque`, `brand.media_metadata`, `brand.modes`, `brand.outside_project`, `brand.radius`, `brand.rail.logo`, `brand.rail.palette`, `brand.reset_part`, `brand.shadow`, `brand.sign_in_image_missing`, `brand.sign_in_image_too_large`, `brand.sign_in_image_too_small`, `brand.sign_in_image_type`, `brand.sign_in_video_audio`, `brand.sign_in_video_missing`, `brand.sign_in_video_too_large`, `brand.sign_in_video_too_long`, `brand.sign_in_video_type`, `brand.sign_in_video_without_image`, `brand.source_not_regular`, `brand.source_unreadable`, `brand.svg.not_clean`, `brand.svg.processing_instruction`, `brand.symlink`, `brand.tracking`, `budgets.metric_unlisted`, `budgets.no_owner_tag`, `budgets.no_plan_metric`, `budgets.not_additive`, `budgets.owner_cannot_run`, `budgets.owner_tag_invalid`, `budgets.owner_tag_unlisted`, `budgets.policies_outdated`, `budgets.several_owner_tags`, `budgets.split_binding_conflict`, `budgets.split_not_a_dimension`, `budgets.split_not_in_plan`, `budgets.split_unlisted`, `chain_argument_unknown`, `chain_load_incomplete`, `chain_skip_load_invalid`, `currency_unknown`, `data_source_environment_reference`, `domains.changed`, `domains.compiled_outdated`, `domains.dataset_missing`, `domains.groups_stale`, `domains.invalid`, `domains.literal_restricted_read`, `domains.manifest_unavailable`, `domains.metric_mismatch`, `domains.misplaced`, `domains.policies_outdated`, `domains.restricted_exposed`, `domains.undeclared`, `domains.unknown`, `domains.unresolved_model`, `domains.unresolved_relation`, `entity_keys.unknown_field`, `entity_keys.unknown_page`, `entity_keys.untested`, `entity_keys.worked_out`, `font_unknown`, `image_format`, `image_missing`, `kit.block.duplicate`, `kit.block.foreign`, `kit.block.missing`, `kit.block.stale`, `kit.chart.stretched`, `kit.compose.glow`, `kit.compose.kpi_row`, `kit.compose.primary`, `kit.file.encoding`, `kit.literal.focus`, `kit.literal.font`, `kit.literal.motion`, `kit.literal.radius`, `kit.literal.shadow`, `kit.literal.size`, `kit.literal.space`, `kit.literal.weight`, `kit.look.duplicate`, `kit.look.foreign`, `kit.look.missing`, `kit.look.stale`, `kit.preview.failed`, `kit.preview.no_stack`, `kit.preview.pending`, `kit.preview.symlink`, `kit.preview.target`, `kit.render.chart_label`, `kit.render.clipped`, `kit.render.contrast`, `kit.render.error`, `kit.render.min_size`, `kit.render.overflow`, `kit.render.series`, `kit.render.tap`, `kit.render.zoom`, `kit.role.property`, `kit.variant.stale`, `labels.edit_unsafe`, `labels.invalid`, `labels.misplaced`, `labels.undeclared`, `labels.unknown`, `labels.unknown_resource`, `lake.catalog_missing`, `lake.location_refused`, `lake.option_refused`, `lake.setting_out_of_range`, `lane.arguments_invalid`, `load.scratch_ceiling`, `load_sources_invalid`, `local_uri_invalid`, `locale_invalid`, `map_tiles.archive_invalid`, `map_tiles.fetch_refused`, `map_tiles.places_invalid`, `map_tiles.setting_invalid`, `map_tiles.too_large`, `mark_not_square`, `marts.build_failed`, `marts.date_unordered`, `marts.differ`, `marts.extension_unpinned`, `marts.not_found`, `marts.out_not_empty`, `marts.path_glob`, `marts.unknown_column`, `marts.unreadable`, `metric_values.rows_no_key`, `metric_values.rows_repeat`, `metric_values.rows_two_way`, `metric_values.rows_unknown_model`, `metric_values.rows_unreachable`, `metric_values.rows_unused`, `model_description.only_grain`, `model_folder.no_readme`, `model_folder.readme_unusable`, `name_control_character`, `name_length`, `notifications.secret_missing`, `page.many_queries`, `page.too_many_queries`, `palette.categorical.chroma`, `palette.categorical.lightness`, `palette.categorical.separation.deutan`, `palette.categorical.separation.normal`, `palette.categorical.separation.protan`, `palette.contrast.change`, `palette.contrast.ink`, `palette.contrast.input`, `palette.contrast.mark`, `palette.contrast.text`, `palette.cycle`, `palette.grounds.order`, `palette.invalid`, `palette.report.colour`, `palette.report.duplicate`, `palette.report.missing`, `palette.report.stale`, `palette.role.missing`, `palette.sequential.order`, `palette.sidebar.rail`, `palette.unknown`, `partial_build_mart_unserved`, `partial_build_synced_mart_skipped`, `partial_build_unsupported`, `partial_build_view_skipped`, `pipelines.catalog_invalid`, `pipelines.column_conflict`, `pipelines.pseudonymize_key`, `pipelines.pseudonymize_value`, `pipelines.reserved_name`, `pipelines.resource_unknown`, `pipelines.settings_invalid`, `pipelines.source_database`, `pipelines.store_moved`, `png_invalid`, `png_too_large`, `png_too_small`, `png_unsupported`, `publish.lake_refused`, `publish.served_tables`, `quality.documentation_missing`, `quality.freshness_missing`, `quality.manifest_unavailable`, `quality.ownership_missing`, `quality.questions_not_all_served`, `quality.questions_not_local`, `quality.response_invalid`, `quality.tests_missing`, `rollback_before_upgrade`, `run.failed`, `schedule_source_unknown`, `schedule_sources_job`, `semantic.ai_context_unread`, `semantic.average_of_averages`, `semantic.bracket_open`, `semantic.breakdown_metric`, `semantic.file_linked`, `semantic.format_invalid`, `semantic.formula_other_dataset`, `semantic.importance_required`, `semantic.left_out_form`, `semantic.metric_link_spelling`, `semantic.moves_with_form`, `semantic.moves_with_repeated`, `semantic.moves_with_twice`, `semantic.name_shared`, `semantic.raw_sql_reads_beyond_arguments`, `semantic.read_it_by_unknown`, `semantic.section_aliases`, `semantic.section_comparison`, `semantic.section_form`, `semantic.section_generated`, `semantic.section_link_unknown`, `semantic.section_missing`, `semantic.section_short_name`, `semantic.section_wording`, `semantic.sql_not_kept`, `semantic.tag_count`, `semantic.tag_value`, `semantic.unique_source_other_fact`, `serving_directory_unsafe`, `serving_limits_invalid`, `serving_manifest_unsupported`, `serving_retirement_unreadable`, `sign_in_line_control_character`, `sign_in_line_length`, `social_size`, `stack_invalid`, `state_baseline_missing`, `state_baseline_project_changed`, `state_baseline_unreadable`, `statement_footer_control_character`, `statement_footer_length`, `step.host_out_of_memory`, `step.out_of_memory`, `support_invalid`, `svg_attribute`, `svg_doctype`, `svg_element`, `svg_event_handler`, `svg_external_reference`, `svg_not_utf8`, `svg_not_xml`, `svg_reference_cycle`, `svg_root`, `svg_size_unknown`, `svg_style_url`, `svg_too_large`, `svg_use_limit`, `svg_value`, `time_zone_unknown`, `transform_full_refresh_invalid`, `transform_selector_invalid`, `unknown_field`, `value_descriptions.hidden`, `value_descriptions.key_collision`, `value_descriptions.link`, `value_descriptions.not_text`, `value_descriptions.shape`, `value_descriptions.text`, `value_descriptions.two_sources`, `value_descriptions.unknown_field`, `value_descriptions.unquoted_key`, `week_starts_unknown`, `project.unusable`, `usage`.

### `mb brand logo`

Check and copy the full logo into brand/.

**Usage**

```text
mb brand logo [OPTIONS] FILE
```

**Options**

- `--dark VALUE`: The variant for dark mode.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb brand logo assets/logo.svg --dark assets/logo-dark.svg --dry-run --json
```

**Refusal codes**

`accent_format`, `alert_editors.not_member`, `alert_editors.unknown_team`, `apps.contract_newer`, `apps.exists`, `apps.feed_type_changed`, `apps.feed_untagged_personal`, `apps.frame_ancestors`, `apps.guests_closed`, `apps.invalid`, `apps.live_no_metric`, `apps.live_not_served`, `apps.live_order`, `apps.live_repeated`, `apps.live_sort`, `apps.manifest_differs`, `apps.manifest_invalid`, `apps.masked_filter`, `apps.name_repeated`, `apps.name_taken`, `apps.not_answering`, `apps.not_found`, `apps.not_https`, `apps.open_conflict`, `apps.open_entity`, `apps.open_key`, `apps.open_not_entity_key`, `apps.origin_invalid`, `apps.origin_not_bare`, `apps.origin_not_https`, `apps.origin_shared`, `apps.owner_missing`, `apps.owner_unreviewed`, `apps.permission_unheld`, `apps.policies_outdated`, `apps.policy_invalid`, `apps.policy_untested`, `apps.preview_font_missing`, `apps.preview_no_address`, `apps.preview_no_frame`, `apps.preview_no_holder`, `apps.preview_not_installed`, `apps.preview_not_local`, `apps.provides_key`, `apps.redirect_invalid`, `apps.scope_not_allowed`, `apps.screen_unreachable`, `apps.secret_missing`, `apps.sensitive_for_everyone`, `apps.service_account_shared`, `apps.starter_folder`, `apps.token_accepted`, `apps.try_no_key`, `apps.try_not_local`, `apps.try_unexpected`, `apps.unknown_action`, `apps.unknown_app`, `apps.unknown_column`, `apps.unknown_dimension`, `apps.unknown_metric`, `apps.unknown_open`, `apps.unknown_page`, `apps.unknown_part`, `apps.unknown_permission`, `apps.unknown_policy`, `apps.unknown_policy_tag`, `apps.unknown_record_type`, `apps.unknown_role`, `apps.unknown_screen`, `apps.unknown_service_account`, `apps.unknown_view`, `apps.view_entity`, `apps.view_key`, `apps.view_limit`, `apps.view_takes`, `apps.wildcard`, `apps.write_without_mark`, `areas.metric_domain`, `areas.unknown_domain`, `areas.unknown_metric`, `asset_conflict`, `assistants.allow_without_effect`, `assistants.client_unproven`, `assistants.deny_by_role`, `assistants.hard_to_choose`, `assistants.level_not_fitting`, `assistants.metric_by_name`, `assistants.name_taken`, `assistants.never_asked`, `assistants.policies_outdated`, `assistants.run_not_allowed`, `assistants.sends_out`, `assistants.tool_unknown`, `assistants.try_failed`, `bad_document`, `benchmark_warehouse_bills`, `brand.component`, `brand.contrast`, `brand.default_mode`, `brand.default_mode_one_mode`, `brand.density`, `brand.font_block_faces`, `brand.font_family`, `brand.font_files`, `brand.font_name`, `brand.font_no_regular`, `brand.font_not_font`, `brand.font_too_large`, `brand.font_too_many`, `brand.font_twice`, `brand.icon_wide_logo`, `brand.labels`, `brand.logo.text`, `brand.look_key`, `brand.material`, `brand.material.opaque`, `brand.media_metadata`, `brand.modes`, `brand.outside_project`, `brand.radius`, `brand.rail.logo`, `brand.rail.palette`, `brand.reset_part`, `brand.shadow`, `brand.sign_in_image_missing`, `brand.sign_in_image_too_large`, `brand.sign_in_image_too_small`, `brand.sign_in_image_type`, `brand.sign_in_video_audio`, `brand.sign_in_video_missing`, `brand.sign_in_video_too_large`, `brand.sign_in_video_too_long`, `brand.sign_in_video_type`, `brand.sign_in_video_without_image`, `brand.source_not_regular`, `brand.source_unreadable`, `brand.svg.not_clean`, `brand.svg.processing_instruction`, `brand.symlink`, `brand.tracking`, `budgets.metric_unlisted`, `budgets.no_owner_tag`, `budgets.no_plan_metric`, `budgets.not_additive`, `budgets.owner_cannot_run`, `budgets.owner_tag_invalid`, `budgets.owner_tag_unlisted`, `budgets.policies_outdated`, `budgets.several_owner_tags`, `budgets.split_binding_conflict`, `budgets.split_not_a_dimension`, `budgets.split_not_in_plan`, `budgets.split_unlisted`, `chain_argument_unknown`, `chain_load_incomplete`, `chain_skip_load_invalid`, `currency_unknown`, `data_source_environment_reference`, `domains.changed`, `domains.compiled_outdated`, `domains.dataset_missing`, `domains.groups_stale`, `domains.invalid`, `domains.literal_restricted_read`, `domains.manifest_unavailable`, `domains.metric_mismatch`, `domains.misplaced`, `domains.policies_outdated`, `domains.restricted_exposed`, `domains.undeclared`, `domains.unknown`, `domains.unresolved_model`, `domains.unresolved_relation`, `entity_keys.unknown_field`, `entity_keys.unknown_page`, `entity_keys.untested`, `entity_keys.worked_out`, `font_unknown`, `image_format`, `image_missing`, `kit.block.duplicate`, `kit.block.foreign`, `kit.block.missing`, `kit.block.stale`, `kit.chart.stretched`, `kit.compose.glow`, `kit.compose.kpi_row`, `kit.compose.primary`, `kit.file.encoding`, `kit.literal.focus`, `kit.literal.font`, `kit.literal.motion`, `kit.literal.radius`, `kit.literal.shadow`, `kit.literal.size`, `kit.literal.space`, `kit.literal.weight`, `kit.look.duplicate`, `kit.look.foreign`, `kit.look.missing`, `kit.look.stale`, `kit.preview.failed`, `kit.preview.no_stack`, `kit.preview.pending`, `kit.preview.symlink`, `kit.preview.target`, `kit.render.chart_label`, `kit.render.clipped`, `kit.render.contrast`, `kit.render.error`, `kit.render.min_size`, `kit.render.overflow`, `kit.render.series`, `kit.render.tap`, `kit.render.zoom`, `kit.role.property`, `kit.variant.stale`, `labels.edit_unsafe`, `labels.invalid`, `labels.misplaced`, `labels.undeclared`, `labels.unknown`, `labels.unknown_resource`, `lake.catalog_missing`, `lake.location_refused`, `lake.option_refused`, `lake.setting_out_of_range`, `lane.arguments_invalid`, `load.scratch_ceiling`, `load_sources_invalid`, `local_uri_invalid`, `locale_invalid`, `map_tiles.archive_invalid`, `map_tiles.fetch_refused`, `map_tiles.places_invalid`, `map_tiles.setting_invalid`, `map_tiles.too_large`, `mark_not_square`, `marts.build_failed`, `marts.date_unordered`, `marts.differ`, `marts.extension_unpinned`, `marts.not_found`, `marts.out_not_empty`, `marts.path_glob`, `marts.unknown_column`, `marts.unreadable`, `metric_values.rows_no_key`, `metric_values.rows_repeat`, `metric_values.rows_two_way`, `metric_values.rows_unknown_model`, `metric_values.rows_unreachable`, `metric_values.rows_unused`, `model_description.only_grain`, `model_folder.no_readme`, `model_folder.readme_unusable`, `name_control_character`, `name_length`, `notifications.secret_missing`, `page.many_queries`, `page.too_many_queries`, `palette.categorical.chroma`, `palette.categorical.lightness`, `palette.categorical.separation.deutan`, `palette.categorical.separation.normal`, `palette.categorical.separation.protan`, `palette.contrast.change`, `palette.contrast.ink`, `palette.contrast.input`, `palette.contrast.mark`, `palette.contrast.text`, `palette.cycle`, `palette.grounds.order`, `palette.invalid`, `palette.report.colour`, `palette.report.duplicate`, `palette.report.missing`, `palette.report.stale`, `palette.role.missing`, `palette.sequential.order`, `palette.sidebar.rail`, `palette.unknown`, `partial_build_mart_unserved`, `partial_build_synced_mart_skipped`, `partial_build_unsupported`, `partial_build_view_skipped`, `pipelines.catalog_invalid`, `pipelines.column_conflict`, `pipelines.pseudonymize_key`, `pipelines.pseudonymize_value`, `pipelines.reserved_name`, `pipelines.resource_unknown`, `pipelines.settings_invalid`, `pipelines.source_database`, `pipelines.store_moved`, `png_invalid`, `png_too_large`, `png_too_small`, `png_unsupported`, `publish.lake_refused`, `publish.served_tables`, `quality.documentation_missing`, `quality.freshness_missing`, `quality.manifest_unavailable`, `quality.ownership_missing`, `quality.questions_not_all_served`, `quality.questions_not_local`, `quality.response_invalid`, `quality.tests_missing`, `rollback_before_upgrade`, `run.failed`, `schedule_source_unknown`, `schedule_sources_job`, `semantic.ai_context_unread`, `semantic.average_of_averages`, `semantic.bracket_open`, `semantic.breakdown_metric`, `semantic.file_linked`, `semantic.format_invalid`, `semantic.formula_other_dataset`, `semantic.importance_required`, `semantic.left_out_form`, `semantic.metric_link_spelling`, `semantic.moves_with_form`, `semantic.moves_with_repeated`, `semantic.moves_with_twice`, `semantic.name_shared`, `semantic.raw_sql_reads_beyond_arguments`, `semantic.read_it_by_unknown`, `semantic.section_aliases`, `semantic.section_comparison`, `semantic.section_form`, `semantic.section_generated`, `semantic.section_link_unknown`, `semantic.section_missing`, `semantic.section_short_name`, `semantic.section_wording`, `semantic.sql_not_kept`, `semantic.tag_count`, `semantic.tag_value`, `semantic.unique_source_other_fact`, `serving_directory_unsafe`, `serving_limits_invalid`, `serving_manifest_unsupported`, `serving_retirement_unreadable`, `sign_in_line_control_character`, `sign_in_line_length`, `social_size`, `stack_invalid`, `state_baseline_missing`, `state_baseline_project_changed`, `state_baseline_unreadable`, `statement_footer_control_character`, `statement_footer_length`, `step.host_out_of_memory`, `step.out_of_memory`, `support_invalid`, `svg_attribute`, `svg_doctype`, `svg_element`, `svg_event_handler`, `svg_external_reference`, `svg_not_utf8`, `svg_not_xml`, `svg_reference_cycle`, `svg_root`, `svg_size_unknown`, `svg_style_url`, `svg_too_large`, `svg_use_limit`, `svg_value`, `time_zone_unknown`, `transform_full_refresh_invalid`, `transform_selector_invalid`, `unknown_field`, `value_descriptions.hidden`, `value_descriptions.key_collision`, `value_descriptions.link`, `value_descriptions.not_text`, `value_descriptions.shape`, `value_descriptions.text`, `value_descriptions.two_sources`, `value_descriptions.unknown_field`, `value_descriptions.unquoted_key`, `week_starts_unknown`, `project.unusable`, `usage`.

### `mb brand mark`

Check and copy the square mark into brand/. Every icon is made from it.

**Usage**

```text
mb brand mark [OPTIONS] FILE
```

**Options**

- `--dark VALUE`: The variant for dark mode.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb brand mark assets/mark.svg --json
```

**Refusal codes**

`accent_format`, `alert_editors.not_member`, `alert_editors.unknown_team`, `apps.contract_newer`, `apps.exists`, `apps.feed_type_changed`, `apps.feed_untagged_personal`, `apps.frame_ancestors`, `apps.guests_closed`, `apps.invalid`, `apps.live_no_metric`, `apps.live_not_served`, `apps.live_order`, `apps.live_repeated`, `apps.live_sort`, `apps.manifest_differs`, `apps.manifest_invalid`, `apps.masked_filter`, `apps.name_repeated`, `apps.name_taken`, `apps.not_answering`, `apps.not_found`, `apps.not_https`, `apps.open_conflict`, `apps.open_entity`, `apps.open_key`, `apps.open_not_entity_key`, `apps.origin_invalid`, `apps.origin_not_bare`, `apps.origin_not_https`, `apps.origin_shared`, `apps.owner_missing`, `apps.owner_unreviewed`, `apps.permission_unheld`, `apps.policies_outdated`, `apps.policy_invalid`, `apps.policy_untested`, `apps.preview_font_missing`, `apps.preview_no_address`, `apps.preview_no_frame`, `apps.preview_no_holder`, `apps.preview_not_installed`, `apps.preview_not_local`, `apps.provides_key`, `apps.redirect_invalid`, `apps.scope_not_allowed`, `apps.screen_unreachable`, `apps.secret_missing`, `apps.sensitive_for_everyone`, `apps.service_account_shared`, `apps.starter_folder`, `apps.token_accepted`, `apps.try_no_key`, `apps.try_not_local`, `apps.try_unexpected`, `apps.unknown_action`, `apps.unknown_app`, `apps.unknown_column`, `apps.unknown_dimension`, `apps.unknown_metric`, `apps.unknown_open`, `apps.unknown_page`, `apps.unknown_part`, `apps.unknown_permission`, `apps.unknown_policy`, `apps.unknown_policy_tag`, `apps.unknown_record_type`, `apps.unknown_role`, `apps.unknown_screen`, `apps.unknown_service_account`, `apps.unknown_view`, `apps.view_entity`, `apps.view_key`, `apps.view_limit`, `apps.view_takes`, `apps.wildcard`, `apps.write_without_mark`, `areas.metric_domain`, `areas.unknown_domain`, `areas.unknown_metric`, `asset_conflict`, `assistants.allow_without_effect`, `assistants.client_unproven`, `assistants.deny_by_role`, `assistants.hard_to_choose`, `assistants.level_not_fitting`, `assistants.metric_by_name`, `assistants.name_taken`, `assistants.never_asked`, `assistants.policies_outdated`, `assistants.run_not_allowed`, `assistants.sends_out`, `assistants.tool_unknown`, `assistants.try_failed`, `bad_document`, `benchmark_warehouse_bills`, `brand.component`, `brand.contrast`, `brand.default_mode`, `brand.default_mode_one_mode`, `brand.density`, `brand.font_block_faces`, `brand.font_family`, `brand.font_files`, `brand.font_name`, `brand.font_no_regular`, `brand.font_not_font`, `brand.font_too_large`, `brand.font_too_many`, `brand.font_twice`, `brand.icon_wide_logo`, `brand.labels`, `brand.logo.text`, `brand.look_key`, `brand.material`, `brand.material.opaque`, `brand.media_metadata`, `brand.modes`, `brand.outside_project`, `brand.radius`, `brand.rail.logo`, `brand.rail.palette`, `brand.reset_part`, `brand.shadow`, `brand.sign_in_image_missing`, `brand.sign_in_image_too_large`, `brand.sign_in_image_too_small`, `brand.sign_in_image_type`, `brand.sign_in_video_audio`, `brand.sign_in_video_missing`, `brand.sign_in_video_too_large`, `brand.sign_in_video_too_long`, `brand.sign_in_video_type`, `brand.sign_in_video_without_image`, `brand.source_not_regular`, `brand.source_unreadable`, `brand.svg.not_clean`, `brand.svg.processing_instruction`, `brand.symlink`, `brand.tracking`, `budgets.metric_unlisted`, `budgets.no_owner_tag`, `budgets.no_plan_metric`, `budgets.not_additive`, `budgets.owner_cannot_run`, `budgets.owner_tag_invalid`, `budgets.owner_tag_unlisted`, `budgets.policies_outdated`, `budgets.several_owner_tags`, `budgets.split_binding_conflict`, `budgets.split_not_a_dimension`, `budgets.split_not_in_plan`, `budgets.split_unlisted`, `chain_argument_unknown`, `chain_load_incomplete`, `chain_skip_load_invalid`, `currency_unknown`, `data_source_environment_reference`, `domains.changed`, `domains.compiled_outdated`, `domains.dataset_missing`, `domains.groups_stale`, `domains.invalid`, `domains.literal_restricted_read`, `domains.manifest_unavailable`, `domains.metric_mismatch`, `domains.misplaced`, `domains.policies_outdated`, `domains.restricted_exposed`, `domains.undeclared`, `domains.unknown`, `domains.unresolved_model`, `domains.unresolved_relation`, `entity_keys.unknown_field`, `entity_keys.unknown_page`, `entity_keys.untested`, `entity_keys.worked_out`, `font_unknown`, `image_format`, `image_missing`, `kit.block.duplicate`, `kit.block.foreign`, `kit.block.missing`, `kit.block.stale`, `kit.chart.stretched`, `kit.compose.glow`, `kit.compose.kpi_row`, `kit.compose.primary`, `kit.file.encoding`, `kit.literal.focus`, `kit.literal.font`, `kit.literal.motion`, `kit.literal.radius`, `kit.literal.shadow`, `kit.literal.size`, `kit.literal.space`, `kit.literal.weight`, `kit.look.duplicate`, `kit.look.foreign`, `kit.look.missing`, `kit.look.stale`, `kit.preview.failed`, `kit.preview.no_stack`, `kit.preview.pending`, `kit.preview.symlink`, `kit.preview.target`, `kit.render.chart_label`, `kit.render.clipped`, `kit.render.contrast`, `kit.render.error`, `kit.render.min_size`, `kit.render.overflow`, `kit.render.series`, `kit.render.tap`, `kit.render.zoom`, `kit.role.property`, `kit.variant.stale`, `labels.edit_unsafe`, `labels.invalid`, `labels.misplaced`, `labels.undeclared`, `labels.unknown`, `labels.unknown_resource`, `lake.catalog_missing`, `lake.location_refused`, `lake.option_refused`, `lake.setting_out_of_range`, `lane.arguments_invalid`, `load.scratch_ceiling`, `load_sources_invalid`, `local_uri_invalid`, `locale_invalid`, `map_tiles.archive_invalid`, `map_tiles.fetch_refused`, `map_tiles.places_invalid`, `map_tiles.setting_invalid`, `map_tiles.too_large`, `mark_not_square`, `marts.build_failed`, `marts.date_unordered`, `marts.differ`, `marts.extension_unpinned`, `marts.not_found`, `marts.out_not_empty`, `marts.path_glob`, `marts.unknown_column`, `marts.unreadable`, `metric_values.rows_no_key`, `metric_values.rows_repeat`, `metric_values.rows_two_way`, `metric_values.rows_unknown_model`, `metric_values.rows_unreachable`, `metric_values.rows_unused`, `model_description.only_grain`, `model_folder.no_readme`, `model_folder.readme_unusable`, `name_control_character`, `name_length`, `notifications.secret_missing`, `page.many_queries`, `page.too_many_queries`, `palette.categorical.chroma`, `palette.categorical.lightness`, `palette.categorical.separation.deutan`, `palette.categorical.separation.normal`, `palette.categorical.separation.protan`, `palette.contrast.change`, `palette.contrast.ink`, `palette.contrast.input`, `palette.contrast.mark`, `palette.contrast.text`, `palette.cycle`, `palette.grounds.order`, `palette.invalid`, `palette.report.colour`, `palette.report.duplicate`, `palette.report.missing`, `palette.report.stale`, `palette.role.missing`, `palette.sequential.order`, `palette.sidebar.rail`, `palette.unknown`, `partial_build_mart_unserved`, `partial_build_synced_mart_skipped`, `partial_build_unsupported`, `partial_build_view_skipped`, `pipelines.catalog_invalid`, `pipelines.column_conflict`, `pipelines.pseudonymize_key`, `pipelines.pseudonymize_value`, `pipelines.reserved_name`, `pipelines.resource_unknown`, `pipelines.settings_invalid`, `pipelines.source_database`, `pipelines.store_moved`, `png_invalid`, `png_too_large`, `png_too_small`, `png_unsupported`, `publish.lake_refused`, `publish.served_tables`, `quality.documentation_missing`, `quality.freshness_missing`, `quality.manifest_unavailable`, `quality.ownership_missing`, `quality.questions_not_all_served`, `quality.questions_not_local`, `quality.response_invalid`, `quality.tests_missing`, `rollback_before_upgrade`, `run.failed`, `schedule_source_unknown`, `schedule_sources_job`, `semantic.ai_context_unread`, `semantic.average_of_averages`, `semantic.bracket_open`, `semantic.breakdown_metric`, `semantic.file_linked`, `semantic.format_invalid`, `semantic.formula_other_dataset`, `semantic.importance_required`, `semantic.left_out_form`, `semantic.metric_link_spelling`, `semantic.moves_with_form`, `semantic.moves_with_repeated`, `semantic.moves_with_twice`, `semantic.name_shared`, `semantic.raw_sql_reads_beyond_arguments`, `semantic.read_it_by_unknown`, `semantic.section_aliases`, `semantic.section_comparison`, `semantic.section_form`, `semantic.section_generated`, `semantic.section_link_unknown`, `semantic.section_missing`, `semantic.section_short_name`, `semantic.section_wording`, `semantic.sql_not_kept`, `semantic.tag_count`, `semantic.tag_value`, `semantic.unique_source_other_fact`, `serving_directory_unsafe`, `serving_limits_invalid`, `serving_manifest_unsupported`, `serving_retirement_unreadable`, `sign_in_line_control_character`, `sign_in_line_length`, `social_size`, `stack_invalid`, `state_baseline_missing`, `state_baseline_project_changed`, `state_baseline_unreadable`, `statement_footer_control_character`, `statement_footer_length`, `step.host_out_of_memory`, `step.out_of_memory`, `support_invalid`, `svg_attribute`, `svg_doctype`, `svg_element`, `svg_event_handler`, `svg_external_reference`, `svg_not_utf8`, `svg_not_xml`, `svg_reference_cycle`, `svg_root`, `svg_size_unknown`, `svg_style_url`, `svg_too_large`, `svg_use_limit`, `svg_value`, `time_zone_unknown`, `transform_full_refresh_invalid`, `transform_selector_invalid`, `unknown_field`, `value_descriptions.hidden`, `value_descriptions.key_collision`, `value_descriptions.link`, `value_descriptions.not_text`, `value_descriptions.shape`, `value_descriptions.text`, `value_descriptions.two_sources`, `value_descriptions.unknown_field`, `value_descriptions.unquoted_key`, `week_starts_unknown`, `project.unusable`, `usage`.

### `mb brand name`

Set the product name.

**Usage**

```text
mb brand name [OPTIONS] VALUE
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb brand name "Acme Metrics" --json
```

**Refusal codes**

`accent_format`, `alert_editors.not_member`, `alert_editors.unknown_team`, `apps.contract_newer`, `apps.exists`, `apps.feed_type_changed`, `apps.feed_untagged_personal`, `apps.frame_ancestors`, `apps.guests_closed`, `apps.invalid`, `apps.live_no_metric`, `apps.live_not_served`, `apps.live_order`, `apps.live_repeated`, `apps.live_sort`, `apps.manifest_differs`, `apps.manifest_invalid`, `apps.masked_filter`, `apps.name_repeated`, `apps.name_taken`, `apps.not_answering`, `apps.not_found`, `apps.not_https`, `apps.open_conflict`, `apps.open_entity`, `apps.open_key`, `apps.open_not_entity_key`, `apps.origin_invalid`, `apps.origin_not_bare`, `apps.origin_not_https`, `apps.origin_shared`, `apps.owner_missing`, `apps.owner_unreviewed`, `apps.permission_unheld`, `apps.policies_outdated`, `apps.policy_invalid`, `apps.policy_untested`, `apps.preview_font_missing`, `apps.preview_no_address`, `apps.preview_no_frame`, `apps.preview_no_holder`, `apps.preview_not_installed`, `apps.preview_not_local`, `apps.provides_key`, `apps.redirect_invalid`, `apps.scope_not_allowed`, `apps.screen_unreachable`, `apps.secret_missing`, `apps.sensitive_for_everyone`, `apps.service_account_shared`, `apps.starter_folder`, `apps.token_accepted`, `apps.try_no_key`, `apps.try_not_local`, `apps.try_unexpected`, `apps.unknown_action`, `apps.unknown_app`, `apps.unknown_column`, `apps.unknown_dimension`, `apps.unknown_metric`, `apps.unknown_open`, `apps.unknown_page`, `apps.unknown_part`, `apps.unknown_permission`, `apps.unknown_policy`, `apps.unknown_policy_tag`, `apps.unknown_record_type`, `apps.unknown_role`, `apps.unknown_screen`, `apps.unknown_service_account`, `apps.unknown_view`, `apps.view_entity`, `apps.view_key`, `apps.view_limit`, `apps.view_takes`, `apps.wildcard`, `apps.write_without_mark`, `areas.metric_domain`, `areas.unknown_domain`, `areas.unknown_metric`, `asset_conflict`, `assistants.allow_without_effect`, `assistants.client_unproven`, `assistants.deny_by_role`, `assistants.hard_to_choose`, `assistants.level_not_fitting`, `assistants.metric_by_name`, `assistants.name_taken`, `assistants.never_asked`, `assistants.policies_outdated`, `assistants.run_not_allowed`, `assistants.sends_out`, `assistants.tool_unknown`, `assistants.try_failed`, `bad_document`, `benchmark_warehouse_bills`, `brand.component`, `brand.contrast`, `brand.default_mode`, `brand.default_mode_one_mode`, `brand.density`, `brand.font_block_faces`, `brand.font_family`, `brand.font_files`, `brand.font_name`, `brand.font_no_regular`, `brand.font_not_font`, `brand.font_too_large`, `brand.font_too_many`, `brand.font_twice`, `brand.icon_wide_logo`, `brand.labels`, `brand.logo.text`, `brand.look_key`, `brand.material`, `brand.material.opaque`, `brand.media_metadata`, `brand.modes`, `brand.outside_project`, `brand.radius`, `brand.rail.logo`, `brand.rail.palette`, `brand.reset_part`, `brand.shadow`, `brand.sign_in_image_missing`, `brand.sign_in_image_too_large`, `brand.sign_in_image_too_small`, `brand.sign_in_image_type`, `brand.sign_in_video_audio`, `brand.sign_in_video_missing`, `brand.sign_in_video_too_large`, `brand.sign_in_video_too_long`, `brand.sign_in_video_type`, `brand.sign_in_video_without_image`, `brand.source_not_regular`, `brand.source_unreadable`, `brand.svg.not_clean`, `brand.svg.processing_instruction`, `brand.symlink`, `brand.tracking`, `budgets.metric_unlisted`, `budgets.no_owner_tag`, `budgets.no_plan_metric`, `budgets.not_additive`, `budgets.owner_cannot_run`, `budgets.owner_tag_invalid`, `budgets.owner_tag_unlisted`, `budgets.policies_outdated`, `budgets.several_owner_tags`, `budgets.split_binding_conflict`, `budgets.split_not_a_dimension`, `budgets.split_not_in_plan`, `budgets.split_unlisted`, `chain_argument_unknown`, `chain_load_incomplete`, `chain_skip_load_invalid`, `currency_unknown`, `data_source_environment_reference`, `domains.changed`, `domains.compiled_outdated`, `domains.dataset_missing`, `domains.groups_stale`, `domains.invalid`, `domains.literal_restricted_read`, `domains.manifest_unavailable`, `domains.metric_mismatch`, `domains.misplaced`, `domains.policies_outdated`, `domains.restricted_exposed`, `domains.undeclared`, `domains.unknown`, `domains.unresolved_model`, `domains.unresolved_relation`, `entity_keys.unknown_field`, `entity_keys.unknown_page`, `entity_keys.untested`, `entity_keys.worked_out`, `font_unknown`, `image_format`, `image_missing`, `kit.block.duplicate`, `kit.block.foreign`, `kit.block.missing`, `kit.block.stale`, `kit.chart.stretched`, `kit.compose.glow`, `kit.compose.kpi_row`, `kit.compose.primary`, `kit.file.encoding`, `kit.literal.focus`, `kit.literal.font`, `kit.literal.motion`, `kit.literal.radius`, `kit.literal.shadow`, `kit.literal.size`, `kit.literal.space`, `kit.literal.weight`, `kit.look.duplicate`, `kit.look.foreign`, `kit.look.missing`, `kit.look.stale`, `kit.preview.failed`, `kit.preview.no_stack`, `kit.preview.pending`, `kit.preview.symlink`, `kit.preview.target`, `kit.render.chart_label`, `kit.render.clipped`, `kit.render.contrast`, `kit.render.error`, `kit.render.min_size`, `kit.render.overflow`, `kit.render.series`, `kit.render.tap`, `kit.render.zoom`, `kit.role.property`, `kit.variant.stale`, `labels.edit_unsafe`, `labels.invalid`, `labels.misplaced`, `labels.undeclared`, `labels.unknown`, `labels.unknown_resource`, `lake.catalog_missing`, `lake.location_refused`, `lake.option_refused`, `lake.setting_out_of_range`, `lane.arguments_invalid`, `load.scratch_ceiling`, `load_sources_invalid`, `local_uri_invalid`, `locale_invalid`, `map_tiles.archive_invalid`, `map_tiles.fetch_refused`, `map_tiles.places_invalid`, `map_tiles.setting_invalid`, `map_tiles.too_large`, `mark_not_square`, `marts.build_failed`, `marts.date_unordered`, `marts.differ`, `marts.extension_unpinned`, `marts.not_found`, `marts.out_not_empty`, `marts.path_glob`, `marts.unknown_column`, `marts.unreadable`, `metric_values.rows_no_key`, `metric_values.rows_repeat`, `metric_values.rows_two_way`, `metric_values.rows_unknown_model`, `metric_values.rows_unreachable`, `metric_values.rows_unused`, `model_description.only_grain`, `model_folder.no_readme`, `model_folder.readme_unusable`, `name_control_character`, `name_length`, `notifications.secret_missing`, `page.many_queries`, `page.too_many_queries`, `palette.categorical.chroma`, `palette.categorical.lightness`, `palette.categorical.separation.deutan`, `palette.categorical.separation.normal`, `palette.categorical.separation.protan`, `palette.contrast.change`, `palette.contrast.ink`, `palette.contrast.input`, `palette.contrast.mark`, `palette.contrast.text`, `palette.cycle`, `palette.grounds.order`, `palette.invalid`, `palette.report.colour`, `palette.report.duplicate`, `palette.report.missing`, `palette.report.stale`, `palette.role.missing`, `palette.sequential.order`, `palette.sidebar.rail`, `palette.unknown`, `partial_build_mart_unserved`, `partial_build_synced_mart_skipped`, `partial_build_unsupported`, `partial_build_view_skipped`, `pipelines.catalog_invalid`, `pipelines.column_conflict`, `pipelines.pseudonymize_key`, `pipelines.pseudonymize_value`, `pipelines.reserved_name`, `pipelines.resource_unknown`, `pipelines.settings_invalid`, `pipelines.source_database`, `pipelines.store_moved`, `png_invalid`, `png_too_large`, `png_too_small`, `png_unsupported`, `publish.lake_refused`, `publish.served_tables`, `quality.documentation_missing`, `quality.freshness_missing`, `quality.manifest_unavailable`, `quality.ownership_missing`, `quality.questions_not_all_served`, `quality.questions_not_local`, `quality.response_invalid`, `quality.tests_missing`, `rollback_before_upgrade`, `run.failed`, `schedule_source_unknown`, `schedule_sources_job`, `semantic.ai_context_unread`, `semantic.average_of_averages`, `semantic.bracket_open`, `semantic.breakdown_metric`, `semantic.file_linked`, `semantic.format_invalid`, `semantic.formula_other_dataset`, `semantic.importance_required`, `semantic.left_out_form`, `semantic.metric_link_spelling`, `semantic.moves_with_form`, `semantic.moves_with_repeated`, `semantic.moves_with_twice`, `semantic.name_shared`, `semantic.raw_sql_reads_beyond_arguments`, `semantic.read_it_by_unknown`, `semantic.section_aliases`, `semantic.section_comparison`, `semantic.section_form`, `semantic.section_generated`, `semantic.section_link_unknown`, `semantic.section_missing`, `semantic.section_short_name`, `semantic.section_wording`, `semantic.sql_not_kept`, `semantic.tag_count`, `semantic.tag_value`, `semantic.unique_source_other_fact`, `serving_directory_unsafe`, `serving_limits_invalid`, `serving_manifest_unsupported`, `serving_retirement_unreadable`, `sign_in_line_control_character`, `sign_in_line_length`, `social_size`, `stack_invalid`, `state_baseline_missing`, `state_baseline_project_changed`, `state_baseline_unreadable`, `statement_footer_control_character`, `statement_footer_length`, `step.host_out_of_memory`, `step.out_of_memory`, `support_invalid`, `svg_attribute`, `svg_doctype`, `svg_element`, `svg_event_handler`, `svg_external_reference`, `svg_not_utf8`, `svg_not_xml`, `svg_reference_cycle`, `svg_root`, `svg_size_unknown`, `svg_style_url`, `svg_too_large`, `svg_use_limit`, `svg_value`, `time_zone_unknown`, `transform_full_refresh_invalid`, `transform_selector_invalid`, `unknown_field`, `value_descriptions.hidden`, `value_descriptions.key_collision`, `value_descriptions.link`, `value_descriptions.not_text`, `value_descriptions.shape`, `value_descriptions.text`, `value_descriptions.two_sources`, `value_descriptions.unknown_field`, `value_descriptions.unquoted_key`, `week_starts_unknown`, `project.unusable`, `usage`.

### `mb brand palette`

Name the palette the product uses.

**Usage**

```text
mb brand palette [OPTIONS] NAME
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb brand palette harbor --json
```

**Refusal codes**

`accent_format`, `alert_editors.not_member`, `alert_editors.unknown_team`, `apps.contract_newer`, `apps.exists`, `apps.feed_type_changed`, `apps.feed_untagged_personal`, `apps.frame_ancestors`, `apps.guests_closed`, `apps.invalid`, `apps.live_no_metric`, `apps.live_not_served`, `apps.live_order`, `apps.live_repeated`, `apps.live_sort`, `apps.manifest_differs`, `apps.manifest_invalid`, `apps.masked_filter`, `apps.name_repeated`, `apps.name_taken`, `apps.not_answering`, `apps.not_found`, `apps.not_https`, `apps.open_conflict`, `apps.open_entity`, `apps.open_key`, `apps.open_not_entity_key`, `apps.origin_invalid`, `apps.origin_not_bare`, `apps.origin_not_https`, `apps.origin_shared`, `apps.owner_missing`, `apps.owner_unreviewed`, `apps.permission_unheld`, `apps.policies_outdated`, `apps.policy_invalid`, `apps.policy_untested`, `apps.preview_font_missing`, `apps.preview_no_address`, `apps.preview_no_frame`, `apps.preview_no_holder`, `apps.preview_not_installed`, `apps.preview_not_local`, `apps.provides_key`, `apps.redirect_invalid`, `apps.scope_not_allowed`, `apps.screen_unreachable`, `apps.secret_missing`, `apps.sensitive_for_everyone`, `apps.service_account_shared`, `apps.starter_folder`, `apps.token_accepted`, `apps.try_no_key`, `apps.try_not_local`, `apps.try_unexpected`, `apps.unknown_action`, `apps.unknown_app`, `apps.unknown_column`, `apps.unknown_dimension`, `apps.unknown_metric`, `apps.unknown_open`, `apps.unknown_page`, `apps.unknown_part`, `apps.unknown_permission`, `apps.unknown_policy`, `apps.unknown_policy_tag`, `apps.unknown_record_type`, `apps.unknown_role`, `apps.unknown_screen`, `apps.unknown_service_account`, `apps.unknown_view`, `apps.view_entity`, `apps.view_key`, `apps.view_limit`, `apps.view_takes`, `apps.wildcard`, `apps.write_without_mark`, `areas.metric_domain`, `areas.unknown_domain`, `areas.unknown_metric`, `asset_conflict`, `assistants.allow_without_effect`, `assistants.client_unproven`, `assistants.deny_by_role`, `assistants.hard_to_choose`, `assistants.level_not_fitting`, `assistants.metric_by_name`, `assistants.name_taken`, `assistants.never_asked`, `assistants.policies_outdated`, `assistants.run_not_allowed`, `assistants.sends_out`, `assistants.tool_unknown`, `assistants.try_failed`, `bad_document`, `benchmark_warehouse_bills`, `brand.component`, `brand.contrast`, `brand.default_mode`, `brand.default_mode_one_mode`, `brand.density`, `brand.font_block_faces`, `brand.font_family`, `brand.font_files`, `brand.font_name`, `brand.font_no_regular`, `brand.font_not_font`, `brand.font_too_large`, `brand.font_too_many`, `brand.font_twice`, `brand.icon_wide_logo`, `brand.labels`, `brand.logo.text`, `brand.look_key`, `brand.material`, `brand.material.opaque`, `brand.media_metadata`, `brand.modes`, `brand.outside_project`, `brand.radius`, `brand.rail.logo`, `brand.rail.palette`, `brand.reset_part`, `brand.shadow`, `brand.sign_in_image_missing`, `brand.sign_in_image_too_large`, `brand.sign_in_image_too_small`, `brand.sign_in_image_type`, `brand.sign_in_video_audio`, `brand.sign_in_video_missing`, `brand.sign_in_video_too_large`, `brand.sign_in_video_too_long`, `brand.sign_in_video_type`, `brand.sign_in_video_without_image`, `brand.source_not_regular`, `brand.source_unreadable`, `brand.svg.not_clean`, `brand.svg.processing_instruction`, `brand.symlink`, `brand.tracking`, `budgets.metric_unlisted`, `budgets.no_owner_tag`, `budgets.no_plan_metric`, `budgets.not_additive`, `budgets.owner_cannot_run`, `budgets.owner_tag_invalid`, `budgets.owner_tag_unlisted`, `budgets.policies_outdated`, `budgets.several_owner_tags`, `budgets.split_binding_conflict`, `budgets.split_not_a_dimension`, `budgets.split_not_in_plan`, `budgets.split_unlisted`, `chain_argument_unknown`, `chain_load_incomplete`, `chain_skip_load_invalid`, `currency_unknown`, `data_source_environment_reference`, `domains.changed`, `domains.compiled_outdated`, `domains.dataset_missing`, `domains.groups_stale`, `domains.invalid`, `domains.literal_restricted_read`, `domains.manifest_unavailable`, `domains.metric_mismatch`, `domains.misplaced`, `domains.policies_outdated`, `domains.restricted_exposed`, `domains.undeclared`, `domains.unknown`, `domains.unresolved_model`, `domains.unresolved_relation`, `entity_keys.unknown_field`, `entity_keys.unknown_page`, `entity_keys.untested`, `entity_keys.worked_out`, `font_unknown`, `image_format`, `image_missing`, `kit.block.duplicate`, `kit.block.foreign`, `kit.block.missing`, `kit.block.stale`, `kit.chart.stretched`, `kit.compose.glow`, `kit.compose.kpi_row`, `kit.compose.primary`, `kit.file.encoding`, `kit.literal.focus`, `kit.literal.font`, `kit.literal.motion`, `kit.literal.radius`, `kit.literal.shadow`, `kit.literal.size`, `kit.literal.space`, `kit.literal.weight`, `kit.look.duplicate`, `kit.look.foreign`, `kit.look.missing`, `kit.look.stale`, `kit.preview.failed`, `kit.preview.no_stack`, `kit.preview.pending`, `kit.preview.symlink`, `kit.preview.target`, `kit.render.chart_label`, `kit.render.clipped`, `kit.render.contrast`, `kit.render.error`, `kit.render.min_size`, `kit.render.overflow`, `kit.render.series`, `kit.render.tap`, `kit.render.zoom`, `kit.role.property`, `kit.variant.stale`, `labels.edit_unsafe`, `labels.invalid`, `labels.misplaced`, `labels.undeclared`, `labels.unknown`, `labels.unknown_resource`, `lake.catalog_missing`, `lake.location_refused`, `lake.option_refused`, `lake.setting_out_of_range`, `lane.arguments_invalid`, `load.scratch_ceiling`, `load_sources_invalid`, `local_uri_invalid`, `locale_invalid`, `map_tiles.archive_invalid`, `map_tiles.fetch_refused`, `map_tiles.places_invalid`, `map_tiles.setting_invalid`, `map_tiles.too_large`, `mark_not_square`, `marts.build_failed`, `marts.date_unordered`, `marts.differ`, `marts.extension_unpinned`, `marts.not_found`, `marts.out_not_empty`, `marts.path_glob`, `marts.unknown_column`, `marts.unreadable`, `metric_values.rows_no_key`, `metric_values.rows_repeat`, `metric_values.rows_two_way`, `metric_values.rows_unknown_model`, `metric_values.rows_unreachable`, `metric_values.rows_unused`, `model_description.only_grain`, `model_folder.no_readme`, `model_folder.readme_unusable`, `name_control_character`, `name_length`, `notifications.secret_missing`, `page.many_queries`, `page.too_many_queries`, `palette.categorical.chroma`, `palette.categorical.lightness`, `palette.categorical.separation.deutan`, `palette.categorical.separation.normal`, `palette.categorical.separation.protan`, `palette.contrast.change`, `palette.contrast.ink`, `palette.contrast.input`, `palette.contrast.mark`, `palette.contrast.text`, `palette.cycle`, `palette.grounds.order`, `palette.invalid`, `palette.report.colour`, `palette.report.duplicate`, `palette.report.missing`, `palette.report.stale`, `palette.role.missing`, `palette.sequential.order`, `palette.sidebar.rail`, `palette.unknown`, `partial_build_mart_unserved`, `partial_build_synced_mart_skipped`, `partial_build_unsupported`, `partial_build_view_skipped`, `pipelines.catalog_invalid`, `pipelines.column_conflict`, `pipelines.pseudonymize_key`, `pipelines.pseudonymize_value`, `pipelines.reserved_name`, `pipelines.resource_unknown`, `pipelines.settings_invalid`, `pipelines.source_database`, `pipelines.store_moved`, `png_invalid`, `png_too_large`, `png_too_small`, `png_unsupported`, `publish.lake_refused`, `publish.served_tables`, `quality.documentation_missing`, `quality.freshness_missing`, `quality.manifest_unavailable`, `quality.ownership_missing`, `quality.questions_not_all_served`, `quality.questions_not_local`, `quality.response_invalid`, `quality.tests_missing`, `rollback_before_upgrade`, `run.failed`, `schedule_source_unknown`, `schedule_sources_job`, `semantic.ai_context_unread`, `semantic.average_of_averages`, `semantic.bracket_open`, `semantic.breakdown_metric`, `semantic.file_linked`, `semantic.format_invalid`, `semantic.formula_other_dataset`, `semantic.importance_required`, `semantic.left_out_form`, `semantic.metric_link_spelling`, `semantic.moves_with_form`, `semantic.moves_with_repeated`, `semantic.moves_with_twice`, `semantic.name_shared`, `semantic.raw_sql_reads_beyond_arguments`, `semantic.read_it_by_unknown`, `semantic.section_aliases`, `semantic.section_comparison`, `semantic.section_form`, `semantic.section_generated`, `semantic.section_link_unknown`, `semantic.section_missing`, `semantic.section_short_name`, `semantic.section_wording`, `semantic.sql_not_kept`, `semantic.tag_count`, `semantic.tag_value`, `semantic.unique_source_other_fact`, `serving_directory_unsafe`, `serving_limits_invalid`, `serving_manifest_unsupported`, `serving_retirement_unreadable`, `sign_in_line_control_character`, `sign_in_line_length`, `social_size`, `stack_invalid`, `state_baseline_missing`, `state_baseline_project_changed`, `state_baseline_unreadable`, `statement_footer_control_character`, `statement_footer_length`, `step.host_out_of_memory`, `step.out_of_memory`, `support_invalid`, `svg_attribute`, `svg_doctype`, `svg_element`, `svg_event_handler`, `svg_external_reference`, `svg_not_utf8`, `svg_not_xml`, `svg_reference_cycle`, `svg_root`, `svg_size_unknown`, `svg_style_url`, `svg_too_large`, `svg_use_limit`, `svg_value`, `time_zone_unknown`, `transform_full_refresh_invalid`, `transform_selector_invalid`, `unknown_field`, `value_descriptions.hidden`, `value_descriptions.key_collision`, `value_descriptions.link`, `value_descriptions.not_text`, `value_descriptions.shape`, `value_descriptions.text`, `value_descriptions.two_sources`, `value_descriptions.unknown_field`, `value_descriptions.unquoted_key`, `week_starts_unknown`, `project.unusable`, `usage`.

### `mb brand preview`

Write a page of every icon at its sizes, the logo and mark in each mode, the social image and a swatch sheet of every colour role in its group, and open it. A ratio carries a pass or fail mark only where a palette rule holds it: text at 4.5:1 on the grounds it sits on, the comparison marks at 3:1 on surface, and input at 3:1 on surface, a warning marked warn. Every other pair, such as a category, a sequential step or the accent, is its ratio alone. With --png, write screenshots an agent can read. --json lists each role's group, colour and measured pairs under `swatches`; a pair a rule holds adds `minimum` and `passed`, and `warning` when the rule only warns.

**Usage**

```text
mb brand preview [OPTIONS]
```

**Options**

- `--png VALUE`: Write light and dark screenshots here instead of opening the page.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb brand preview --png .metrics_book/state/brand --json
```

**Refusal codes**

`accent_format`, `alert_editors.not_member`, `alert_editors.unknown_team`, `apps.contract_newer`, `apps.exists`, `apps.feed_type_changed`, `apps.feed_untagged_personal`, `apps.frame_ancestors`, `apps.guests_closed`, `apps.invalid`, `apps.live_no_metric`, `apps.live_not_served`, `apps.live_order`, `apps.live_repeated`, `apps.live_sort`, `apps.manifest_differs`, `apps.manifest_invalid`, `apps.masked_filter`, `apps.name_repeated`, `apps.name_taken`, `apps.not_answering`, `apps.not_found`, `apps.not_https`, `apps.open_conflict`, `apps.open_entity`, `apps.open_key`, `apps.open_not_entity_key`, `apps.origin_invalid`, `apps.origin_not_bare`, `apps.origin_not_https`, `apps.origin_shared`, `apps.owner_missing`, `apps.owner_unreviewed`, `apps.permission_unheld`, `apps.policies_outdated`, `apps.policy_invalid`, `apps.policy_untested`, `apps.preview_font_missing`, `apps.preview_no_address`, `apps.preview_no_frame`, `apps.preview_no_holder`, `apps.preview_not_installed`, `apps.preview_not_local`, `apps.provides_key`, `apps.redirect_invalid`, `apps.scope_not_allowed`, `apps.screen_unreachable`, `apps.secret_missing`, `apps.sensitive_for_everyone`, `apps.service_account_shared`, `apps.starter_folder`, `apps.token_accepted`, `apps.try_no_key`, `apps.try_not_local`, `apps.try_unexpected`, `apps.unknown_action`, `apps.unknown_app`, `apps.unknown_column`, `apps.unknown_dimension`, `apps.unknown_metric`, `apps.unknown_open`, `apps.unknown_page`, `apps.unknown_part`, `apps.unknown_permission`, `apps.unknown_policy`, `apps.unknown_policy_tag`, `apps.unknown_record_type`, `apps.unknown_role`, `apps.unknown_screen`, `apps.unknown_service_account`, `apps.unknown_view`, `apps.view_entity`, `apps.view_key`, `apps.view_limit`, `apps.view_takes`, `apps.wildcard`, `apps.write_without_mark`, `areas.metric_domain`, `areas.unknown_domain`, `areas.unknown_metric`, `asset_conflict`, `assistants.allow_without_effect`, `assistants.client_unproven`, `assistants.deny_by_role`, `assistants.hard_to_choose`, `assistants.level_not_fitting`, `assistants.metric_by_name`, `assistants.name_taken`, `assistants.never_asked`, `assistants.policies_outdated`, `assistants.run_not_allowed`, `assistants.sends_out`, `assistants.tool_unknown`, `assistants.try_failed`, `bad_document`, `benchmark_warehouse_bills`, `brand.component`, `brand.contrast`, `brand.default_mode`, `brand.default_mode_one_mode`, `brand.density`, `brand.font_block_faces`, `brand.font_family`, `brand.font_files`, `brand.font_name`, `brand.font_no_regular`, `brand.font_not_font`, `brand.font_too_large`, `brand.font_too_many`, `brand.font_twice`, `brand.icon_wide_logo`, `brand.labels`, `brand.logo.text`, `brand.look_key`, `brand.material`, `brand.material.opaque`, `brand.media_metadata`, `brand.modes`, `brand.outside_project`, `brand.radius`, `brand.rail.logo`, `brand.rail.palette`, `brand.reset_part`, `brand.shadow`, `brand.sign_in_image_missing`, `brand.sign_in_image_too_large`, `brand.sign_in_image_too_small`, `brand.sign_in_image_type`, `brand.sign_in_video_audio`, `brand.sign_in_video_missing`, `brand.sign_in_video_too_large`, `brand.sign_in_video_too_long`, `brand.sign_in_video_type`, `brand.sign_in_video_without_image`, `brand.source_not_regular`, `brand.source_unreadable`, `brand.svg.not_clean`, `brand.svg.processing_instruction`, `brand.symlink`, `brand.tracking`, `budgets.metric_unlisted`, `budgets.no_owner_tag`, `budgets.no_plan_metric`, `budgets.not_additive`, `budgets.owner_cannot_run`, `budgets.owner_tag_invalid`, `budgets.owner_tag_unlisted`, `budgets.policies_outdated`, `budgets.several_owner_tags`, `budgets.split_binding_conflict`, `budgets.split_not_a_dimension`, `budgets.split_not_in_plan`, `budgets.split_unlisted`, `chain_argument_unknown`, `chain_load_incomplete`, `chain_skip_load_invalid`, `currency_unknown`, `data_source_environment_reference`, `domains.changed`, `domains.compiled_outdated`, `domains.dataset_missing`, `domains.groups_stale`, `domains.invalid`, `domains.literal_restricted_read`, `domains.manifest_unavailable`, `domains.metric_mismatch`, `domains.misplaced`, `domains.policies_outdated`, `domains.restricted_exposed`, `domains.undeclared`, `domains.unknown`, `domains.unresolved_model`, `domains.unresolved_relation`, `entity_keys.unknown_field`, `entity_keys.unknown_page`, `entity_keys.untested`, `entity_keys.worked_out`, `font_unknown`, `image_format`, `image_missing`, `kit.block.duplicate`, `kit.block.foreign`, `kit.block.missing`, `kit.block.stale`, `kit.chart.stretched`, `kit.compose.glow`, `kit.compose.kpi_row`, `kit.compose.primary`, `kit.file.encoding`, `kit.literal.focus`, `kit.literal.font`, `kit.literal.motion`, `kit.literal.radius`, `kit.literal.shadow`, `kit.literal.size`, `kit.literal.space`, `kit.literal.weight`, `kit.look.duplicate`, `kit.look.foreign`, `kit.look.missing`, `kit.look.stale`, `kit.preview.failed`, `kit.preview.no_stack`, `kit.preview.pending`, `kit.preview.symlink`, `kit.preview.target`, `kit.render.chart_label`, `kit.render.clipped`, `kit.render.contrast`, `kit.render.error`, `kit.render.min_size`, `kit.render.overflow`, `kit.render.series`, `kit.render.tap`, `kit.render.zoom`, `kit.role.property`, `kit.variant.stale`, `labels.edit_unsafe`, `labels.invalid`, `labels.misplaced`, `labels.undeclared`, `labels.unknown`, `labels.unknown_resource`, `lake.catalog_missing`, `lake.location_refused`, `lake.option_refused`, `lake.setting_out_of_range`, `lane.arguments_invalid`, `load.scratch_ceiling`, `load_sources_invalid`, `local_uri_invalid`, `locale_invalid`, `map_tiles.archive_invalid`, `map_tiles.fetch_refused`, `map_tiles.places_invalid`, `map_tiles.setting_invalid`, `map_tiles.too_large`, `mark_not_square`, `marts.build_failed`, `marts.date_unordered`, `marts.differ`, `marts.extension_unpinned`, `marts.not_found`, `marts.out_not_empty`, `marts.path_glob`, `marts.unknown_column`, `marts.unreadable`, `metric_values.rows_no_key`, `metric_values.rows_repeat`, `metric_values.rows_two_way`, `metric_values.rows_unknown_model`, `metric_values.rows_unreachable`, `metric_values.rows_unused`, `model_description.only_grain`, `model_folder.no_readme`, `model_folder.readme_unusable`, `name_control_character`, `name_length`, `notifications.secret_missing`, `page.many_queries`, `page.too_many_queries`, `palette.categorical.chroma`, `palette.categorical.lightness`, `palette.categorical.separation.deutan`, `palette.categorical.separation.normal`, `palette.categorical.separation.protan`, `palette.contrast.change`, `palette.contrast.ink`, `palette.contrast.input`, `palette.contrast.mark`, `palette.contrast.text`, `palette.cycle`, `palette.grounds.order`, `palette.invalid`, `palette.report.colour`, `palette.report.duplicate`, `palette.report.missing`, `palette.report.stale`, `palette.role.missing`, `palette.sequential.order`, `palette.sidebar.rail`, `palette.unknown`, `partial_build_mart_unserved`, `partial_build_synced_mart_skipped`, `partial_build_unsupported`, `partial_build_view_skipped`, `pipelines.catalog_invalid`, `pipelines.column_conflict`, `pipelines.pseudonymize_key`, `pipelines.pseudonymize_value`, `pipelines.reserved_name`, `pipelines.resource_unknown`, `pipelines.settings_invalid`, `pipelines.source_database`, `pipelines.store_moved`, `png_invalid`, `png_too_large`, `png_too_small`, `png_unsupported`, `publish.lake_refused`, `publish.served_tables`, `quality.documentation_missing`, `quality.freshness_missing`, `quality.manifest_unavailable`, `quality.ownership_missing`, `quality.questions_not_all_served`, `quality.questions_not_local`, `quality.response_invalid`, `quality.tests_missing`, `rollback_before_upgrade`, `run.failed`, `schedule_source_unknown`, `schedule_sources_job`, `semantic.ai_context_unread`, `semantic.average_of_averages`, `semantic.bracket_open`, `semantic.breakdown_metric`, `semantic.file_linked`, `semantic.format_invalid`, `semantic.formula_other_dataset`, `semantic.importance_required`, `semantic.left_out_form`, `semantic.metric_link_spelling`, `semantic.moves_with_form`, `semantic.moves_with_repeated`, `semantic.moves_with_twice`, `semantic.name_shared`, `semantic.raw_sql_reads_beyond_arguments`, `semantic.read_it_by_unknown`, `semantic.section_aliases`, `semantic.section_comparison`, `semantic.section_form`, `semantic.section_generated`, `semantic.section_link_unknown`, `semantic.section_missing`, `semantic.section_short_name`, `semantic.section_wording`, `semantic.sql_not_kept`, `semantic.tag_count`, `semantic.tag_value`, `semantic.unique_source_other_fact`, `serving_directory_unsafe`, `serving_limits_invalid`, `serving_manifest_unsupported`, `serving_retirement_unreadable`, `sign_in_line_control_character`, `sign_in_line_length`, `social_size`, `stack_invalid`, `state_baseline_missing`, `state_baseline_project_changed`, `state_baseline_unreadable`, `statement_footer_control_character`, `statement_footer_length`, `step.host_out_of_memory`, `step.out_of_memory`, `support_invalid`, `svg_attribute`, `svg_doctype`, `svg_element`, `svg_event_handler`, `svg_external_reference`, `svg_not_utf8`, `svg_not_xml`, `svg_reference_cycle`, `svg_root`, `svg_size_unknown`, `svg_style_url`, `svg_too_large`, `svg_use_limit`, `svg_value`, `time_zone_unknown`, `transform_full_refresh_invalid`, `transform_selector_invalid`, `unknown_field`, `value_descriptions.hidden`, `value_descriptions.key_collision`, `value_descriptions.link`, `value_descriptions.not_text`, `value_descriptions.shape`, `value_descriptions.text`, `value_descriptions.two_sources`, `value_descriptions.unknown_field`, `value_descriptions.unquoted_key`, `week_starts_unknown`, `project.unusable`, `usage`.

### `mb brand reset`

Return a part of the brand, or all of it, to the default.

**Usage**

```text
mb brand reset [OPTIONS] [PART]
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb brand reset accent --dry-run --json
```

**Refusal codes**

`accent_format`, `alert_editors.not_member`, `alert_editors.unknown_team`, `apps.contract_newer`, `apps.exists`, `apps.feed_type_changed`, `apps.feed_untagged_personal`, `apps.frame_ancestors`, `apps.guests_closed`, `apps.invalid`, `apps.live_no_metric`, `apps.live_not_served`, `apps.live_order`, `apps.live_repeated`, `apps.live_sort`, `apps.manifest_differs`, `apps.manifest_invalid`, `apps.masked_filter`, `apps.name_repeated`, `apps.name_taken`, `apps.not_answering`, `apps.not_found`, `apps.not_https`, `apps.open_conflict`, `apps.open_entity`, `apps.open_key`, `apps.open_not_entity_key`, `apps.origin_invalid`, `apps.origin_not_bare`, `apps.origin_not_https`, `apps.origin_shared`, `apps.owner_missing`, `apps.owner_unreviewed`, `apps.permission_unheld`, `apps.policies_outdated`, `apps.policy_invalid`, `apps.policy_untested`, `apps.preview_font_missing`, `apps.preview_no_address`, `apps.preview_no_frame`, `apps.preview_no_holder`, `apps.preview_not_installed`, `apps.preview_not_local`, `apps.provides_key`, `apps.redirect_invalid`, `apps.scope_not_allowed`, `apps.screen_unreachable`, `apps.secret_missing`, `apps.sensitive_for_everyone`, `apps.service_account_shared`, `apps.starter_folder`, `apps.token_accepted`, `apps.try_no_key`, `apps.try_not_local`, `apps.try_unexpected`, `apps.unknown_action`, `apps.unknown_app`, `apps.unknown_column`, `apps.unknown_dimension`, `apps.unknown_metric`, `apps.unknown_open`, `apps.unknown_page`, `apps.unknown_part`, `apps.unknown_permission`, `apps.unknown_policy`, `apps.unknown_policy_tag`, `apps.unknown_record_type`, `apps.unknown_role`, `apps.unknown_screen`, `apps.unknown_service_account`, `apps.unknown_view`, `apps.view_entity`, `apps.view_key`, `apps.view_limit`, `apps.view_takes`, `apps.wildcard`, `apps.write_without_mark`, `areas.metric_domain`, `areas.unknown_domain`, `areas.unknown_metric`, `asset_conflict`, `assistants.allow_without_effect`, `assistants.client_unproven`, `assistants.deny_by_role`, `assistants.hard_to_choose`, `assistants.level_not_fitting`, `assistants.metric_by_name`, `assistants.name_taken`, `assistants.never_asked`, `assistants.policies_outdated`, `assistants.run_not_allowed`, `assistants.sends_out`, `assistants.tool_unknown`, `assistants.try_failed`, `bad_document`, `benchmark_warehouse_bills`, `brand.component`, `brand.contrast`, `brand.default_mode`, `brand.default_mode_one_mode`, `brand.density`, `brand.font_block_faces`, `brand.font_family`, `brand.font_files`, `brand.font_name`, `brand.font_no_regular`, `brand.font_not_font`, `brand.font_too_large`, `brand.font_too_many`, `brand.font_twice`, `brand.icon_wide_logo`, `brand.labels`, `brand.logo.text`, `brand.look_key`, `brand.material`, `brand.material.opaque`, `brand.media_metadata`, `brand.modes`, `brand.outside_project`, `brand.radius`, `brand.rail.logo`, `brand.rail.palette`, `brand.reset_part`, `brand.shadow`, `brand.sign_in_image_missing`, `brand.sign_in_image_too_large`, `brand.sign_in_image_too_small`, `brand.sign_in_image_type`, `brand.sign_in_video_audio`, `brand.sign_in_video_missing`, `brand.sign_in_video_too_large`, `brand.sign_in_video_too_long`, `brand.sign_in_video_type`, `brand.sign_in_video_without_image`, `brand.source_not_regular`, `brand.source_unreadable`, `brand.svg.not_clean`, `brand.svg.processing_instruction`, `brand.symlink`, `brand.tracking`, `budgets.metric_unlisted`, `budgets.no_owner_tag`, `budgets.no_plan_metric`, `budgets.not_additive`, `budgets.owner_cannot_run`, `budgets.owner_tag_invalid`, `budgets.owner_tag_unlisted`, `budgets.policies_outdated`, `budgets.several_owner_tags`, `budgets.split_binding_conflict`, `budgets.split_not_a_dimension`, `budgets.split_not_in_plan`, `budgets.split_unlisted`, `chain_argument_unknown`, `chain_load_incomplete`, `chain_skip_load_invalid`, `currency_unknown`, `data_source_environment_reference`, `domains.changed`, `domains.compiled_outdated`, `domains.dataset_missing`, `domains.groups_stale`, `domains.invalid`, `domains.literal_restricted_read`, `domains.manifest_unavailable`, `domains.metric_mismatch`, `domains.misplaced`, `domains.policies_outdated`, `domains.restricted_exposed`, `domains.undeclared`, `domains.unknown`, `domains.unresolved_model`, `domains.unresolved_relation`, `entity_keys.unknown_field`, `entity_keys.unknown_page`, `entity_keys.untested`, `entity_keys.worked_out`, `font_unknown`, `image_format`, `image_missing`, `kit.block.duplicate`, `kit.block.foreign`, `kit.block.missing`, `kit.block.stale`, `kit.chart.stretched`, `kit.compose.glow`, `kit.compose.kpi_row`, `kit.compose.primary`, `kit.file.encoding`, `kit.literal.focus`, `kit.literal.font`, `kit.literal.motion`, `kit.literal.radius`, `kit.literal.shadow`, `kit.literal.size`, `kit.literal.space`, `kit.literal.weight`, `kit.look.duplicate`, `kit.look.foreign`, `kit.look.missing`, `kit.look.stale`, `kit.preview.failed`, `kit.preview.no_stack`, `kit.preview.pending`, `kit.preview.symlink`, `kit.preview.target`, `kit.render.chart_label`, `kit.render.clipped`, `kit.render.contrast`, `kit.render.error`, `kit.render.min_size`, `kit.render.overflow`, `kit.render.series`, `kit.render.tap`, `kit.render.zoom`, `kit.role.property`, `kit.variant.stale`, `labels.edit_unsafe`, `labels.invalid`, `labels.misplaced`, `labels.undeclared`, `labels.unknown`, `labels.unknown_resource`, `lake.catalog_missing`, `lake.location_refused`, `lake.option_refused`, `lake.setting_out_of_range`, `lane.arguments_invalid`, `load.scratch_ceiling`, `load_sources_invalid`, `local_uri_invalid`, `locale_invalid`, `map_tiles.archive_invalid`, `map_tiles.fetch_refused`, `map_tiles.places_invalid`, `map_tiles.setting_invalid`, `map_tiles.too_large`, `mark_not_square`, `marts.build_failed`, `marts.date_unordered`, `marts.differ`, `marts.extension_unpinned`, `marts.not_found`, `marts.out_not_empty`, `marts.path_glob`, `marts.unknown_column`, `marts.unreadable`, `metric_values.rows_no_key`, `metric_values.rows_repeat`, `metric_values.rows_two_way`, `metric_values.rows_unknown_model`, `metric_values.rows_unreachable`, `metric_values.rows_unused`, `model_description.only_grain`, `model_folder.no_readme`, `model_folder.readme_unusable`, `name_control_character`, `name_length`, `notifications.secret_missing`, `page.many_queries`, `page.too_many_queries`, `palette.categorical.chroma`, `palette.categorical.lightness`, `palette.categorical.separation.deutan`, `palette.categorical.separation.normal`, `palette.categorical.separation.protan`, `palette.contrast.change`, `palette.contrast.ink`, `palette.contrast.input`, `palette.contrast.mark`, `palette.contrast.text`, `palette.cycle`, `palette.grounds.order`, `palette.invalid`, `palette.report.colour`, `palette.report.duplicate`, `palette.report.missing`, `palette.report.stale`, `palette.role.missing`, `palette.sequential.order`, `palette.sidebar.rail`, `palette.unknown`, `partial_build_mart_unserved`, `partial_build_synced_mart_skipped`, `partial_build_unsupported`, `partial_build_view_skipped`, `pipelines.catalog_invalid`, `pipelines.column_conflict`, `pipelines.pseudonymize_key`, `pipelines.pseudonymize_value`, `pipelines.reserved_name`, `pipelines.resource_unknown`, `pipelines.settings_invalid`, `pipelines.source_database`, `pipelines.store_moved`, `png_invalid`, `png_too_large`, `png_too_small`, `png_unsupported`, `publish.lake_refused`, `publish.served_tables`, `quality.documentation_missing`, `quality.freshness_missing`, `quality.manifest_unavailable`, `quality.ownership_missing`, `quality.questions_not_all_served`, `quality.questions_not_local`, `quality.response_invalid`, `quality.tests_missing`, `rollback_before_upgrade`, `run.failed`, `schedule_source_unknown`, `schedule_sources_job`, `semantic.ai_context_unread`, `semantic.average_of_averages`, `semantic.bracket_open`, `semantic.breakdown_metric`, `semantic.file_linked`, `semantic.format_invalid`, `semantic.formula_other_dataset`, `semantic.importance_required`, `semantic.left_out_form`, `semantic.metric_link_spelling`, `semantic.moves_with_form`, `semantic.moves_with_repeated`, `semantic.moves_with_twice`, `semantic.name_shared`, `semantic.raw_sql_reads_beyond_arguments`, `semantic.read_it_by_unknown`, `semantic.section_aliases`, `semantic.section_comparison`, `semantic.section_form`, `semantic.section_generated`, `semantic.section_link_unknown`, `semantic.section_missing`, `semantic.section_short_name`, `semantic.section_wording`, `semantic.sql_not_kept`, `semantic.tag_count`, `semantic.tag_value`, `semantic.unique_source_other_fact`, `serving_directory_unsafe`, `serving_limits_invalid`, `serving_manifest_unsupported`, `serving_retirement_unreadable`, `sign_in_line_control_character`, `sign_in_line_length`, `social_size`, `stack_invalid`, `state_baseline_missing`, `state_baseline_project_changed`, `state_baseline_unreadable`, `statement_footer_control_character`, `statement_footer_length`, `step.host_out_of_memory`, `step.out_of_memory`, `support_invalid`, `svg_attribute`, `svg_doctype`, `svg_element`, `svg_event_handler`, `svg_external_reference`, `svg_not_utf8`, `svg_not_xml`, `svg_reference_cycle`, `svg_root`, `svg_size_unknown`, `svg_style_url`, `svg_too_large`, `svg_use_limit`, `svg_value`, `time_zone_unknown`, `transform_full_refresh_invalid`, `transform_selector_invalid`, `unknown_field`, `value_descriptions.hidden`, `value_descriptions.key_collision`, `value_descriptions.link`, `value_descriptions.not_text`, `value_descriptions.shape`, `value_descriptions.text`, `value_descriptions.two_sources`, `value_descriptions.unknown_field`, `value_descriptions.unquoted_key`, `week_starts_unknown`, `project.unusable`, `usage`.

### `mb brand show`

The brand as resolved, with where each value comes from. With --json, `tokens` holds every --mb- token a report may use, with its value in each mode this project offers (mb help kit). A face from the project's own font files is named here as the app draws it; a report draws it in the `font` pin.

**Usage**

```text
mb brand show [OPTIONS]
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb brand show --json
```

**Refusal codes**

`accent_format`, `alert_editors.not_member`, `alert_editors.unknown_team`, `apps.contract_newer`, `apps.exists`, `apps.feed_type_changed`, `apps.feed_untagged_personal`, `apps.frame_ancestors`, `apps.guests_closed`, `apps.invalid`, `apps.live_no_metric`, `apps.live_not_served`, `apps.live_order`, `apps.live_repeated`, `apps.live_sort`, `apps.manifest_differs`, `apps.manifest_invalid`, `apps.masked_filter`, `apps.name_repeated`, `apps.name_taken`, `apps.not_answering`, `apps.not_found`, `apps.not_https`, `apps.open_conflict`, `apps.open_entity`, `apps.open_key`, `apps.open_not_entity_key`, `apps.origin_invalid`, `apps.origin_not_bare`, `apps.origin_not_https`, `apps.origin_shared`, `apps.owner_missing`, `apps.owner_unreviewed`, `apps.permission_unheld`, `apps.policies_outdated`, `apps.policy_invalid`, `apps.policy_untested`, `apps.preview_font_missing`, `apps.preview_no_address`, `apps.preview_no_frame`, `apps.preview_no_holder`, `apps.preview_not_installed`, `apps.preview_not_local`, `apps.provides_key`, `apps.redirect_invalid`, `apps.scope_not_allowed`, `apps.screen_unreachable`, `apps.secret_missing`, `apps.sensitive_for_everyone`, `apps.service_account_shared`, `apps.starter_folder`, `apps.token_accepted`, `apps.try_no_key`, `apps.try_not_local`, `apps.try_unexpected`, `apps.unknown_action`, `apps.unknown_app`, `apps.unknown_column`, `apps.unknown_dimension`, `apps.unknown_metric`, `apps.unknown_open`, `apps.unknown_page`, `apps.unknown_part`, `apps.unknown_permission`, `apps.unknown_policy`, `apps.unknown_policy_tag`, `apps.unknown_record_type`, `apps.unknown_role`, `apps.unknown_screen`, `apps.unknown_service_account`, `apps.unknown_view`, `apps.view_entity`, `apps.view_key`, `apps.view_limit`, `apps.view_takes`, `apps.wildcard`, `apps.write_without_mark`, `areas.metric_domain`, `areas.unknown_domain`, `areas.unknown_metric`, `asset_conflict`, `assistants.allow_without_effect`, `assistants.client_unproven`, `assistants.deny_by_role`, `assistants.hard_to_choose`, `assistants.level_not_fitting`, `assistants.metric_by_name`, `assistants.name_taken`, `assistants.never_asked`, `assistants.policies_outdated`, `assistants.run_not_allowed`, `assistants.sends_out`, `assistants.tool_unknown`, `assistants.try_failed`, `bad_document`, `benchmark_warehouse_bills`, `brand.component`, `brand.contrast`, `brand.default_mode`, `brand.default_mode_one_mode`, `brand.density`, `brand.font_block_faces`, `brand.font_family`, `brand.font_files`, `brand.font_name`, `brand.font_no_regular`, `brand.font_not_font`, `brand.font_too_large`, `brand.font_too_many`, `brand.font_twice`, `brand.icon_wide_logo`, `brand.labels`, `brand.logo.text`, `brand.look_key`, `brand.material`, `brand.material.opaque`, `brand.media_metadata`, `brand.modes`, `brand.outside_project`, `brand.radius`, `brand.rail.logo`, `brand.rail.palette`, `brand.reset_part`, `brand.shadow`, `brand.sign_in_image_missing`, `brand.sign_in_image_too_large`, `brand.sign_in_image_too_small`, `brand.sign_in_image_type`, `brand.sign_in_video_audio`, `brand.sign_in_video_missing`, `brand.sign_in_video_too_large`, `brand.sign_in_video_too_long`, `brand.sign_in_video_type`, `brand.sign_in_video_without_image`, `brand.source_not_regular`, `brand.source_unreadable`, `brand.svg.not_clean`, `brand.svg.processing_instruction`, `brand.symlink`, `brand.tracking`, `budgets.metric_unlisted`, `budgets.no_owner_tag`, `budgets.no_plan_metric`, `budgets.not_additive`, `budgets.owner_cannot_run`, `budgets.owner_tag_invalid`, `budgets.owner_tag_unlisted`, `budgets.policies_outdated`, `budgets.several_owner_tags`, `budgets.split_binding_conflict`, `budgets.split_not_a_dimension`, `budgets.split_not_in_plan`, `budgets.split_unlisted`, `chain_argument_unknown`, `chain_load_incomplete`, `chain_skip_load_invalid`, `currency_unknown`, `data_source_environment_reference`, `domains.changed`, `domains.compiled_outdated`, `domains.dataset_missing`, `domains.groups_stale`, `domains.invalid`, `domains.literal_restricted_read`, `domains.manifest_unavailable`, `domains.metric_mismatch`, `domains.misplaced`, `domains.policies_outdated`, `domains.restricted_exposed`, `domains.undeclared`, `domains.unknown`, `domains.unresolved_model`, `domains.unresolved_relation`, `entity_keys.unknown_field`, `entity_keys.unknown_page`, `entity_keys.untested`, `entity_keys.worked_out`, `font_unknown`, `image_format`, `image_missing`, `kit.block.duplicate`, `kit.block.foreign`, `kit.block.missing`, `kit.block.stale`, `kit.chart.stretched`, `kit.compose.glow`, `kit.compose.kpi_row`, `kit.compose.primary`, `kit.file.encoding`, `kit.literal.focus`, `kit.literal.font`, `kit.literal.motion`, `kit.literal.radius`, `kit.literal.shadow`, `kit.literal.size`, `kit.literal.space`, `kit.literal.weight`, `kit.look.duplicate`, `kit.look.foreign`, `kit.look.missing`, `kit.look.stale`, `kit.preview.failed`, `kit.preview.no_stack`, `kit.preview.pending`, `kit.preview.symlink`, `kit.preview.target`, `kit.render.chart_label`, `kit.render.clipped`, `kit.render.contrast`, `kit.render.error`, `kit.render.min_size`, `kit.render.overflow`, `kit.render.series`, `kit.render.tap`, `kit.render.zoom`, `kit.role.property`, `kit.variant.stale`, `labels.edit_unsafe`, `labels.invalid`, `labels.misplaced`, `labels.undeclared`, `labels.unknown`, `labels.unknown_resource`, `lake.catalog_missing`, `lake.location_refused`, `lake.option_refused`, `lake.setting_out_of_range`, `lane.arguments_invalid`, `load.scratch_ceiling`, `load_sources_invalid`, `local_uri_invalid`, `locale_invalid`, `map_tiles.archive_invalid`, `map_tiles.fetch_refused`, `map_tiles.places_invalid`, `map_tiles.setting_invalid`, `map_tiles.too_large`, `mark_not_square`, `marts.build_failed`, `marts.date_unordered`, `marts.differ`, `marts.extension_unpinned`, `marts.not_found`, `marts.out_not_empty`, `marts.path_glob`, `marts.unknown_column`, `marts.unreadable`, `metric_values.rows_no_key`, `metric_values.rows_repeat`, `metric_values.rows_two_way`, `metric_values.rows_unknown_model`, `metric_values.rows_unreachable`, `metric_values.rows_unused`, `model_description.only_grain`, `model_folder.no_readme`, `model_folder.readme_unusable`, `name_control_character`, `name_length`, `notifications.secret_missing`, `page.many_queries`, `page.too_many_queries`, `palette.categorical.chroma`, `palette.categorical.lightness`, `palette.categorical.separation.deutan`, `palette.categorical.separation.normal`, `palette.categorical.separation.protan`, `palette.contrast.change`, `palette.contrast.ink`, `palette.contrast.input`, `palette.contrast.mark`, `palette.contrast.text`, `palette.cycle`, `palette.grounds.order`, `palette.invalid`, `palette.report.colour`, `palette.report.duplicate`, `palette.report.missing`, `palette.report.stale`, `palette.role.missing`, `palette.sequential.order`, `palette.sidebar.rail`, `palette.unknown`, `partial_build_mart_unserved`, `partial_build_synced_mart_skipped`, `partial_build_unsupported`, `partial_build_view_skipped`, `pipelines.catalog_invalid`, `pipelines.column_conflict`, `pipelines.pseudonymize_key`, `pipelines.pseudonymize_value`, `pipelines.reserved_name`, `pipelines.resource_unknown`, `pipelines.settings_invalid`, `pipelines.source_database`, `pipelines.store_moved`, `png_invalid`, `png_too_large`, `png_too_small`, `png_unsupported`, `publish.lake_refused`, `publish.served_tables`, `quality.documentation_missing`, `quality.freshness_missing`, `quality.manifest_unavailable`, `quality.ownership_missing`, `quality.questions_not_all_served`, `quality.questions_not_local`, `quality.response_invalid`, `quality.tests_missing`, `rollback_before_upgrade`, `run.failed`, `schedule_source_unknown`, `schedule_sources_job`, `semantic.ai_context_unread`, `semantic.average_of_averages`, `semantic.bracket_open`, `semantic.breakdown_metric`, `semantic.file_linked`, `semantic.format_invalid`, `semantic.formula_other_dataset`, `semantic.importance_required`, `semantic.left_out_form`, `semantic.metric_link_spelling`, `semantic.moves_with_form`, `semantic.moves_with_repeated`, `semantic.moves_with_twice`, `semantic.name_shared`, `semantic.raw_sql_reads_beyond_arguments`, `semantic.read_it_by_unknown`, `semantic.section_aliases`, `semantic.section_comparison`, `semantic.section_form`, `semantic.section_generated`, `semantic.section_link_unknown`, `semantic.section_missing`, `semantic.section_short_name`, `semantic.section_wording`, `semantic.sql_not_kept`, `semantic.tag_count`, `semantic.tag_value`, `semantic.unique_source_other_fact`, `serving_directory_unsafe`, `serving_limits_invalid`, `serving_manifest_unsupported`, `serving_retirement_unreadable`, `sign_in_line_control_character`, `sign_in_line_length`, `social_size`, `stack_invalid`, `state_baseline_missing`, `state_baseline_project_changed`, `state_baseline_unreadable`, `statement_footer_control_character`, `statement_footer_length`, `step.host_out_of_memory`, `step.out_of_memory`, `support_invalid`, `svg_attribute`, `svg_doctype`, `svg_element`, `svg_event_handler`, `svg_external_reference`, `svg_not_utf8`, `svg_not_xml`, `svg_reference_cycle`, `svg_root`, `svg_size_unknown`, `svg_style_url`, `svg_too_large`, `svg_use_limit`, `svg_value`, `time_zone_unknown`, `transform_full_refresh_invalid`, `transform_selector_invalid`, `unknown_field`, `value_descriptions.hidden`, `value_descriptions.key_collision`, `value_descriptions.link`, `value_descriptions.not_text`, `value_descriptions.shape`, `value_descriptions.text`, `value_descriptions.two_sources`, `value_descriptions.unknown_field`, `value_descriptions.unquoted_key`, `week_starts_unknown`, `project.unusable`, `usage`.

### `mb brand theme`

Make the whole light and dark theme from one or two brand colours.

**Usage**

```text
mb brand theme [OPTIONS] PRIMARY
```

**Options**

- `--neutral VALUE`: A second brand colour whose hue tints the greys, such as a navy. Its chroma is capped, so grounds stay grey. Default: the primary.
- `--dark VALUE`: The accent for dark mode; derived when left out.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb brand theme "#0b6e4f" --neutral "#1b2a3a" --dry-run --json
```

**Refusal codes**

`accent_format`, `alert_editors.not_member`, `alert_editors.unknown_team`, `apps.contract_newer`, `apps.exists`, `apps.feed_type_changed`, `apps.feed_untagged_personal`, `apps.frame_ancestors`, `apps.guests_closed`, `apps.invalid`, `apps.live_no_metric`, `apps.live_not_served`, `apps.live_order`, `apps.live_repeated`, `apps.live_sort`, `apps.manifest_differs`, `apps.manifest_invalid`, `apps.masked_filter`, `apps.name_repeated`, `apps.name_taken`, `apps.not_answering`, `apps.not_found`, `apps.not_https`, `apps.open_conflict`, `apps.open_entity`, `apps.open_key`, `apps.open_not_entity_key`, `apps.origin_invalid`, `apps.origin_not_bare`, `apps.origin_not_https`, `apps.origin_shared`, `apps.owner_missing`, `apps.owner_unreviewed`, `apps.permission_unheld`, `apps.policies_outdated`, `apps.policy_invalid`, `apps.policy_untested`, `apps.preview_font_missing`, `apps.preview_no_address`, `apps.preview_no_frame`, `apps.preview_no_holder`, `apps.preview_not_installed`, `apps.preview_not_local`, `apps.provides_key`, `apps.redirect_invalid`, `apps.scope_not_allowed`, `apps.screen_unreachable`, `apps.secret_missing`, `apps.sensitive_for_everyone`, `apps.service_account_shared`, `apps.starter_folder`, `apps.token_accepted`, `apps.try_no_key`, `apps.try_not_local`, `apps.try_unexpected`, `apps.unknown_action`, `apps.unknown_app`, `apps.unknown_column`, `apps.unknown_dimension`, `apps.unknown_metric`, `apps.unknown_open`, `apps.unknown_page`, `apps.unknown_part`, `apps.unknown_permission`, `apps.unknown_policy`, `apps.unknown_policy_tag`, `apps.unknown_record_type`, `apps.unknown_role`, `apps.unknown_screen`, `apps.unknown_service_account`, `apps.unknown_view`, `apps.view_entity`, `apps.view_key`, `apps.view_limit`, `apps.view_takes`, `apps.wildcard`, `apps.write_without_mark`, `areas.metric_domain`, `areas.unknown_domain`, `areas.unknown_metric`, `asset_conflict`, `assistants.allow_without_effect`, `assistants.client_unproven`, `assistants.deny_by_role`, `assistants.hard_to_choose`, `assistants.level_not_fitting`, `assistants.metric_by_name`, `assistants.name_taken`, `assistants.never_asked`, `assistants.policies_outdated`, `assistants.run_not_allowed`, `assistants.sends_out`, `assistants.tool_unknown`, `assistants.try_failed`, `bad_document`, `benchmark_warehouse_bills`, `brand.component`, `brand.contrast`, `brand.default_mode`, `brand.default_mode_one_mode`, `brand.density`, `brand.font_block_faces`, `brand.font_family`, `brand.font_files`, `brand.font_name`, `brand.font_no_regular`, `brand.font_not_font`, `brand.font_too_large`, `brand.font_too_many`, `brand.font_twice`, `brand.icon_wide_logo`, `brand.labels`, `brand.logo.text`, `brand.look_key`, `brand.material`, `brand.material.opaque`, `brand.media_metadata`, `brand.modes`, `brand.outside_project`, `brand.radius`, `brand.rail.logo`, `brand.rail.palette`, `brand.reset_part`, `brand.shadow`, `brand.sign_in_image_missing`, `brand.sign_in_image_too_large`, `brand.sign_in_image_too_small`, `brand.sign_in_image_type`, `brand.sign_in_video_audio`, `brand.sign_in_video_missing`, `brand.sign_in_video_too_large`, `brand.sign_in_video_too_long`, `brand.sign_in_video_type`, `brand.sign_in_video_without_image`, `brand.source_not_regular`, `brand.source_unreadable`, `brand.svg.not_clean`, `brand.svg.processing_instruction`, `brand.symlink`, `brand.tracking`, `budgets.metric_unlisted`, `budgets.no_owner_tag`, `budgets.no_plan_metric`, `budgets.not_additive`, `budgets.owner_cannot_run`, `budgets.owner_tag_invalid`, `budgets.owner_tag_unlisted`, `budgets.policies_outdated`, `budgets.several_owner_tags`, `budgets.split_binding_conflict`, `budgets.split_not_a_dimension`, `budgets.split_not_in_plan`, `budgets.split_unlisted`, `chain_argument_unknown`, `chain_load_incomplete`, `chain_skip_load_invalid`, `currency_unknown`, `data_source_environment_reference`, `domains.changed`, `domains.compiled_outdated`, `domains.dataset_missing`, `domains.groups_stale`, `domains.invalid`, `domains.literal_restricted_read`, `domains.manifest_unavailable`, `domains.metric_mismatch`, `domains.misplaced`, `domains.policies_outdated`, `domains.restricted_exposed`, `domains.undeclared`, `domains.unknown`, `domains.unresolved_model`, `domains.unresolved_relation`, `entity_keys.unknown_field`, `entity_keys.unknown_page`, `entity_keys.untested`, `entity_keys.worked_out`, `font_unknown`, `image_format`, `image_missing`, `kit.block.duplicate`, `kit.block.foreign`, `kit.block.missing`, `kit.block.stale`, `kit.chart.stretched`, `kit.compose.glow`, `kit.compose.kpi_row`, `kit.compose.primary`, `kit.file.encoding`, `kit.literal.focus`, `kit.literal.font`, `kit.literal.motion`, `kit.literal.radius`, `kit.literal.shadow`, `kit.literal.size`, `kit.literal.space`, `kit.literal.weight`, `kit.look.duplicate`, `kit.look.foreign`, `kit.look.missing`, `kit.look.stale`, `kit.preview.failed`, `kit.preview.no_stack`, `kit.preview.pending`, `kit.preview.symlink`, `kit.preview.target`, `kit.render.chart_label`, `kit.render.clipped`, `kit.render.contrast`, `kit.render.error`, `kit.render.min_size`, `kit.render.overflow`, `kit.render.series`, `kit.render.tap`, `kit.render.zoom`, `kit.role.property`, `kit.variant.stale`, `labels.edit_unsafe`, `labels.invalid`, `labels.misplaced`, `labels.undeclared`, `labels.unknown`, `labels.unknown_resource`, `lake.catalog_missing`, `lake.location_refused`, `lake.option_refused`, `lake.setting_out_of_range`, `lane.arguments_invalid`, `load.scratch_ceiling`, `load_sources_invalid`, `local_uri_invalid`, `locale_invalid`, `map_tiles.archive_invalid`, `map_tiles.fetch_refused`, `map_tiles.places_invalid`, `map_tiles.setting_invalid`, `map_tiles.too_large`, `mark_not_square`, `marts.build_failed`, `marts.date_unordered`, `marts.differ`, `marts.extension_unpinned`, `marts.not_found`, `marts.out_not_empty`, `marts.path_glob`, `marts.unknown_column`, `marts.unreadable`, `metric_values.rows_no_key`, `metric_values.rows_repeat`, `metric_values.rows_two_way`, `metric_values.rows_unknown_model`, `metric_values.rows_unreachable`, `metric_values.rows_unused`, `model_description.only_grain`, `model_folder.no_readme`, `model_folder.readme_unusable`, `name_control_character`, `name_length`, `notifications.secret_missing`, `page.many_queries`, `page.too_many_queries`, `palette.categorical.chroma`, `palette.categorical.lightness`, `palette.categorical.separation.deutan`, `palette.categorical.separation.normal`, `palette.categorical.separation.protan`, `palette.contrast.change`, `palette.contrast.ink`, `palette.contrast.input`, `palette.contrast.mark`, `palette.contrast.text`, `palette.cycle`, `palette.grounds.order`, `palette.invalid`, `palette.report.colour`, `palette.report.duplicate`, `palette.report.missing`, `palette.report.stale`, `palette.role.missing`, `palette.sequential.order`, `palette.sidebar.rail`, `palette.unknown`, `partial_build_mart_unserved`, `partial_build_synced_mart_skipped`, `partial_build_unsupported`, `partial_build_view_skipped`, `pipelines.catalog_invalid`, `pipelines.column_conflict`, `pipelines.pseudonymize_key`, `pipelines.pseudonymize_value`, `pipelines.reserved_name`, `pipelines.resource_unknown`, `pipelines.settings_invalid`, `pipelines.source_database`, `pipelines.store_moved`, `png_invalid`, `png_too_large`, `png_too_small`, `png_unsupported`, `publish.lake_refused`, `publish.served_tables`, `quality.documentation_missing`, `quality.freshness_missing`, `quality.manifest_unavailable`, `quality.ownership_missing`, `quality.questions_not_all_served`, `quality.questions_not_local`, `quality.response_invalid`, `quality.tests_missing`, `rollback_before_upgrade`, `run.failed`, `schedule_source_unknown`, `schedule_sources_job`, `semantic.ai_context_unread`, `semantic.average_of_averages`, `semantic.bracket_open`, `semantic.breakdown_metric`, `semantic.file_linked`, `semantic.format_invalid`, `semantic.formula_other_dataset`, `semantic.importance_required`, `semantic.left_out_form`, `semantic.metric_link_spelling`, `semantic.moves_with_form`, `semantic.moves_with_repeated`, `semantic.moves_with_twice`, `semantic.name_shared`, `semantic.raw_sql_reads_beyond_arguments`, `semantic.read_it_by_unknown`, `semantic.section_aliases`, `semantic.section_comparison`, `semantic.section_form`, `semantic.section_generated`, `semantic.section_link_unknown`, `semantic.section_missing`, `semantic.section_short_name`, `semantic.section_wording`, `semantic.sql_not_kept`, `semantic.tag_count`, `semantic.tag_value`, `semantic.unique_source_other_fact`, `serving_directory_unsafe`, `serving_limits_invalid`, `serving_manifest_unsupported`, `serving_retirement_unreadable`, `sign_in_line_control_character`, `sign_in_line_length`, `social_size`, `stack_invalid`, `state_baseline_missing`, `state_baseline_project_changed`, `state_baseline_unreadable`, `statement_footer_control_character`, `statement_footer_length`, `step.host_out_of_memory`, `step.out_of_memory`, `support_invalid`, `svg_attribute`, `svg_doctype`, `svg_element`, `svg_event_handler`, `svg_external_reference`, `svg_not_utf8`, `svg_not_xml`, `svg_reference_cycle`, `svg_root`, `svg_size_unknown`, `svg_style_url`, `svg_too_large`, `svg_use_limit`, `svg_value`, `time_zone_unknown`, `transform_full_refresh_invalid`, `transform_selector_invalid`, `unknown_field`, `value_descriptions.hidden`, `value_descriptions.key_collision`, `value_descriptions.link`, `value_descriptions.not_text`, `value_descriptions.shape`, `value_descriptions.text`, `value_descriptions.two_sources`, `value_descriptions.unknown_field`, `value_descriptions.unquoted_key`, `week_starts_unknown`, `project.unusable`, `usage`.

## budgets

### `mb budgets list`

List live budgets, their grain, period, split dimension and exact value.

**Usage**

```text
mb budgets list [OPTIONS] METRIC
```

**Options**

- `--year VALUE`: Limit to this calendar year.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb budgets list total_net_sales_excl_vat --year 2027 --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `project.unusable`, `budgets.metric_unlisted`, `actions.batch_duplicate`, `actions.batch_size`, `actions.choice_not_fetched`, `actions.row_unknown`, `action_not_found`, `actions.field_unknown`, `actions.field_required`, `actions.connection_not_yet`, `actions.press_id_required`, `actions.press_reused`, `actions.not_approved`, `actions.not_continued`, `actions.outcome_unknown`, `actions.outside_within`, `actions.paused`, `actions.key_held`, `actions.row_changed`, `actions.row_held`, `actions.row_too_large`, `actions.row_unconfirmed`, `actions.row_unsendable`, `actions.unconfirmed`, `records.field_unknown`, `records.field_required`, `records.field_type`, `records.field_too_long`, `records.field_out_of_range`, `records.field_scale`, `records.choice_unknown`, `records.choice_count`, `records.choice_repeated`, `records.person_unknown`, `records.type_retired`, `records.type_unknown`, `records.target_invalid`, `records.record_unknown`, `records.edit_own`, `records.edit_none`, `records.follow_up_action_required`, `records.period_taken`, `records.split_and_total`, `records.split_conflict`, `records.split_value_case`, `records.metric_qualified`, `records.filter_form`, `records.filter_not_choice`, `records.filter_value`, `records.find_period_type`, `records.find_needs_metric`, `records.cursor_invalid`, `records.period_overlaps`, `records.days_incomplete`, `records.replace_uncovered`, `records.period_closed`, `records.period_closed_has_target`, `usage`.

### `mb budgets owners`

List who may set a metric's budget, and through which role.

**Usage**

```text
mb budgets owners [OPTIONS] METRIC
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb budgets owners total_net_sales_excl_vat --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `project.unusable`, `budgets.metric_unlisted`, `usage`.

### `mb budgets set`

Set period budgets with your own sign-in, all or none (at most 400 records).

**Usage**

```text
mb budgets set [OPTIONS] METRIC
```

**Options**

- `--grain VALUE`: day, month, quarter or year; inferred for CSV periods.
- `--from VALUE`: First period: YYYY-MM-DD, YYYY-MM, YYYY-Q1 or YYYY.
- `--values VALUE`: Comma-separated exact decimals for consecutive periods.
- `--file VALUE`: Budget CSV, total or split; see examples below.
- `--by VALUE`: Split dimension, used with --file.
- `--replace`: Replace budgets at another grain that these periods cover whole. Default: `false`.
- `--backfill`: Fill closed periods that have no target. A closed period that already has one stays refused. Default: `false`.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb budgets set number_of_orders --grain month --from 2027-01 --values 12,11
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `project.unusable`, `budgets.metric_unlisted`, `actions.batch_duplicate`, `actions.batch_size`, `actions.choice_not_fetched`, `actions.row_unknown`, `action_not_found`, `actions.field_unknown`, `actions.field_required`, `actions.connection_not_yet`, `actions.press_id_required`, `actions.press_reused`, `actions.not_approved`, `actions.not_continued`, `actions.outcome_unknown`, `actions.outside_within`, `actions.paused`, `actions.key_held`, `actions.row_changed`, `actions.row_held`, `actions.row_too_large`, `actions.row_unconfirmed`, `actions.row_unsendable`, `actions.unconfirmed`, `records.field_unknown`, `records.field_required`, `records.field_type`, `records.field_too_long`, `records.field_out_of_range`, `records.field_scale`, `records.choice_unknown`, `records.choice_count`, `records.choice_repeated`, `records.person_unknown`, `records.type_retired`, `records.type_unknown`, `records.target_invalid`, `records.record_unknown`, `records.edit_own`, `records.edit_none`, `records.follow_up_action_required`, `records.period_taken`, `records.split_and_total`, `records.split_conflict`, `records.split_value_case`, `records.metric_qualified`, `records.filter_form`, `records.filter_not_choice`, `records.filter_value`, `records.find_period_type`, `records.find_needs_metric`, `records.cursor_invalid`, `records.period_overlaps`, `records.days_incomplete`, `records.replace_uncovered`, `records.period_closed`, `records.period_closed_has_target`, `usage`.

## `mb build`

Build the project's four images, api, jobs, anfra and cerbos, with Docker.

**Usage**

```text
mb build [OPTIONS]
```

**Options**

- `--core VALUE`: A checkout of the Metrics Book core to build the core's images from, instead of the release this project's stack.yml pins.
- `--platform VALUE`: Docker build platform.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb build --json
```

**Refusal codes**

`dev.refused`, `project.unusable`, `build.core_version_mismatch`, `build.core_image_unavailable`, `warehouse_drops.invalid`, `accent_format`, `alert_editors.not_member`, `alert_editors.unknown_team`, `apps.contract_newer`, `apps.exists`, `apps.feed_type_changed`, `apps.feed_untagged_personal`, `apps.frame_ancestors`, `apps.guests_closed`, `apps.invalid`, `apps.live_no_metric`, `apps.live_not_served`, `apps.live_order`, `apps.live_repeated`, `apps.live_sort`, `apps.manifest_differs`, `apps.manifest_invalid`, `apps.masked_filter`, `apps.name_repeated`, `apps.name_taken`, `apps.not_answering`, `apps.not_found`, `apps.not_https`, `apps.open_conflict`, `apps.open_entity`, `apps.open_key`, `apps.open_not_entity_key`, `apps.origin_invalid`, `apps.origin_not_bare`, `apps.origin_not_https`, `apps.origin_shared`, `apps.owner_missing`, `apps.owner_unreviewed`, `apps.permission_unheld`, `apps.policies_outdated`, `apps.policy_invalid`, `apps.policy_untested`, `apps.preview_font_missing`, `apps.preview_no_address`, `apps.preview_no_frame`, `apps.preview_no_holder`, `apps.preview_not_installed`, `apps.preview_not_local`, `apps.provides_key`, `apps.redirect_invalid`, `apps.scope_not_allowed`, `apps.screen_unreachable`, `apps.secret_missing`, `apps.sensitive_for_everyone`, `apps.service_account_shared`, `apps.starter_folder`, `apps.token_accepted`, `apps.try_no_key`, `apps.try_not_local`, `apps.try_unexpected`, `apps.unknown_action`, `apps.unknown_app`, `apps.unknown_column`, `apps.unknown_dimension`, `apps.unknown_metric`, `apps.unknown_open`, `apps.unknown_page`, `apps.unknown_part`, `apps.unknown_permission`, `apps.unknown_policy`, `apps.unknown_policy_tag`, `apps.unknown_record_type`, `apps.unknown_role`, `apps.unknown_screen`, `apps.unknown_service_account`, `apps.unknown_view`, `apps.view_entity`, `apps.view_key`, `apps.view_limit`, `apps.view_takes`, `apps.wildcard`, `apps.write_without_mark`, `areas.metric_domain`, `areas.unknown_domain`, `areas.unknown_metric`, `asset_conflict`, `assistants.allow_without_effect`, `assistants.client_unproven`, `assistants.deny_by_role`, `assistants.hard_to_choose`, `assistants.level_not_fitting`, `assistants.metric_by_name`, `assistants.name_taken`, `assistants.never_asked`, `assistants.policies_outdated`, `assistants.run_not_allowed`, `assistants.sends_out`, `assistants.tool_unknown`, `assistants.try_failed`, `bad_document`, `benchmark_warehouse_bills`, `brand.component`, `brand.contrast`, `brand.default_mode`, `brand.default_mode_one_mode`, `brand.density`, `brand.font_block_faces`, `brand.font_family`, `brand.font_files`, `brand.font_name`, `brand.font_no_regular`, `brand.font_not_font`, `brand.font_too_large`, `brand.font_too_many`, `brand.font_twice`, `brand.icon_wide_logo`, `brand.labels`, `brand.logo.text`, `brand.look_key`, `brand.material`, `brand.material.opaque`, `brand.media_metadata`, `brand.modes`, `brand.outside_project`, `brand.radius`, `brand.rail.logo`, `brand.rail.palette`, `brand.reset_part`, `brand.shadow`, `brand.sign_in_image_missing`, `brand.sign_in_image_too_large`, `brand.sign_in_image_too_small`, `brand.sign_in_image_type`, `brand.sign_in_video_audio`, `brand.sign_in_video_missing`, `brand.sign_in_video_too_large`, `brand.sign_in_video_too_long`, `brand.sign_in_video_type`, `brand.sign_in_video_without_image`, `brand.source_not_regular`, `brand.source_unreadable`, `brand.svg.not_clean`, `brand.svg.processing_instruction`, `brand.symlink`, `brand.tracking`, `budgets.metric_unlisted`, `budgets.no_owner_tag`, `budgets.no_plan_metric`, `budgets.not_additive`, `budgets.owner_cannot_run`, `budgets.owner_tag_invalid`, `budgets.owner_tag_unlisted`, `budgets.policies_outdated`, `budgets.several_owner_tags`, `budgets.split_binding_conflict`, `budgets.split_not_a_dimension`, `budgets.split_not_in_plan`, `budgets.split_unlisted`, `chain_argument_unknown`, `chain_load_incomplete`, `chain_skip_load_invalid`, `currency_unknown`, `data_source_environment_reference`, `domains.changed`, `domains.compiled_outdated`, `domains.dataset_missing`, `domains.groups_stale`, `domains.invalid`, `domains.literal_restricted_read`, `domains.manifest_unavailable`, `domains.metric_mismatch`, `domains.misplaced`, `domains.policies_outdated`, `domains.restricted_exposed`, `domains.undeclared`, `domains.unknown`, `domains.unresolved_model`, `domains.unresolved_relation`, `entity_keys.unknown_field`, `entity_keys.unknown_page`, `entity_keys.untested`, `entity_keys.worked_out`, `font_unknown`, `image_format`, `image_missing`, `kit.block.duplicate`, `kit.block.foreign`, `kit.block.missing`, `kit.block.stale`, `kit.chart.stretched`, `kit.compose.glow`, `kit.compose.kpi_row`, `kit.compose.primary`, `kit.file.encoding`, `kit.literal.focus`, `kit.literal.font`, `kit.literal.motion`, `kit.literal.radius`, `kit.literal.shadow`, `kit.literal.size`, `kit.literal.space`, `kit.literal.weight`, `kit.look.duplicate`, `kit.look.foreign`, `kit.look.missing`, `kit.look.stale`, `kit.preview.failed`, `kit.preview.no_stack`, `kit.preview.pending`, `kit.preview.symlink`, `kit.preview.target`, `kit.render.chart_label`, `kit.render.clipped`, `kit.render.contrast`, `kit.render.error`, `kit.render.min_size`, `kit.render.overflow`, `kit.render.series`, `kit.render.tap`, `kit.render.zoom`, `kit.role.property`, `kit.variant.stale`, `labels.edit_unsafe`, `labels.invalid`, `labels.misplaced`, `labels.undeclared`, `labels.unknown`, `labels.unknown_resource`, `lake.catalog_missing`, `lake.location_refused`, `lake.option_refused`, `lake.setting_out_of_range`, `lane.arguments_invalid`, `load.scratch_ceiling`, `load_sources_invalid`, `local_uri_invalid`, `locale_invalid`, `map_tiles.archive_invalid`, `map_tiles.fetch_refused`, `map_tiles.places_invalid`, `map_tiles.setting_invalid`, `map_tiles.too_large`, `mark_not_square`, `marts.build_failed`, `marts.date_unordered`, `marts.differ`, `marts.extension_unpinned`, `marts.not_found`, `marts.out_not_empty`, `marts.path_glob`, `marts.unknown_column`, `marts.unreadable`, `metric_values.rows_no_key`, `metric_values.rows_repeat`, `metric_values.rows_two_way`, `metric_values.rows_unknown_model`, `metric_values.rows_unreachable`, `metric_values.rows_unused`, `model_description.only_grain`, `model_folder.no_readme`, `model_folder.readme_unusable`, `name_control_character`, `name_length`, `notifications.secret_missing`, `page.many_queries`, `page.too_many_queries`, `palette.categorical.chroma`, `palette.categorical.lightness`, `palette.categorical.separation.deutan`, `palette.categorical.separation.normal`, `palette.categorical.separation.protan`, `palette.contrast.change`, `palette.contrast.ink`, `palette.contrast.input`, `palette.contrast.mark`, `palette.contrast.text`, `palette.cycle`, `palette.grounds.order`, `palette.invalid`, `palette.report.colour`, `palette.report.duplicate`, `palette.report.missing`, `palette.report.stale`, `palette.role.missing`, `palette.sequential.order`, `palette.sidebar.rail`, `palette.unknown`, `partial_build_mart_unserved`, `partial_build_synced_mart_skipped`, `partial_build_unsupported`, `partial_build_view_skipped`, `pipelines.catalog_invalid`, `pipelines.column_conflict`, `pipelines.pseudonymize_key`, `pipelines.pseudonymize_value`, `pipelines.reserved_name`, `pipelines.resource_unknown`, `pipelines.settings_invalid`, `pipelines.source_database`, `pipelines.store_moved`, `png_invalid`, `png_too_large`, `png_too_small`, `png_unsupported`, `publish.lake_refused`, `publish.served_tables`, `quality.documentation_missing`, `quality.freshness_missing`, `quality.manifest_unavailable`, `quality.ownership_missing`, `quality.questions_not_all_served`, `quality.questions_not_local`, `quality.response_invalid`, `quality.tests_missing`, `rollback_before_upgrade`, `run.failed`, `schedule_source_unknown`, `schedule_sources_job`, `semantic.ai_context_unread`, `semantic.average_of_averages`, `semantic.bracket_open`, `semantic.breakdown_metric`, `semantic.file_linked`, `semantic.format_invalid`, `semantic.formula_other_dataset`, `semantic.importance_required`, `semantic.left_out_form`, `semantic.metric_link_spelling`, `semantic.moves_with_form`, `semantic.moves_with_repeated`, `semantic.moves_with_twice`, `semantic.name_shared`, `semantic.raw_sql_reads_beyond_arguments`, `semantic.read_it_by_unknown`, `semantic.section_aliases`, `semantic.section_comparison`, `semantic.section_form`, `semantic.section_generated`, `semantic.section_link_unknown`, `semantic.section_missing`, `semantic.section_short_name`, `semantic.section_wording`, `semantic.sql_not_kept`, `semantic.tag_count`, `semantic.tag_value`, `semantic.unique_source_other_fact`, `serving_directory_unsafe`, `serving_limits_invalid`, `serving_manifest_unsupported`, `serving_retirement_unreadable`, `sign_in_line_control_character`, `sign_in_line_length`, `social_size`, `stack_invalid`, `state_baseline_missing`, `state_baseline_project_changed`, `state_baseline_unreadable`, `statement_footer_control_character`, `statement_footer_length`, `step.host_out_of_memory`, `step.out_of_memory`, `support_invalid`, `svg_attribute`, `svg_doctype`, `svg_element`, `svg_event_handler`, `svg_external_reference`, `svg_not_utf8`, `svg_not_xml`, `svg_reference_cycle`, `svg_root`, `svg_size_unknown`, `svg_style_url`, `svg_too_large`, `svg_use_limit`, `svg_value`, `time_zone_unknown`, `transform_full_refresh_invalid`, `transform_selector_invalid`, `unknown_field`, `value_descriptions.hidden`, `value_descriptions.key_collision`, `value_descriptions.link`, `value_descriptions.not_text`, `value_descriptions.shape`, `value_descriptions.text`, `value_descriptions.two_sources`, `value_descriptions.unknown_field`, `value_descriptions.unquoted_key`, `week_starts_unknown`, `styles.class_unknown`, `styles.contrast`, `styles.file`, `styles.hides`, `styles.import`, `styles.important`, `styles.math`, `styles.media`, `styles.property`, `styles.selector`, `styles.syntax`, `styles.too_large`, `styles.value`, `layouts.column_unknown`, `layouts.extends`, `layouts.group_conflict`, `layouts.limit`, `layouts.name`, `layouts.option`, `layouts.part_missing`, `layouts.part_twice`, `layouts.part_unknown`, `layouts.span`, `layouts.sticky_twice`, `layouts.top_bar`, `layouts.unknown`, `anonymous_role_not_viewer`, `anonymous_needs_sample_data`, `anonymous_paid_key`, `anonymous_not_sample_project`, `anonymous_schema`, `secrets.check`, `secrets.refused`, `codeowners.encoding`, `codeowners.syntax`, `codeowners.owner`, `codeowners.pattern`, `codeowners.size`, `sync.adapter_unregistered`, `warehouse.build_not_ready`, `build.dbt_path_outside`, `build.uncommitted_files`, `sync.unavailable`, `sync.definition_changed`, `sync.snapshot_unavailable`, `sync.pending_load`, `sync.destination_address`, `sync.non_idempotent`, `sync.limit_exceeded`, `sync.delivery_ambiguous`, `sync.preview_local_only`, `sync.contract`, `sync.deadline`, `sync.state_lost`, `sync.state_insecure`, `sync.storage_exceeded`, `sync.busy`, `sync.lock_lost`, `sync.invalid`, `sync.quota_exceeded`, `sync.result_failed`, `sync.transaction`, `sync.uncertain`, `sync.masking_key_missing`, `sync.unmask_refused`, `sync.field_denied`, `policy_tags.lineage_untagged`, `sync.key_masked`, `sync.review_required`, `sync.review_unverified`, `sync.package_lock_untracked`, `sync.package_contents_unpinned`, `usage`.

## `mb check`

Run the format checks, linters, types and tests a change calls for.

**Usage**

```text
mb check [OPTIONS]
```

**Options**

- `--only VALUE`: Run named checks and dependencies; repeat: --only ruff_check.
- `--staged`: Check the staged files instead of the branch's changes. During a merge, the staged files that differ from MERGE_HEAD. Default: `false`.
- `--all`: Check every file and scan local builds. Fixable HIGH/CRITICAL fail; unfixed HIGH warn, unfixed CRITICAL need a reviewed core exception. Missing builds warn. In the core, a full run keeps every *_security_test file and the e2e groups that hold one; the other pytest apps/cli, pytest stack/runner and web stack files and e2e groups wait for MB_TEST_ROTATION=all, and --json lists them under left_out_by_design and security_only. Default: `false`.
- `--area`: Run every test of each changed area instead of the light set. A project always does. Default: `false`.
- `--no-docker`: Leave Docker tests out of the core light set. Default: `false`.
- `--no-tests`: Run the core light set's format, lint and type checks and none of its tests, as the commit hook does. Default: `false`.
- `--dry-run`: Print the checks and tests it would run; run nothing. Default: `false`.
- `--no-cache`: Run every check, and keep no result for a later run. Default: `false`.
- `--e2e`: Also run the end-to-end test: mb dev up on examples/ecommerce. Needs Docker and the core's checkout. Default: `false`.
- `--protected-base VALUE`: Protected review base of syncs and new app folders; defaults to origin's default branch.
- `--jobs VALUE`: Budget of slots; defaults to one per usable CPU (affinity and cgroup limits, capped by the Docker engine's CPUs), fewer when memory cannot hold them. A heavier check runs alone; --jobs 1 runs serially.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb check --jobs 4 --json
```

**Refusal codes**

`check.run`, `check.unknown_name`, `conventions.invalid`, `conventions.unknown`, `conventions.fixed`, `conventions.conflict`, `conventions.exception_invalid`, `conventions.exception_unused`, `conventions.required_section_off`, `check.duration_ledger_invalid`, `check.node_modules_missing`, `check.deadline`, `check.test_image`, `check.e2e_unavailable`, `secrets.refused`, `secrets.check`, `codeowners.encoding`, `codeowners.syntax`, `codeowners.owner`, `codeowners.pattern`, `codeowners.size`, `anonymous_role_not_viewer`, `anonymous_needs_sample_data`, `anonymous_paid_key`, `anonymous_not_sample_project`, `anonymous_schema`, `warehouse_drops.invalid`, `warehouse.build_not_ready`, `check_required`, `sync.review_required`, `sync.review_unverified`, `sync.package_lock_untracked`, `sync.package_contents_unpinned`, `sync.destination_address`, `sync.non_idempotent`, `sync.adapter_unregistered`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

## connections

### `mb connections list`

List metadata; returned revoke descriptions are never executed.

**Usage**

```text
mb connections list [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb connections list --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `access.scope_required`, `usage`.

### `mb connections revoke`

Revoke an explicit CLI or OAuth connection id without prompting.

**Usage**

```text
mb connections revoke [OPTIONS] ID
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb connections revoke cli_<digest> --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `access.scope_required`, `usage`.

### `mb connections test`

Show what a connection sends for the made-up secrets in its test.

**Usage**

```text
mb connections test [OPTIONS] NAME
```

**Options**

- `--project VALUE`: A folder in the project. Default: the working directory.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb connections test crm --json
```

**Refusal codes**

`connections.auth_incomplete`, `connections.auth_invalid`, `connections.auth_unknown`, `connections.header_invalid`, `connections.invalid`, `connections.kind_unsupported`, `connections.origin_invalid`, `connections.path_invalid`, `connections.secrets_invalid`, `connections.secret_name_invalid`, `connections.test_failed`, `connections.test_invalid`, `connections.test_missing`, `connections.token_url_unsafe`, `connections.unknown`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

## conventions

### `mb conventions apply`

Validate conventions.yml, generate agent guidance and check changed rules.

**Usage**

```text
mb conventions apply [OPTIONS]
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.
- `--baseline`: Record exceptions for current failures of changed rules. Default: `false`.
- `--reason VALUE`: Plain-text reason required with --baseline.

**Example**

```bash
mb conventions apply --dry-run --json
```

**Refusal codes**

`conventions.invalid`, `conventions.unknown`, `conventions.fixed`, `conventions.conflict`, `conventions.exception_invalid`, `conventions.required_section_off`, `check.run`, `check_required`, `repository.not_found`, `project.unusable`, `brand.symlink`, `brand.outside_project`, `transaction.busy`, `transaction.rollback_failed`, `filesystem.error`, `usage`.

### `mb conventions reset`

Remove a rule's setting, off entry and exceptions, then regenerate guidance.

**Usage**

```text
mb conventions reset [OPTIONS] [RULE]
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb conventions reset models.prefixes --dry-run --json
```

**Refusal codes**

`conventions.invalid`, `conventions.unknown`, `conventions.fixed`, `conventions.conflict`, `conventions.exception_invalid`, `conventions.required_section_off`, `check.run`, `check_required`, `repository.not_found`, `project.unusable`, `brand.symlink`, `brand.outside_project`, `transaction.busy`, `transaction.rollback_failed`, `filesystem.error`, `usage`.

### `mb conventions show`

List rules, their sources, allowed values, off states and exception counts, and the documentation sections of all six types.

**Usage**

```text
mb conventions show [OPTIONS]
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb conventions show --json
```

**Refusal codes**

`conventions.invalid`, `conventions.unknown`, `conventions.fixed`, `conventions.conflict`, `conventions.exception_invalid`, `conventions.required_section_off`, `check.run`, `check_required`, `repository.not_found`, `project.unusable`, `brand.symlink`, `brand.outside_project`, `transaction.busy`, `transaction.rollback_failed`, `filesystem.error`, `usage`.

## curation

### curation alert-editors

#### `mb curation alert-editors list`

List every team shell.yml declares, its editors, counts and revision.

**Usage**

```text
mb curation alert-editors list [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb curation alert-editors list --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `curation.target_unavailable`, `curation.invalid_home`, `curation.item_replaced`, `curation.unknown_team`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.target_unavailable`, `usage`.

#### `mb curation alert-editors set`

Replace alert editors atomically as an admin with access:write.

**Usage**

```text
mb curation alert-editors set [OPTIONS] ROLE
```

**Options**

- `--expect-revision VALUE`: Displayed revision; 0 means absent. Stale edits refuse. Required.
- `--people VALUE`: Editor email or ID; repeat for each person. Replaces the whole set.
- `--clear`: Remove every editor; cannot be combined with --people. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb curation alert-editors set finance --clear --expect-revision 0 --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `curation.target_unavailable`, `curation.invalid_home`, `curation.item_replaced`, `curation.unknown_team`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.target_unavailable`, `alert_editors.not_member`, `alert_editors.unknown_team`, `usage`.

### `mb curation home`

Read your resolved home and catalog fallback with metrics:read.

**Usage**

```text
mb curation home [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb curation home --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `curation.target_unavailable`, `curation.invalid_home`, `curation.item_replaced`, `curation.unknown_team`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.target_unavailable`, `usage`.

### curation teams

#### `mb curation teams clear`

Clear directly with access:write. Repeated clears report no change.

**Usage**

```text
mb curation teams clear [OPTIONS] ROLE
```

**Options**

- `--expect-revision VALUE`: Displayed revision; 0 means absent. Stale edits refuse. Required.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb curation teams clear finance --expect-revision 1 --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `curation.target_unavailable`, `curation.invalid_home`, `curation.item_replaced`, `curation.unknown_team`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.target_unavailable`, `usage`.

#### `mb curation teams edit`

Replace heading and items directly with access:write. Never retries.

**Usage**

```text
mb curation teams edit [OPTIONS] ROLE
```

**Options**

- `--from VALUE`: One-shot JSON: optional heading, items of {kind,target_name} (area, metric, report or page) or retained {id}. For a page, use a path without parameters, such as management/overview. Never a project file. Required.
- `--expect-revision VALUE`: Displayed revision; 0 means absent. Stale edits refuse. Required.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb curation teams edit finance --from home.json --expect-revision 1 --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `curation.target_unavailable`, `curation.invalid_home`, `curation.item_replaced`, `curation.unknown_team`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.target_unavailable`, `usage`.

#### `mb curation teams list`

List your visible teams; management requires read_access.

**Usage**

```text
mb curation teams list [OPTIONS]
```

**Options**

- `--manage`: Read editable slots. Default: `false`.
- `--limit VALUE`: Page size, from 1 to 200. Default: `50`.
- `--cursor VALUE`: Cursor from the previous page.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb curation teams list --manage --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `curation.target_unavailable`, `curation.invalid_home`, `curation.item_replaced`, `curation.unknown_team`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.target_unavailable`, `usage`.

#### `mb curation teams view`

Read a team; --manage includes unavailable slots without their targets.

**Usage**

```text
mb curation teams view [OPTIONS] ROLE
```

**Options**

- `--manage`: Read editable slots. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb curation teams view finance --manage --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `curation.target_unavailable`, `curation.invalid_home`, `curation.item_replaced`, `curation.unknown_team`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.target_unavailable`, `usage`.

## `mb dataset`

Read one authorized dataset from the deployment.

**Usage**

```text
mb dataset [OPTIONS] NAME
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb dataset sales --url https://metrics.example.com --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

## dev

### `mb dev clean`

Remove what test runs left behind in Docker and on disk.

**Usage**

```text
mb dev clean [OPTIONS]
```

**Options**

- `--older-than VALUE`: Hours a test object must have existed before it is removed. Default: `6`.
- `--checkouts VALUE`: A folder of per-commit clones, one named by each 40-character commit. A clone whose results are written, or with no results and untouched for --older-than hours, is removed with every test object labelled with it once no run holds its lock.
- `--build-cache-cap VALUE`: GB of build cache to allow. Default: on a test host, 10% of the disk Docker keeps its data on, from 10 to 50; elsewhere 50.
- `--if-free-below VALUE`: Do nothing unless Docker's disk has less than this percent free. Refused where that disk cannot be measured, such as Docker Desktop.
- `--dry-run`: List what would go and its bytes; remove nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb dev clean --dry-run --json
```

**Refusal codes**

`dev.refused`, `usage`.

### `mb dev down`

Stop the stack and remove its containers. The database and the data stay.

**Usage**

```text
mb dev down [OPTIONS]
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb dev down --json
```

**Refusal codes**

`dev.refused`, `project.unusable`, `build.core_version_mismatch`, `build.core_image_unavailable`, `warehouse_drops.invalid`, `usage`.

### `mb dev logs`

Show the last lines a service wrote.

**Usage**

```text
mb dev logs [OPTIONS] SERVICE
```

**Options**

- `--tail VALUE`: How many of the last lines to show. Default: `200`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb dev logs api --tail 50 --json
```

**Refusal codes**

`dev.refused`, `project.unusable`, `build.core_version_mismatch`, `build.core_image_unavailable`, `warehouse_drops.invalid`, `usage`.

### `mb dev reset`

Stop the stack and throw its data away: the database, the marts, the build.

**Usage**

```text
mb dev reset [OPTIONS]
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb dev reset --json
```

**Refusal codes**

`dev.refused`, `project.unusable`, `build.core_version_mismatch`, `build.core_image_unavailable`, `warehouse_drops.invalid`, `usage`.

### `mb dev run`

Request one job on this checkout's local dev stack.

**Usage**

```text
mb dev run [OPTIONS] PIPELINE
```

**Options**

- `--wait`: Wait for the run and exit by its outcome. Default: `false`.
- `--dry-run`: Show the job without requesting it. Default: `false`.
- `--timeout VALUE`: Seconds to wait with --wait; the run continues after timeout. Default: `600`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb dev run chain --wait --json
```

**Refusal codes**

`dev.refused`, `project.unusable`, `build.core_version_mismatch`, `build.core_image_unavailable`, `warehouse_drops.invalid`, `dev.stack_stopped`, `dev.chain_running`, `dev.pipeline_unknown`, `dev.remote_target`, `dev.request_id_invalid`, `dev.run_failed`, `dev.run_pending`, `dev.run_status_invalid`, `accent_format`, `alert_editors.not_member`, `alert_editors.unknown_team`, `apps.contract_newer`, `apps.exists`, `apps.feed_type_changed`, `apps.feed_untagged_personal`, `apps.frame_ancestors`, `apps.guests_closed`, `apps.invalid`, `apps.live_no_metric`, `apps.live_not_served`, `apps.live_order`, `apps.live_repeated`, `apps.live_sort`, `apps.manifest_differs`, `apps.manifest_invalid`, `apps.masked_filter`, `apps.name_repeated`, `apps.name_taken`, `apps.not_answering`, `apps.not_found`, `apps.not_https`, `apps.open_conflict`, `apps.open_entity`, `apps.open_key`, `apps.open_not_entity_key`, `apps.origin_invalid`, `apps.origin_not_bare`, `apps.origin_not_https`, `apps.origin_shared`, `apps.owner_missing`, `apps.owner_unreviewed`, `apps.permission_unheld`, `apps.policies_outdated`, `apps.policy_invalid`, `apps.policy_untested`, `apps.preview_font_missing`, `apps.preview_no_address`, `apps.preview_no_frame`, `apps.preview_no_holder`, `apps.preview_not_installed`, `apps.preview_not_local`, `apps.provides_key`, `apps.redirect_invalid`, `apps.scope_not_allowed`, `apps.screen_unreachable`, `apps.secret_missing`, `apps.sensitive_for_everyone`, `apps.service_account_shared`, `apps.starter_folder`, `apps.token_accepted`, `apps.try_no_key`, `apps.try_not_local`, `apps.try_unexpected`, `apps.unknown_action`, `apps.unknown_app`, `apps.unknown_column`, `apps.unknown_dimension`, `apps.unknown_metric`, `apps.unknown_open`, `apps.unknown_page`, `apps.unknown_part`, `apps.unknown_permission`, `apps.unknown_policy`, `apps.unknown_policy_tag`, `apps.unknown_record_type`, `apps.unknown_role`, `apps.unknown_screen`, `apps.unknown_service_account`, `apps.unknown_view`, `apps.view_entity`, `apps.view_key`, `apps.view_limit`, `apps.view_takes`, `apps.wildcard`, `apps.write_without_mark`, `areas.metric_domain`, `areas.unknown_domain`, `areas.unknown_metric`, `asset_conflict`, `assistants.allow_without_effect`, `assistants.client_unproven`, `assistants.deny_by_role`, `assistants.hard_to_choose`, `assistants.level_not_fitting`, `assistants.metric_by_name`, `assistants.name_taken`, `assistants.never_asked`, `assistants.policies_outdated`, `assistants.run_not_allowed`, `assistants.sends_out`, `assistants.tool_unknown`, `assistants.try_failed`, `bad_document`, `benchmark_warehouse_bills`, `brand.component`, `brand.contrast`, `brand.default_mode`, `brand.default_mode_one_mode`, `brand.density`, `brand.font_block_faces`, `brand.font_family`, `brand.font_files`, `brand.font_name`, `brand.font_no_regular`, `brand.font_not_font`, `brand.font_too_large`, `brand.font_too_many`, `brand.font_twice`, `brand.icon_wide_logo`, `brand.labels`, `brand.logo.text`, `brand.look_key`, `brand.material`, `brand.material.opaque`, `brand.media_metadata`, `brand.modes`, `brand.outside_project`, `brand.radius`, `brand.rail.logo`, `brand.rail.palette`, `brand.reset_part`, `brand.shadow`, `brand.sign_in_image_missing`, `brand.sign_in_image_too_large`, `brand.sign_in_image_too_small`, `brand.sign_in_image_type`, `brand.sign_in_video_audio`, `brand.sign_in_video_missing`, `brand.sign_in_video_too_large`, `brand.sign_in_video_too_long`, `brand.sign_in_video_type`, `brand.sign_in_video_without_image`, `brand.source_not_regular`, `brand.source_unreadable`, `brand.svg.not_clean`, `brand.svg.processing_instruction`, `brand.symlink`, `brand.tracking`, `budgets.metric_unlisted`, `budgets.no_owner_tag`, `budgets.no_plan_metric`, `budgets.not_additive`, `budgets.owner_cannot_run`, `budgets.owner_tag_invalid`, `budgets.owner_tag_unlisted`, `budgets.policies_outdated`, `budgets.several_owner_tags`, `budgets.split_binding_conflict`, `budgets.split_not_a_dimension`, `budgets.split_not_in_plan`, `budgets.split_unlisted`, `chain_argument_unknown`, `chain_load_incomplete`, `chain_skip_load_invalid`, `currency_unknown`, `data_source_environment_reference`, `domains.changed`, `domains.compiled_outdated`, `domains.dataset_missing`, `domains.groups_stale`, `domains.invalid`, `domains.literal_restricted_read`, `domains.manifest_unavailable`, `domains.metric_mismatch`, `domains.misplaced`, `domains.policies_outdated`, `domains.restricted_exposed`, `domains.undeclared`, `domains.unknown`, `domains.unresolved_model`, `domains.unresolved_relation`, `entity_keys.unknown_field`, `entity_keys.unknown_page`, `entity_keys.untested`, `entity_keys.worked_out`, `font_unknown`, `image_format`, `image_missing`, `kit.block.duplicate`, `kit.block.foreign`, `kit.block.missing`, `kit.block.stale`, `kit.chart.stretched`, `kit.compose.glow`, `kit.compose.kpi_row`, `kit.compose.primary`, `kit.file.encoding`, `kit.literal.focus`, `kit.literal.font`, `kit.literal.motion`, `kit.literal.radius`, `kit.literal.shadow`, `kit.literal.size`, `kit.literal.space`, `kit.literal.weight`, `kit.look.duplicate`, `kit.look.foreign`, `kit.look.missing`, `kit.look.stale`, `kit.preview.failed`, `kit.preview.no_stack`, `kit.preview.pending`, `kit.preview.symlink`, `kit.preview.target`, `kit.render.chart_label`, `kit.render.clipped`, `kit.render.contrast`, `kit.render.error`, `kit.render.min_size`, `kit.render.overflow`, `kit.render.series`, `kit.render.tap`, `kit.render.zoom`, `kit.role.property`, `kit.variant.stale`, `labels.edit_unsafe`, `labels.invalid`, `labels.misplaced`, `labels.undeclared`, `labels.unknown`, `labels.unknown_resource`, `lake.catalog_missing`, `lake.location_refused`, `lake.option_refused`, `lake.setting_out_of_range`, `lane.arguments_invalid`, `load.scratch_ceiling`, `load_sources_invalid`, `local_uri_invalid`, `locale_invalid`, `map_tiles.archive_invalid`, `map_tiles.fetch_refused`, `map_tiles.places_invalid`, `map_tiles.setting_invalid`, `map_tiles.too_large`, `mark_not_square`, `marts.build_failed`, `marts.date_unordered`, `marts.differ`, `marts.extension_unpinned`, `marts.not_found`, `marts.out_not_empty`, `marts.path_glob`, `marts.unknown_column`, `marts.unreadable`, `metric_values.rows_no_key`, `metric_values.rows_repeat`, `metric_values.rows_two_way`, `metric_values.rows_unknown_model`, `metric_values.rows_unreachable`, `metric_values.rows_unused`, `model_description.only_grain`, `model_folder.no_readme`, `model_folder.readme_unusable`, `name_control_character`, `name_length`, `notifications.secret_missing`, `page.many_queries`, `page.too_many_queries`, `palette.categorical.chroma`, `palette.categorical.lightness`, `palette.categorical.separation.deutan`, `palette.categorical.separation.normal`, `palette.categorical.separation.protan`, `palette.contrast.change`, `palette.contrast.ink`, `palette.contrast.input`, `palette.contrast.mark`, `palette.contrast.text`, `palette.cycle`, `palette.grounds.order`, `palette.invalid`, `palette.report.colour`, `palette.report.duplicate`, `palette.report.missing`, `palette.report.stale`, `palette.role.missing`, `palette.sequential.order`, `palette.sidebar.rail`, `palette.unknown`, `partial_build_mart_unserved`, `partial_build_synced_mart_skipped`, `partial_build_unsupported`, `partial_build_view_skipped`, `pipelines.catalog_invalid`, `pipelines.column_conflict`, `pipelines.pseudonymize_key`, `pipelines.pseudonymize_value`, `pipelines.reserved_name`, `pipelines.resource_unknown`, `pipelines.settings_invalid`, `pipelines.source_database`, `pipelines.store_moved`, `png_invalid`, `png_too_large`, `png_too_small`, `png_unsupported`, `publish.lake_refused`, `publish.served_tables`, `quality.documentation_missing`, `quality.freshness_missing`, `quality.manifest_unavailable`, `quality.ownership_missing`, `quality.questions_not_all_served`, `quality.questions_not_local`, `quality.response_invalid`, `quality.tests_missing`, `rollback_before_upgrade`, `run.failed`, `schedule_source_unknown`, `schedule_sources_job`, `semantic.ai_context_unread`, `semantic.average_of_averages`, `semantic.bracket_open`, `semantic.breakdown_metric`, `semantic.file_linked`, `semantic.format_invalid`, `semantic.formula_other_dataset`, `semantic.importance_required`, `semantic.left_out_form`, `semantic.metric_link_spelling`, `semantic.moves_with_form`, `semantic.moves_with_repeated`, `semantic.moves_with_twice`, `semantic.name_shared`, `semantic.raw_sql_reads_beyond_arguments`, `semantic.read_it_by_unknown`, `semantic.section_aliases`, `semantic.section_comparison`, `semantic.section_form`, `semantic.section_generated`, `semantic.section_link_unknown`, `semantic.section_missing`, `semantic.section_short_name`, `semantic.section_wording`, `semantic.sql_not_kept`, `semantic.tag_count`, `semantic.tag_value`, `semantic.unique_source_other_fact`, `serving_directory_unsafe`, `serving_limits_invalid`, `serving_manifest_unsupported`, `serving_retirement_unreadable`, `sign_in_line_control_character`, `sign_in_line_length`, `social_size`, `stack_invalid`, `state_baseline_missing`, `state_baseline_project_changed`, `state_baseline_unreadable`, `statement_footer_control_character`, `statement_footer_length`, `step.host_out_of_memory`, `step.out_of_memory`, `support_invalid`, `svg_attribute`, `svg_doctype`, `svg_element`, `svg_event_handler`, `svg_external_reference`, `svg_not_utf8`, `svg_not_xml`, `svg_reference_cycle`, `svg_root`, `svg_size_unknown`, `svg_style_url`, `svg_too_large`, `svg_use_limit`, `svg_value`, `time_zone_unknown`, `transform_full_refresh_invalid`, `transform_selector_invalid`, `unknown_field`, `value_descriptions.hidden`, `value_descriptions.key_collision`, `value_descriptions.link`, `value_descriptions.not_text`, `value_descriptions.shape`, `value_descriptions.text`, `value_descriptions.two_sources`, `value_descriptions.unknown_field`, `value_descriptions.unquoted_key`, `week_starts_unknown`, `usage`.

### `mb dev up`

Build the images and start the stack, with the dev sign-in on and sample data.

**Usage**

```text
mb dev up [OPTIONS]
```

**Options**

- `--core VALUE`: A checkout of the Metrics Book core to build the core's images from, instead of the release this project's stack.yml pins.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.
- `--with-monitoring`: Bootstrap local monitoring credentials and start the restarts_only profile. Create the local textfiles folder and empty .gitkeep when absent; JSON lists created paths in changed. Default: `false`.
- `--wait`: Wait until the sample data run has passed, catalog included, and exit by its outcome. Default: `false`.
- `--app VALUE`: Where you run an app of apps/ on this machine, such as purchasing=http://purchasing.localhost:5174. Repeat it for each app, and at each mb dev up: it is for this start alone.
- `--wait-timeout VALUE`: Seconds to wait with --wait; the run continues after timeout. Default: `3600`.

**Example**

```bash
mb dev up --json
```

**Refusal codes**

`dev.refused`, `project.unusable`, `build.core_version_mismatch`, `build.core_image_unavailable`, `warehouse_drops.invalid`, `dev.remote_target`, `dev.stack_stopped`, `dev.pipeline_unknown`, `dev.run_failed`, `dev.run_pending`, `dev.run_status_invalid`, `project.assignments_retired`, `accent_format`, `alert_editors.not_member`, `alert_editors.unknown_team`, `apps.contract_newer`, `apps.exists`, `apps.feed_type_changed`, `apps.feed_untagged_personal`, `apps.frame_ancestors`, `apps.guests_closed`, `apps.invalid`, `apps.live_no_metric`, `apps.live_not_served`, `apps.live_order`, `apps.live_repeated`, `apps.live_sort`, `apps.manifest_differs`, `apps.manifest_invalid`, `apps.masked_filter`, `apps.name_repeated`, `apps.name_taken`, `apps.not_answering`, `apps.not_found`, `apps.not_https`, `apps.open_conflict`, `apps.open_entity`, `apps.open_key`, `apps.open_not_entity_key`, `apps.origin_invalid`, `apps.origin_not_bare`, `apps.origin_not_https`, `apps.origin_shared`, `apps.owner_missing`, `apps.owner_unreviewed`, `apps.permission_unheld`, `apps.policies_outdated`, `apps.policy_invalid`, `apps.policy_untested`, `apps.preview_font_missing`, `apps.preview_no_address`, `apps.preview_no_frame`, `apps.preview_no_holder`, `apps.preview_not_installed`, `apps.preview_not_local`, `apps.provides_key`, `apps.redirect_invalid`, `apps.scope_not_allowed`, `apps.screen_unreachable`, `apps.secret_missing`, `apps.sensitive_for_everyone`, `apps.service_account_shared`, `apps.starter_folder`, `apps.token_accepted`, `apps.try_no_key`, `apps.try_not_local`, `apps.try_unexpected`, `apps.unknown_action`, `apps.unknown_app`, `apps.unknown_column`, `apps.unknown_dimension`, `apps.unknown_metric`, `apps.unknown_open`, `apps.unknown_page`, `apps.unknown_part`, `apps.unknown_permission`, `apps.unknown_policy`, `apps.unknown_policy_tag`, `apps.unknown_record_type`, `apps.unknown_role`, `apps.unknown_screen`, `apps.unknown_service_account`, `apps.unknown_view`, `apps.view_entity`, `apps.view_key`, `apps.view_limit`, `apps.view_takes`, `apps.wildcard`, `apps.write_without_mark`, `areas.metric_domain`, `areas.unknown_domain`, `areas.unknown_metric`, `asset_conflict`, `assistants.allow_without_effect`, `assistants.client_unproven`, `assistants.deny_by_role`, `assistants.hard_to_choose`, `assistants.level_not_fitting`, `assistants.metric_by_name`, `assistants.name_taken`, `assistants.never_asked`, `assistants.policies_outdated`, `assistants.run_not_allowed`, `assistants.sends_out`, `assistants.tool_unknown`, `assistants.try_failed`, `bad_document`, `benchmark_warehouse_bills`, `brand.component`, `brand.contrast`, `brand.default_mode`, `brand.default_mode_one_mode`, `brand.density`, `brand.font_block_faces`, `brand.font_family`, `brand.font_files`, `brand.font_name`, `brand.font_no_regular`, `brand.font_not_font`, `brand.font_too_large`, `brand.font_too_many`, `brand.font_twice`, `brand.icon_wide_logo`, `brand.labels`, `brand.logo.text`, `brand.look_key`, `brand.material`, `brand.material.opaque`, `brand.media_metadata`, `brand.modes`, `brand.outside_project`, `brand.radius`, `brand.rail.logo`, `brand.rail.palette`, `brand.reset_part`, `brand.shadow`, `brand.sign_in_image_missing`, `brand.sign_in_image_too_large`, `brand.sign_in_image_too_small`, `brand.sign_in_image_type`, `brand.sign_in_video_audio`, `brand.sign_in_video_missing`, `brand.sign_in_video_too_large`, `brand.sign_in_video_too_long`, `brand.sign_in_video_type`, `brand.sign_in_video_without_image`, `brand.source_not_regular`, `brand.source_unreadable`, `brand.svg.not_clean`, `brand.svg.processing_instruction`, `brand.symlink`, `brand.tracking`, `budgets.metric_unlisted`, `budgets.no_owner_tag`, `budgets.no_plan_metric`, `budgets.not_additive`, `budgets.owner_cannot_run`, `budgets.owner_tag_invalid`, `budgets.owner_tag_unlisted`, `budgets.policies_outdated`, `budgets.several_owner_tags`, `budgets.split_binding_conflict`, `budgets.split_not_a_dimension`, `budgets.split_not_in_plan`, `budgets.split_unlisted`, `chain_argument_unknown`, `chain_load_incomplete`, `chain_skip_load_invalid`, `currency_unknown`, `data_source_environment_reference`, `domains.changed`, `domains.compiled_outdated`, `domains.dataset_missing`, `domains.groups_stale`, `domains.invalid`, `domains.literal_restricted_read`, `domains.manifest_unavailable`, `domains.metric_mismatch`, `domains.misplaced`, `domains.policies_outdated`, `domains.restricted_exposed`, `domains.undeclared`, `domains.unknown`, `domains.unresolved_model`, `domains.unresolved_relation`, `entity_keys.unknown_field`, `entity_keys.unknown_page`, `entity_keys.untested`, `entity_keys.worked_out`, `font_unknown`, `image_format`, `image_missing`, `kit.block.duplicate`, `kit.block.foreign`, `kit.block.missing`, `kit.block.stale`, `kit.chart.stretched`, `kit.compose.glow`, `kit.compose.kpi_row`, `kit.compose.primary`, `kit.file.encoding`, `kit.literal.focus`, `kit.literal.font`, `kit.literal.motion`, `kit.literal.radius`, `kit.literal.shadow`, `kit.literal.size`, `kit.literal.space`, `kit.literal.weight`, `kit.look.duplicate`, `kit.look.foreign`, `kit.look.missing`, `kit.look.stale`, `kit.preview.failed`, `kit.preview.no_stack`, `kit.preview.pending`, `kit.preview.symlink`, `kit.preview.target`, `kit.render.chart_label`, `kit.render.clipped`, `kit.render.contrast`, `kit.render.error`, `kit.render.min_size`, `kit.render.overflow`, `kit.render.series`, `kit.render.tap`, `kit.render.zoom`, `kit.role.property`, `kit.variant.stale`, `labels.edit_unsafe`, `labels.invalid`, `labels.misplaced`, `labels.undeclared`, `labels.unknown`, `labels.unknown_resource`, `lake.catalog_missing`, `lake.location_refused`, `lake.option_refused`, `lake.setting_out_of_range`, `lane.arguments_invalid`, `load.scratch_ceiling`, `load_sources_invalid`, `local_uri_invalid`, `locale_invalid`, `map_tiles.archive_invalid`, `map_tiles.fetch_refused`, `map_tiles.places_invalid`, `map_tiles.setting_invalid`, `map_tiles.too_large`, `mark_not_square`, `marts.build_failed`, `marts.date_unordered`, `marts.differ`, `marts.extension_unpinned`, `marts.not_found`, `marts.out_not_empty`, `marts.path_glob`, `marts.unknown_column`, `marts.unreadable`, `metric_values.rows_no_key`, `metric_values.rows_repeat`, `metric_values.rows_two_way`, `metric_values.rows_unknown_model`, `metric_values.rows_unreachable`, `metric_values.rows_unused`, `model_description.only_grain`, `model_folder.no_readme`, `model_folder.readme_unusable`, `name_control_character`, `name_length`, `notifications.secret_missing`, `page.many_queries`, `page.too_many_queries`, `palette.categorical.chroma`, `palette.categorical.lightness`, `palette.categorical.separation.deutan`, `palette.categorical.separation.normal`, `palette.categorical.separation.protan`, `palette.contrast.change`, `palette.contrast.ink`, `palette.contrast.input`, `palette.contrast.mark`, `palette.contrast.text`, `palette.cycle`, `palette.grounds.order`, `palette.invalid`, `palette.report.colour`, `palette.report.duplicate`, `palette.report.missing`, `palette.report.stale`, `palette.role.missing`, `palette.sequential.order`, `palette.sidebar.rail`, `palette.unknown`, `partial_build_mart_unserved`, `partial_build_synced_mart_skipped`, `partial_build_unsupported`, `partial_build_view_skipped`, `pipelines.catalog_invalid`, `pipelines.column_conflict`, `pipelines.pseudonymize_key`, `pipelines.pseudonymize_value`, `pipelines.reserved_name`, `pipelines.resource_unknown`, `pipelines.settings_invalid`, `pipelines.source_database`, `pipelines.store_moved`, `png_invalid`, `png_too_large`, `png_too_small`, `png_unsupported`, `publish.lake_refused`, `publish.served_tables`, `quality.documentation_missing`, `quality.freshness_missing`, `quality.manifest_unavailable`, `quality.ownership_missing`, `quality.questions_not_all_served`, `quality.questions_not_local`, `quality.response_invalid`, `quality.tests_missing`, `rollback_before_upgrade`, `run.failed`, `schedule_source_unknown`, `schedule_sources_job`, `semantic.ai_context_unread`, `semantic.average_of_averages`, `semantic.bracket_open`, `semantic.breakdown_metric`, `semantic.file_linked`, `semantic.format_invalid`, `semantic.formula_other_dataset`, `semantic.importance_required`, `semantic.left_out_form`, `semantic.metric_link_spelling`, `semantic.moves_with_form`, `semantic.moves_with_repeated`, `semantic.moves_with_twice`, `semantic.name_shared`, `semantic.raw_sql_reads_beyond_arguments`, `semantic.read_it_by_unknown`, `semantic.section_aliases`, `semantic.section_comparison`, `semantic.section_form`, `semantic.section_generated`, `semantic.section_link_unknown`, `semantic.section_missing`, `semantic.section_short_name`, `semantic.section_wording`, `semantic.sql_not_kept`, `semantic.tag_count`, `semantic.tag_value`, `semantic.unique_source_other_fact`, `serving_directory_unsafe`, `serving_limits_invalid`, `serving_manifest_unsupported`, `serving_retirement_unreadable`, `sign_in_line_control_character`, `sign_in_line_length`, `social_size`, `stack_invalid`, `state_baseline_missing`, `state_baseline_project_changed`, `state_baseline_unreadable`, `statement_footer_control_character`, `statement_footer_length`, `step.host_out_of_memory`, `step.out_of_memory`, `support_invalid`, `svg_attribute`, `svg_doctype`, `svg_element`, `svg_event_handler`, `svg_external_reference`, `svg_not_utf8`, `svg_not_xml`, `svg_reference_cycle`, `svg_root`, `svg_size_unknown`, `svg_style_url`, `svg_too_large`, `svg_use_limit`, `svg_value`, `time_zone_unknown`, `transform_full_refresh_invalid`, `transform_selector_invalid`, `unknown_field`, `value_descriptions.hidden`, `value_descriptions.key_collision`, `value_descriptions.link`, `value_descriptions.not_text`, `value_descriptions.shape`, `value_descriptions.text`, `value_descriptions.two_sources`, `value_descriptions.unknown_field`, `value_descriptions.unquoted_key`, `week_starts_unknown`, `styles.class_unknown`, `styles.contrast`, `styles.file`, `styles.hides`, `styles.import`, `styles.important`, `styles.math`, `styles.media`, `styles.property`, `styles.selector`, `styles.syntax`, `styles.too_large`, `styles.value`, `layouts.column_unknown`, `layouts.extends`, `layouts.group_conflict`, `layouts.limit`, `layouts.name`, `layouts.option`, `layouts.part_missing`, `layouts.part_twice`, `layouts.part_unknown`, `layouts.span`, `layouts.sticky_twice`, `layouts.top_bar`, `layouts.unknown`, `secrets.check`, `secrets.refused`, `codeowners.encoding`, `codeowners.syntax`, `codeowners.owner`, `codeowners.pattern`, `codeowners.size`, `sync.adapter_unregistered`, `warehouse.build_not_ready`, `usage`.

## domains

### `mb domains show`

List what is in a domain, what it restricts downstream and who opens it.

**Usage**

```text
mb domains show [OPTIONS] NAME
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb domains show people --json
```

**Refusal codes**

`domains.unknown`, `domains.invalid`, `repository.not_found`, `project.unusable`, `brand.symlink`, `brand.outside_project`, `usage`.

### `mb domains sync`

Write the dbt groups that access/domains.yml declares.

**Usage**

```text
mb domains sync [OPTIONS]
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb domains sync --dry-run --json
```

**Refusal codes**

`domains.unknown`, `domains.invalid`, `repository.not_found`, `project.unusable`, `brand.symlink`, `brand.outside_project`, `usage`.

## `mb fmt`

Format Python with ruff, dbt SQL with sqlfmt, shell with shfmt, and the rest with prettier. Move metric aliases from Definition into Also called.

**Usage**

```text
mb fmt [OPTIONS] [PATHS...]
```

**Options**

- `--check`: Write nothing; fail if any file needs formatting. Default: `false`.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb fmt --dry-run --json
```

**Refusal codes**

`fmt.run`, `fmt.path_outside`, `template.refused`, `usage.conflict`, `repository.not_found`, `usage`.

## `mb follow`

Follow a visible metric with your own sign-in.

**Usage**

```text
mb follow [OPTIONS] METRIC
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb follow ecommerce_sales.total_net_sales_excl_vat --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

## `mb follows`

List the metrics you follow that you may still query.

**Usage**

```text
mb follows [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb follows --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

## goals

### `mb goals show`

Read goals through the same governed queries as the Goals page.

**Usage**

```text
mb goals show [OPTIONS]
```

**Options**

- `--year VALUE`: Plan year; default period year or current UTC year.
- `--plan VALUE`: company or a team; default your team's plan.
- `--period VALUE`: YYYY, YYYY-Qn or YYYY-MM; default current quarter.
- `--split VALUE`: Open metric=dimension; repeat for several splits.
- `--gap VALUE`: How the text shows the gap to target: absolute or percent; default the plan file's target_gap. --json always holds both. Sent to the API only with --sort, where progress reads it.
- `--sort VALUE`: Order each level's rows by so_far, target, progress, landing or name, as the Goals page's headers do; default the plan's order, or its split_sort for a split. progress reads --gap.
- `--desc`: With --sort: the largest first. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb goals show --period 2026-Q4 --split revenue=country --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`, `usage`.

## `mb help`

Print a help topic, or list the topics.

**Usage**

```text
mb help [OPTIONS] [TOPIC] [PART]
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb help parts nav
```

**Refusal codes**

`usage.unknown_help_topic`, `usage`.

## host-metrics

### `mb host-metrics install`

Install wheel code and hardened systemd units on a Linux host.

**Usage**

```text
mb host-metrics install [OPTIONS]
```

**Options**

- `--project-name VALUE`: Compose project name. Required.
- `--textfiles VALUE`: Must be /var/lib/metrics-book/textfiles/<project-name>. Required.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb host-metrics install --project-name acme
```

**Refusal codes**

`host_metrics.project_invalid`, `host_metrics.path_invalid`, `host_metrics.not_linux`, `host_metrics.not_root`, `host_metrics.systemd_failed`, `usage`.

### `mb host-metrics remove`

Disable the timer and remove this project's systemd units as root.

**Usage**

```text
mb host-metrics remove [OPTIONS]
```

**Options**

- `--project-name VALUE`: Compose project name. Required.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb host-metrics remove --project-name acme --dry-run --json
```

**Refusal codes**

`host_metrics.project_invalid`, `host_metrics.path_invalid`, `host_metrics.not_linux`, `host_metrics.not_root`, `host_metrics.systemd_failed`, `usage`.

## inbox

### `mb inbox read`

Mark one of your notifications read with your own sign-in.

**Usage**

```text
mb inbox read [OPTIONS] ID
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb inbox read 00000000-0000-4000-8000-000000000001 --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

### `mb inbox read-all`

Mark all your unread notifications read in one audited request.

**Usage**

```text
mb inbox read-all [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb inbox read-all --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

## `mb init`

Make a new project: its folders, stack.yml, compose.yml and AGENTS.md.

**Usage**

```text
mb init [OPTIONS] PATH
```

**Options**

- `--name VALUE`: The project's name, which names its images and its secrets keys: snake_case, up to 40 characters. Defaults to the folder's name in snake_case.
- `--code-owner VALUE`: The GitHub @handle or @org/team for CODEOWNERS. Default: `"@your-github-handle"`.
- `--admin-email VALUE`: First admin address; saved only in ignored local state.
- `--admin-provider VALUE`: Sign-in provider for the first admin address.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb init acme_metrics --name acme --json
```

**Refusal codes**

`init.refused`, `init.name_invalid`, `init.code_owner_invalid`, `usage`.

## kit

### `mb kit check`

Run only the kit's file checks on every report and custom block.

**Usage**

```text
mb kit check [OPTIONS]
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb kit check --json
```

**Refusal codes**

`project.unusable`, `filesystem.error`, `kit.literal.size`, `kit.literal.space`, `kit.literal.radius`, `kit.literal.shadow`, `kit.literal.font`, `kit.literal.weight`, `kit.literal.focus`, `kit.literal.motion`, `kit.role.property`, `kit.chart.stretched`, `kit.compose.kpi_row`, `kit.compose.glow`, `kit.compose.primary`, `kit.file.encoding`, `usage`.

### `mb kit components`

Every kit component with its class, variants, the project's chosen variant and its markup: the machine form of `mb help components`. A variant the look sets by a data attribute has `chosen` as the value to write; one a token carries has `chosen` as the token's value in light mode.

**Usage**

```text
mb kit components [OPTIONS]
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb kit components --json
```

**Refusal codes**

`accent_format`, `alert_editors.not_member`, `alert_editors.unknown_team`, `apps.contract_newer`, `apps.exists`, `apps.feed_type_changed`, `apps.feed_untagged_personal`, `apps.frame_ancestors`, `apps.guests_closed`, `apps.invalid`, `apps.live_no_metric`, `apps.live_not_served`, `apps.live_order`, `apps.live_repeated`, `apps.live_sort`, `apps.manifest_differs`, `apps.manifest_invalid`, `apps.masked_filter`, `apps.name_repeated`, `apps.name_taken`, `apps.not_answering`, `apps.not_found`, `apps.not_https`, `apps.open_conflict`, `apps.open_entity`, `apps.open_key`, `apps.open_not_entity_key`, `apps.origin_invalid`, `apps.origin_not_bare`, `apps.origin_not_https`, `apps.origin_shared`, `apps.owner_missing`, `apps.owner_unreviewed`, `apps.permission_unheld`, `apps.policies_outdated`, `apps.policy_invalid`, `apps.policy_untested`, `apps.preview_font_missing`, `apps.preview_no_address`, `apps.preview_no_frame`, `apps.preview_no_holder`, `apps.preview_not_installed`, `apps.preview_not_local`, `apps.provides_key`, `apps.redirect_invalid`, `apps.scope_not_allowed`, `apps.screen_unreachable`, `apps.secret_missing`, `apps.sensitive_for_everyone`, `apps.service_account_shared`, `apps.starter_folder`, `apps.token_accepted`, `apps.try_no_key`, `apps.try_not_local`, `apps.try_unexpected`, `apps.unknown_action`, `apps.unknown_app`, `apps.unknown_column`, `apps.unknown_dimension`, `apps.unknown_metric`, `apps.unknown_open`, `apps.unknown_page`, `apps.unknown_part`, `apps.unknown_permission`, `apps.unknown_policy`, `apps.unknown_policy_tag`, `apps.unknown_record_type`, `apps.unknown_role`, `apps.unknown_screen`, `apps.unknown_service_account`, `apps.unknown_view`, `apps.view_entity`, `apps.view_key`, `apps.view_limit`, `apps.view_takes`, `apps.wildcard`, `apps.write_without_mark`, `areas.metric_domain`, `areas.unknown_domain`, `areas.unknown_metric`, `asset_conflict`, `assistants.allow_without_effect`, `assistants.client_unproven`, `assistants.deny_by_role`, `assistants.hard_to_choose`, `assistants.level_not_fitting`, `assistants.metric_by_name`, `assistants.name_taken`, `assistants.never_asked`, `assistants.policies_outdated`, `assistants.run_not_allowed`, `assistants.sends_out`, `assistants.tool_unknown`, `assistants.try_failed`, `bad_document`, `benchmark_warehouse_bills`, `brand.component`, `brand.contrast`, `brand.default_mode`, `brand.default_mode_one_mode`, `brand.density`, `brand.font_block_faces`, `brand.font_family`, `brand.font_files`, `brand.font_name`, `brand.font_no_regular`, `brand.font_not_font`, `brand.font_too_large`, `brand.font_too_many`, `brand.font_twice`, `brand.icon_wide_logo`, `brand.labels`, `brand.logo.text`, `brand.look_key`, `brand.material`, `brand.material.opaque`, `brand.media_metadata`, `brand.modes`, `brand.outside_project`, `brand.radius`, `brand.rail.logo`, `brand.rail.palette`, `brand.reset_part`, `brand.shadow`, `brand.sign_in_image_missing`, `brand.sign_in_image_too_large`, `brand.sign_in_image_too_small`, `brand.sign_in_image_type`, `brand.sign_in_video_audio`, `brand.sign_in_video_missing`, `brand.sign_in_video_too_large`, `brand.sign_in_video_too_long`, `brand.sign_in_video_type`, `brand.sign_in_video_without_image`, `brand.source_not_regular`, `brand.source_unreadable`, `brand.svg.not_clean`, `brand.svg.processing_instruction`, `brand.symlink`, `brand.tracking`, `budgets.metric_unlisted`, `budgets.no_owner_tag`, `budgets.no_plan_metric`, `budgets.not_additive`, `budgets.owner_cannot_run`, `budgets.owner_tag_invalid`, `budgets.owner_tag_unlisted`, `budgets.policies_outdated`, `budgets.several_owner_tags`, `budgets.split_binding_conflict`, `budgets.split_not_a_dimension`, `budgets.split_not_in_plan`, `budgets.split_unlisted`, `chain_argument_unknown`, `chain_load_incomplete`, `chain_skip_load_invalid`, `currency_unknown`, `data_source_environment_reference`, `domains.changed`, `domains.compiled_outdated`, `domains.dataset_missing`, `domains.groups_stale`, `domains.invalid`, `domains.literal_restricted_read`, `domains.manifest_unavailable`, `domains.metric_mismatch`, `domains.misplaced`, `domains.policies_outdated`, `domains.restricted_exposed`, `domains.undeclared`, `domains.unknown`, `domains.unresolved_model`, `domains.unresolved_relation`, `entity_keys.unknown_field`, `entity_keys.unknown_page`, `entity_keys.untested`, `entity_keys.worked_out`, `font_unknown`, `image_format`, `image_missing`, `kit.block.duplicate`, `kit.block.foreign`, `kit.block.missing`, `kit.block.stale`, `kit.chart.stretched`, `kit.compose.glow`, `kit.compose.kpi_row`, `kit.compose.primary`, `kit.file.encoding`, `kit.literal.focus`, `kit.literal.font`, `kit.literal.motion`, `kit.literal.radius`, `kit.literal.shadow`, `kit.literal.size`, `kit.literal.space`, `kit.literal.weight`, `kit.look.duplicate`, `kit.look.foreign`, `kit.look.missing`, `kit.look.stale`, `kit.preview.failed`, `kit.preview.no_stack`, `kit.preview.pending`, `kit.preview.symlink`, `kit.preview.target`, `kit.render.chart_label`, `kit.render.clipped`, `kit.render.contrast`, `kit.render.error`, `kit.render.min_size`, `kit.render.overflow`, `kit.render.series`, `kit.render.tap`, `kit.render.zoom`, `kit.role.property`, `kit.variant.stale`, `labels.edit_unsafe`, `labels.invalid`, `labels.misplaced`, `labels.undeclared`, `labels.unknown`, `labels.unknown_resource`, `lake.catalog_missing`, `lake.location_refused`, `lake.option_refused`, `lake.setting_out_of_range`, `lane.arguments_invalid`, `load.scratch_ceiling`, `load_sources_invalid`, `local_uri_invalid`, `locale_invalid`, `map_tiles.archive_invalid`, `map_tiles.fetch_refused`, `map_tiles.places_invalid`, `map_tiles.setting_invalid`, `map_tiles.too_large`, `mark_not_square`, `marts.build_failed`, `marts.date_unordered`, `marts.differ`, `marts.extension_unpinned`, `marts.not_found`, `marts.out_not_empty`, `marts.path_glob`, `marts.unknown_column`, `marts.unreadable`, `metric_values.rows_no_key`, `metric_values.rows_repeat`, `metric_values.rows_two_way`, `metric_values.rows_unknown_model`, `metric_values.rows_unreachable`, `metric_values.rows_unused`, `model_description.only_grain`, `model_folder.no_readme`, `model_folder.readme_unusable`, `name_control_character`, `name_length`, `notifications.secret_missing`, `page.many_queries`, `page.too_many_queries`, `palette.categorical.chroma`, `palette.categorical.lightness`, `palette.categorical.separation.deutan`, `palette.categorical.separation.normal`, `palette.categorical.separation.protan`, `palette.contrast.change`, `palette.contrast.ink`, `palette.contrast.input`, `palette.contrast.mark`, `palette.contrast.text`, `palette.cycle`, `palette.grounds.order`, `palette.invalid`, `palette.report.colour`, `palette.report.duplicate`, `palette.report.missing`, `palette.report.stale`, `palette.role.missing`, `palette.sequential.order`, `palette.sidebar.rail`, `palette.unknown`, `partial_build_mart_unserved`, `partial_build_synced_mart_skipped`, `partial_build_unsupported`, `partial_build_view_skipped`, `pipelines.catalog_invalid`, `pipelines.column_conflict`, `pipelines.pseudonymize_key`, `pipelines.pseudonymize_value`, `pipelines.reserved_name`, `pipelines.resource_unknown`, `pipelines.settings_invalid`, `pipelines.source_database`, `pipelines.store_moved`, `png_invalid`, `png_too_large`, `png_too_small`, `png_unsupported`, `publish.lake_refused`, `publish.served_tables`, `quality.documentation_missing`, `quality.freshness_missing`, `quality.manifest_unavailable`, `quality.ownership_missing`, `quality.questions_not_all_served`, `quality.questions_not_local`, `quality.response_invalid`, `quality.tests_missing`, `rollback_before_upgrade`, `run.failed`, `schedule_source_unknown`, `schedule_sources_job`, `semantic.ai_context_unread`, `semantic.average_of_averages`, `semantic.bracket_open`, `semantic.breakdown_metric`, `semantic.file_linked`, `semantic.format_invalid`, `semantic.formula_other_dataset`, `semantic.importance_required`, `semantic.left_out_form`, `semantic.metric_link_spelling`, `semantic.moves_with_form`, `semantic.moves_with_repeated`, `semantic.moves_with_twice`, `semantic.name_shared`, `semantic.raw_sql_reads_beyond_arguments`, `semantic.read_it_by_unknown`, `semantic.section_aliases`, `semantic.section_comparison`, `semantic.section_form`, `semantic.section_generated`, `semantic.section_link_unknown`, `semantic.section_missing`, `semantic.section_short_name`, `semantic.section_wording`, `semantic.sql_not_kept`, `semantic.tag_count`, `semantic.tag_value`, `semantic.unique_source_other_fact`, `serving_directory_unsafe`, `serving_limits_invalid`, `serving_manifest_unsupported`, `serving_retirement_unreadable`, `sign_in_line_control_character`, `sign_in_line_length`, `social_size`, `stack_invalid`, `state_baseline_missing`, `state_baseline_project_changed`, `state_baseline_unreadable`, `statement_footer_control_character`, `statement_footer_length`, `step.host_out_of_memory`, `step.out_of_memory`, `support_invalid`, `svg_attribute`, `svg_doctype`, `svg_element`, `svg_event_handler`, `svg_external_reference`, `svg_not_utf8`, `svg_not_xml`, `svg_reference_cycle`, `svg_root`, `svg_size_unknown`, `svg_style_url`, `svg_too_large`, `svg_use_limit`, `svg_value`, `time_zone_unknown`, `transform_full_refresh_invalid`, `transform_selector_invalid`, `unknown_field`, `value_descriptions.hidden`, `value_descriptions.key_collision`, `value_descriptions.link`, `value_descriptions.not_text`, `value_descriptions.shape`, `value_descriptions.text`, `value_descriptions.two_sources`, `value_descriptions.unknown_field`, `value_descriptions.unquoted_key`, `week_starts_unknown`, `project.unusable`, `usage`.

### `mb kit preview`

Shoot a page or report on the local dev stack and measure it (K6 layer 2).

**Usage**

```text
mb kit preview [OPTIONS] [TARGET]
```

**Options**

- `--specimen`: Shoot the kit's specimen instead: every component in the project's look (/kit-preview) and the sign-in page. Default: `false`.
- `--size VALUE`: One of the four sizes; repeat for more. Every size by default.
- `--timeout VALUE`: Seconds to wait for the chain, then again for the shots. By default the job's own budget, its wait for the api and a minute. Default: `1020`.
- `--request VALUE`: Wait for an earlier run instead of asking again: the request id a kit.preview.pending refusal names.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb kit preview management/overview --json
```

**Refusal codes**

`kit.render.contrast`, `kit.render.min_size`, `kit.render.zoom`, `kit.render.chart_label`, `kit.render.overflow`, `kit.render.clipped`, `kit.render.tap`, `kit.render.series`, `kit.render.error`, `pages.top_band_over`, `kit.preview.target`, `usage.conflict`, `kit.preview.no_stack`, `kit.preview.failed`, `kit.preview.pending`, `kit.preview.symlink`, `project.unusable`, `usage`, `dev.refused`, `dev.chain_running`, `dev.remote_target`, `dev.request_id_invalid`, `dev.run_failed`, `dev.run_pending`, `dev.run_status_invalid`, `filesystem.error`, `usage`.

## labels

### `mb labels apply`

Put a declared label on resources, editing each resource's own file.

**Usage**

```text
mb labels apply [OPTIONS] LABEL RESOURCES...
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb labels apply shopify dbt_model:orders metric:sales.gross_sales --dry-run
```

**Refusal codes**

`labels.unknown`, `labels.unknown_resource`, `labels.edit_unsafe`, `labels.invalid`, `repository.not_found`, `project.unusable`, `brand.symlink`, `brand.outside_project`, `transaction.busy`, `transaction.rollback_failed`, `filesystem.error`, `usage`.

### `mb labels remove`

Take a label off resources, editing each resource's own file.

**Usage**

```text
mb labels remove [OPTIONS] LABEL RESOURCES...
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb labels remove shopify dbt_model:orders --dry-run
```

**Refusal codes**

`labels.unknown`, `labels.unknown_resource`, `labels.edit_unsafe`, `labels.invalid`, `repository.not_found`, `project.unusable`, `brand.symlink`, `brand.outside_project`, `transaction.busy`, `transaction.rollback_failed`, `filesystem.error`, `usage`.

### `mb labels show`

List the resources that carry a label, with the file of each.

**Usage**

```text
mb labels show [OPTIONS] LABEL
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb labels show shopify --json
```

**Refusal codes**

`labels.unknown`, `labels.unknown_resource`, `labels.edit_unsafe`, `labels.invalid`, `repository.not_found`, `project.unusable`, `brand.symlink`, `brand.outside_project`, `transaction.busy`, `transaction.rollback_failed`, `filesystem.error`, `usage`.

## `mb layouts`

List each page layout, the core's and the project's, and its pages.

**Usage**

```text
mb layouts [OPTIONS]
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.
- `--install-completion`: Install completion for the current shell.
- `--show-completion`: Show completion for the current shell, to copy it or customize the installation.

**Example**

```bash
mb layouts --json
```

**Refusal codes**

`repository.not_found`, `project.unusable`, `brand.symlink`, `brand.outside_project`, `usage`.

## layouts

### `mb layouts new`

Write layouts/<name>.yml that extends a core layout and says nothing else.

**Usage**

```text
mb layouts new [OPTIONS] NAME
```

**Options**

- `--extends VALUE`: The core layout to start from: standard, fill. Required.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb layouts new compact --extends standard --dry-run --json
```

**Refusal codes**

`repository.not_found`, `project.unusable`, `brand.symlink`, `brand.outside_project`, `layouts.name`, `layouts.extends`, `layouts.exists`, `usage`.

### `mb layouts show`

Print one layout resolved: the desktop, tablet and phone widths, each written out, and each part's options with the default marked.

**Usage**

```text
mb layouts show [OPTIONS] NAME
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb layouts show fill --json
```

**Refusal codes**

`repository.not_found`, `project.unusable`, `brand.symlink`, `brand.outside_project`, `layouts.unknown`, `layouts.name`, `layouts.part_unknown`, `layouts.part_missing`, `layouts.part_twice`, `layouts.option`, `layouts.sticky_twice`, `layouts.extends`, `layouts.column_unknown`, `layouts.span`, `layouts.group_conflict`, `layouts.top_bar`, `layouts.limit`, `conventions.invalid`, `conventions.unknown`, `conventions.fixed`, `conventions.conflict`, `conventions.exception_invalid`, `usage`.

## `mb lineage`

Trace the authorized graph, with grouped paths and typed edges.

**Usage**

```text
mb lineage [OPTIONS] NODE
```

**Options**

- `--direction VALUE`: Follow dependencies, dependants, or both. Default: `"up"`.
- `--level VALUE`: Trace tables or individual columns. Default: `"column"`.
- `--depth VALUE`: Hops to trace, from 1 to 10. Default: `3`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb lineage metric:sales.net --direction up --level column --depth 3 --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

## `mb login`

Sign in with a device code, without a prompt.

**Usage**

```text
mb login [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--web`: Open the verified approval page in the system browser. Default: `false`.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.
- `--scopes VALUE`, `--scope VALUE`: Request ops:write, access:write, secrets:read or limits:write separately, with fresh device approval. Each lasts at most one hour.

**Example**

```bash
mb login --url https://metrics.example.com --web --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `auth.interrupted`, `usage`.

## `mb logout`

Remove this origin's read login and separate ops write grant.

**Usage**

```text
mb logout [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb logout --url https://metrics.example.com --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

## marts

### `mb marts build`

Build every model on a throwaway DuckDB with the sample data, as mb check --all does, and keep the marts the build wrote in --out.

**Usage**

```text
mb marts build [OPTIONS]
```

**Options**

- `--out VALUE`: An empty or new folder for the marts and the build's manifest. Required.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb marts build --out /tmp/marts-before --json
```

**Refusal codes**

`marts.out_not_empty`, `marts.build_failed`, `marts.path_glob`, `marts.unreadable`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

### `mb marts compare`

Compare two builds' marts as sets of rows, whatever their order, and name each mart and column that differs, with counts and never a value.

**Usage**

```text
mb marts compare [OPTIONS] A B
```

**Options**

- `--regenerated VALUE`: A column made at load, new in every build, such as dlt's _dlt_id; repeat it for several.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb marts compare /tmp/before /tmp/after --regenerated row_key
```

**Refusal codes**

`marts.not_found`, `marts.differ`, `marts.unreadable`, `marts.path_glob`, `marts.unknown_column`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

### `mb marts layout`

Read each built mart's rows, row groups, bytes, files, median file size and which date column its row groups are in order of, and refuse a fact mart over one row group with none.

**Usage**

```text
mb marts layout [OPTIONS] FOLDER
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb marts layout /tmp/marts-after --json
```

**Refusal codes**

`marts.not_found`, `marts.date_unordered`, `marts.unreadable`, `marts.path_glob`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

## `mb metric`

Read one authorized metric from the deployment.

**Usage**

```text
mb metric [OPTIONS] NAME
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.
- `--install-completion`: Install completion for the current shell.
- `--show-completion`: Show completion for the current shell, to copy it or customize the installation.

**Example**

```bash
mb metric sales.revenue --url https://metrics.example.com --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

## metric

### `mb metric columns`

Show which columns a list of rows can take, from the project's files.

**Usage**

```text
mb metric columns [OPTIONS] [MODEL]
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb metric columns fct_orders_base__order_lines --json
```

**Refusal codes**

`project.unusable`, `metric_values.rows_unknown_model`, `metric_values.rows_no_key`, `usage`.

### `mb metric list`

List authorized metrics from the deployment's catalog tree.

**Usage**

```text
mb metric list [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb metric list --url https://demo.metricsbook.io --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

### `mb metric mine`

Read the metrics you own or follow, with alerts and recent notes.

**Usage**

```text
mb metric mine [OPTIONS]
```

**Options**

- `--limit VALUE`: Metrics per page, from 1 to 25.
- `--cursor VALUE`: The previous answer's next_cursor.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb metric mine --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

### `mb metric rows`

List the rows behind one number of a metric.

**Usage**

```text
mb metric rows [OPTIONS] NAME
```

**Options**

- `--from VALUE`: First day of the period, YYYY-MM-DD.
- `--to VALUE`: Last day of the period, YYYY-MM-DD.
- `--filter VALUE`: Apply model.field=value; repeat for several values. Use != to leave a value out. A bare model.field= finds empty values.
- `--part VALUE`: Which part of a ratio to list; the answer names them.
- `--page-size VALUE`: Rows per page: 1..1,000.
- `--csv VALUE`: Download all the rows to a new CSV file.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb metric rows sales.revenue --from 2026-08-01 --to 2026-08-31 --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

### `mb metric values`

Read a metric's headline, series and breakdown through governed queries.

**Usage**

```text
mb metric values [OPTIONS] NAME
```

**Options**

- `--period VALUE`: A period the metric offers, e.g. 28d or 12m.
- `--grain VALUE`: auto, day, week or month.
- `--breakdown VALUE`: A breakdown the metric offers, or none.
- `--member VALUE`: One member of the breakdown for the headline and series.
- `--compare VALUE`: last_year, previous_period or none.
- `--png VALUE`: Write the chart here as a PNG, replacing any file there.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb metric values sales.revenue --period 28d --breakdown channel --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

## model

### `mb model preview`

Read a cached sample of up to 50 rows and its capture time.

**Usage**

```text
mb model preview [OPTIONS] NAME
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb model preview stg_customers_base__customers --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

### `mb model profile`

Read the most recent successful column measurements, or request another run.

**Usage**

```text
mb model profile [OPTIONS] NAME
```

**Options**

- `--request`: Queue a fresh profile run. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb model profile stg_customers_base__customers --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

### `mb model sql`

Read the published dbt source or compiled SQL for a model.

**Usage**

```text
mb model sql [OPTIONS] NAME
```

**Options**

- `--compiled`: Show the compiled SQL. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb model sql stg_customers_base__customers --compiled --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

### `mb model tests`

Read a model's dbt tests: what each checks, its results in the latest and the served build, and its SQL where the project publishes model SQL.

**Usage**

```text
mb model tests [OPTIONS] NAME
```

**Options**

- `--history VALUE`: Past results to list per test. Default: `10`.
- `--failing`: Keep tests that fail or error in the latest build. Default: `false`.
- `--sql`: Print each test's published dbt code and compiled SQL. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb model tests fct_orders --failing --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

## notifications

### `mb notifications set`

Change your own settings. Unspecified fields keep their current values.

**Usage**

```text
mb notifications set [OPTIONS]
```

**Options**

- `--channel VALUE`: Replace channels; repeat inbox, email or slack. Use none to clear.
- `--rule VALUE`: Repeat RULE=inbox,email, RULE=none or RULE=default. RULE is an alert name, question:asked, question:answered, question:verified, or work:APP/WORK for the work of an app.
- `--quiet VALUE`: Quiet hours as 22:00-07:00, or off.
- `--timezone VALUE`: IANA time zone, such as Europe/Copenhagen.
- `--digest VALUE`: off or daily.
- `--digest-hour VALUE`: Daily digest hour in your time zone, 0 to 23.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb notifications set --rule sales_drop=email,slack --quiet 22:00-07:00
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

### `mb notifications settings`

Read your alert rules, channel overrides and delivery schedule.

**Usage**

```text
mb notifications settings [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb notifications settings --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

## ops

### `mb ops audit`

Read one audit page as an admin person; service accounts are refused.

**Usage**

```text
mb ops audit [OPTIONS]
```

**Options**

- `--principal VALUE`: Exact principal id.
- `--decision VALUE`: Decision: allow or deny.
- `--dataset VALUE`: Exact dataset name.
- `--status VALUE`: Exact audit status.
- `--from VALUE`: Inclusive ISO time with timezone.
- `--to VALUE`: Exclusive ISO time with timezone.
- `--cursor VALUE`: Unchanged next_cursor from the previous page.
- `--limit VALUE`: Events per page, 1 to 200. Default: `50`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb ops audit --decision deny --limit 50 --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

### `mb ops bench`

Benchmark sample only, with paid embeddings disabled and a 900s wall cap.

**Usage**

```text
mb ops bench [OPTIONS]
```

**Options**

- `--scale VALUE`: Required finite scale >0 and <=10. Required.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--wait VALUE`: Seconds to wait, 0 to 300. An in-flight client timeout can extend this. Default: `60`.

**Example**

```bash
mb ops bench --scale 0.1 --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `export_unsealed_generation`, `rollback_before_upgrade`, `policy_tags.rollback_unrecorded`, `benchmark_warehouse_bills`, `ops.pending`, `ops.request_failed`, `ops.check_failed`, `ops.write_uncertain`, `ops.expected_run_required`, `access.person_required`, `usage`.

### `mb ops check`

Read budget observations; quiet query windows remain no_evidence.

**Usage**

```text
mb ops check [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb ops check --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `ops.check_failed`, `usage`.

### `mb ops diff`

Read changes from the previous successful deployment.

**Usage**

```text
mb ops diff [OPTIONS] SHA
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb ops diff aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

### `mb ops disk`

Measure disk and check the full report. Service accounts cannot queue jobs.

**Usage**

```text
mb ops disk [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--wait VALUE`: Seconds to wait, 0 to 300. An in-flight client timeout can extend this. Default: `60`.

**Example**

```bash
mb ops disk --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `export_unsealed_generation`, `rollback_before_upgrade`, `policy_tags.rollback_unrecorded`, `benchmark_warehouse_bills`, `ops.pending`, `ops.request_failed`, `ops.check_failed`, `ops.write_uncertain`, `ops.expected_run_required`, `access.person_required`, `usage`.

### `mb ops doctor`

Read health observations; a failed server check exits 1.

**Usage**

```text
mb ops doctor [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.
- `--strict`: Exit 1 when the status page is absent or the api lacks its row (monitoring.external_check_url in stack.yml). Default: `false`.

**Example**

```bash
mb ops doctor --strict --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `ops.check_failed`, `ops.external_check_missing`, `usage`.

### `mb ops explain`

Explain model:<unique_id> or query:<audit UUID>; never caller SQL or files.

**Usage**

```text
mb ops explain [OPTIONS] TARGET
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--wait VALUE`: Seconds to wait, 0 to 300. An in-flight client timeout can extend this. Default: `60`.

**Example**

```bash
mb ops explain model:model.project.orders --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `export_unsealed_generation`, `rollback_before_upgrade`, `policy_tags.rollback_unrecorded`, `benchmark_warehouse_bills`, `ops.pending`, `ops.request_failed`, `ops.check_failed`, `ops.write_uncertain`, `ops.expected_run_required`, `access.person_required`, `usage`.

### `mb ops queries`

Read query latency, sample counts and permission-filtered evidence.

**Usage**

```text
mb ops queries [OPTIONS]
```

**Options**

- `--since VALUE`: Window: 1h through 720h. Default: `"24h"`.
- `--slow`: Include authorized slow-query SQL evidence. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb ops queries --since 24h --slow --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

### `mb ops refresh`

Start a run of the whole chain now: load, transform and publish.

**Usage**

```text
mb ops refresh [OPTIONS]
```

**Options**

- `--confirm-replaces VALUE`: The planned run this one takes the place of.
- `--confirm-rollback VALUE`: The run a served rollback went back to, to publish over.
- `--wait VALUE`: Seconds to follow the run, 0 to 14400. Default: `0`.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.

**Example**

```bash
mb ops refresh --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `access.person_required`, `ops.chain_pending`, `ops.confirmation_required`, `ops.write_required`, `ops.write_uncertain`, `ops.pending`, `ops.request_failed`, `usage`.

### `mb ops refresh-status`

Read the newest run of the whole chain, and what a start would need now.

**Usage**

```text
mb ops refresh-status [OPTIONS]
```

**Options**

- `--id VALUE`: One request's id, to trace an uncertain start.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.

**Example**

```bash
mb ops refresh-status --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `access.person_required`, `ops.chain_pending`, `ops.confirmation_required`, `ops.write_required`, `ops.write_uncertain`, `ops.pending`, `ops.request_failed`, `usage`.

### `mb ops request`

Inspect one actual request outcome; defaults to one GET.

**Usage**

```text
mb ops request [OPTIONS] ID
```

**Options**

- `--watch`: Poll until terminal or the wait deadline. Default: `false`.
- `--wait VALUE`: Seconds to wait, 0 to 300. An in-flight client timeout can extend this. Default: `60`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb ops request 12345678-1234-1234-1234-123456789abc --watch --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `export_unsealed_generation`, `rollback_before_upgrade`, `policy_tags.rollback_unrecorded`, `benchmark_warehouse_bills`, `ops.pending`, `ops.request_failed`, `ops.check_failed`, `ops.write_uncertain`, `ops.expected_run_required`, `access.person_required`, `usage`.

### `mb ops restore-test`

Test an isolated restore. Manual requests require a person with ops/rollback and ops:write; the runner's monthly schedule runs independently.

**Usage**

```text
mb ops restore-test [OPTIONS] [BACKUP_ID]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--wait VALUE`: Seconds to wait, 0 to 300. An in-flight client timeout can extend this. Default: `60`.

**Example**

```bash
mb ops restore-test latest --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `export_unsealed_generation`, `rollback_before_upgrade`, `policy_tags.rollback_unrecorded`, `benchmark_warehouse_bills`, `ops.pending`, `ops.request_failed`, `ops.check_failed`, `ops.write_uncertain`, `ops.expected_run_required`, `access.person_required`, `usage`.

### `mb ops rollback`

Serve the previous run only for an explicit --expect <run_id> decision.

**Usage**

```text
mb ops rollback [OPTIONS]
```

**Options**

- `--expect VALUE`: The served run to undo. Required to queue; omit to read the confirmed stamp without spending approval.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--wait VALUE`: Seconds to wait, 0 to 300. An in-flight client timeout can extend this. Default: `60`.

**Example**

```bash
mb ops rollback --expect 12345678-1234-4234-8234-123456789abc --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `export_unsealed_generation`, `rollback_before_upgrade`, `policy_tags.rollback_unrecorded`, `benchmark_warehouse_bills`, `ops.pending`, `ops.request_failed`, `ops.check_failed`, `ops.write_uncertain`, `ops.expected_run_required`, `access.person_required`, `usage`.

### `mb ops run`

Read resources and models with their baselines and repository paths.

**Usage**

```text
mb ops run [OPTIONS] ID
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb ops run 12345678-1234-1234-1234-123456789abc --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

### `mb ops top`

Read work measurements in the server's selected ranking.

**Usage**

```text
mb ops top [OPTIONS]
```

**Options**

- `--since VALUE`: Window: 1h through 720h. Default: `"24h"`.
- `--sort VALUE`: Rank by wall time, CPU or memory. Default: `"wall"`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb ops top --since 24h --sort wall --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

### `mb ops usage`

Read CPU, memory, disk projections and query usage series.

**Usage**

```text
mb ops usage [OPTIONS]
```

**Options**

- `--since VALUE`: Usage window: 24h, 7d or 31d. Default: `"24h"`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb ops usage --since 7d --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

## owners

### `mb owners list`

List visible metric owners, or inspect one metric.

**Usage**

```text
mb owners list [OPTIONS] [METRIC]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--limit VALUE`: Maximum metrics per page, from 1 to 200. Default: `50`.
- `--cursor VALUE`: The previous next_cursor.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb owners list --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

### `mb owners set`

Assign an owner with access:write.

**Usage**

```text
mb owners set [OPTIONS] METRIC EMAIL
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb owners set ecommerce_sales.net_sales person@example.com --dry-run --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

### `mb owners unset`

Remove an owner with access:write.

**Usage**

```text
mb owners unset [OPTIONS] METRIC
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb owners unset ecommerce_sales.total_net_sales_excl_vat --dry-run --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

## packages

### `mb packages lock`

Write core Git pins for known packages and retain reviewed unknown pins.

**Usage**

```text
mb packages lock [OPTIONS]
```

**Options**

- `--project VALUE`: A folder in the project. Default: the working directory.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb packages lock --dry-run --json
```

**Refusal codes**

`sync.package_contents_unpinned`, `sync.package_lock_untracked`, `project.unusable`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

## page

### `mb page add`

Add a page with one empty section, or preview the change as a diff.

**Usage**

```text
mb page add [OPTIONS] PATH
```

**Options**

- `--title VALUE`: The page title. Required.
- `--question VALUE`: A question the report answers; repeat up to four times.
- `--decision VALUE`: The decision each question helps with, in order.
- `--action VALUE`: Who then does what, for each question.
- `--answer VALUE`: name=text for a section the project added to the page template, such as how_often=Weekly.
- `--kind VALUE`: dashboard is a data app; a guide needs no answers. Default: `"dashboard"`.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb page add partners/overview --title "Partners overview"
```

**Refusal codes**

`project.unusable`, `pages.about_missing`, `pages.about_repeated`, `pages.about_too_many`, `pages.about_unknown_section`, `pages.exists`, `pages.subpage_entity`, `pages.subpage_nested`, `pages.subpage_orphan`, `pages.subpage_unlisted`, `transaction.busy`, `transaction.rollback_failed`, `filesystem.error`, `brand.symlink`, `brand.outside_project`, `usage`.

### `mb page export`

Export a deployed page with the data this credential may read.

**Usage**

```text
mb page export [OPTIONS] PATH
```

**Options**

- `--markdown`: Export Markdown. Default: `false`.
- `--pdf`: Export PDF. Default: `false`.
- `--pptx`: Export PowerPoint. Default: `false`.
- `--filter VALUE`: Apply name=value; repeat for several values. A bare name= clears the default a dimension filter opens on.
- `--parameter VALUE`: Entity parameter value.
- `--theme VALUE`: Export theme. Default: `"light"`.
- `--out VALUE`: New output file path.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb page export sales/overview --markdown --filter country=DK --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `pages.export_not_yet`, `pages.export_off`, `pages.export_too_many`, `usage`.

### `mb page list`

List page paths, titles, kinds, entity parameters, layouts and export formats.

**Usage**

```text
mb page list [OPTIONS]
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb page list --json
```

**Refusal codes**

`project.unusable`, `filesystem.error`, `usage`.

### `mb page preview`

Draw a page at a width on the dev stack, or download its deployed PNG.

**Usage**

```text
mb page preview [OPTIONS] PATH
```

**Options**

- `--png`: Download the stored page PNG. Default: `false`.
- `--width VALUE`: Draw your edits on the local dev stack at this width: 375, 768, 1280, 1920.
- `--theme VALUE`: The stored preview's theme: light (default) or dark.
- `--out VALUE`: New PNG output path.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--timeout VALUE`: Seconds to wait for the chain, then again for the shots. By default the job's own budget, its wait for the api and a minute. Default: `1020`.
- `--request VALUE`: Wait for an earlier run instead of asking again: the request id a kit.preview.pending refusal names.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb page preview sales/overview --width 768 --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `kit.render.contrast`, `kit.render.min_size`, `kit.render.zoom`, `kit.render.chart_label`, `kit.render.overflow`, `kit.render.clipped`, `kit.render.tap`, `kit.render.series`, `kit.render.error`, `pages.top_band_over`, `kit.preview.target`, `usage.conflict`, `kit.preview.no_stack`, `kit.preview.failed`, `kit.preview.pending`, `kit.preview.symlink`, `project.unusable`, `usage`, `dev.refused`, `dev.chain_running`, `dev.remote_target`, `dev.request_id_invalid`, `dev.run_failed`, `dev.run_pending`, `dev.run_status_invalid`, `filesystem.error`, `usage`.

## pages

### `mb pages plan`

Show the queries the API runs to read a deployed page.

**Usage**

```text
mb pages plan [OPTIONS] PATH
```

**Options**

- `--filter VALUE`: Apply name=value; repeat for several values. A bare name= clears the default a dimension filter opens on.
- `--parameter VALUE`: The entity an entity page is for.
- `--measure`: Run the read too: each query's compile, run and warehouse time, and where the whole read's time went. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb pages plan management/overview --filter period=last_30_days --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`, `page.too_many_queries`, `usage`.

## `mb python-packages-lock`

Compile pipelines/requirements.in into a hash-locked requirements.lock.

**Usage**

```text
mb python-packages-lock [OPTIONS]
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb python-packages-lock --json
```

**Refusal codes**

`python_packages.input_missing`, `python_packages.uv_missing`, `python_packages.compile_failed`, `python_packages.architecture_differs`, `python_packages.invalid_requirement`, `python_packages.hash_required`, `python_packages.core_version`, `python_packages.unreadable`, `python_packages.local_version`, `usage`.

## `mb quality`

Show where the quality score is lost, ranked by what each fix adds.

**Usage**

```text
mb quality [OPTIONS]
```

**Options**

- `--local`: Score documentation and in-git checks from the working tree, with no sign-in. Default: `false`.
- `--fixable`: Keep only gaps fixed through a pull request. Default: `false`.
- `--type VALUE`: Only metric, model, dataset, source or page resources.
- `--area VALUE`: Only metrics in this area.
- `--manifest VALUE`: With --local, read this dbt manifest.json instead of running dbt parse.
- `--questions`: Ask each block's own questions of the search of mb dev on this machine, and say where each block came. No score is read. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb quality --fixable --type metric --json
```

**Refusal codes**

`project.unusable`, `repository.not_found`, `quality.manifest_unavailable`, `quality.response_invalid`, `usage`, `conventions.invalid`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

## `mb query`

Run one governed AQL query through the API, with authorization and audit.

**Usage**

```text
mb query [OPTIONS]
```

**Options**

- `--dataset VALUE`: Dataset to query. Required.
- `--aql VALUE`: Explicit inline AQL text.
- `--file VALUE`: UTF-8 regular AQL file; no stdin.
- `--limit VALUE`: Rows: 1..50,000; API default 1,000.
- `--page-size VALUE`: Rows per page: 1..1,000; default 100.
- `--sort VALUE`: Result columns, e.g. amount:desc,date:asc.
- `--csv VALUE`: Download the whole stored CSV to a new file.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb query --dataset ecommerce_sales --file sales.aql --limit 2 --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

## query-results

### `mb query-results csv`

Stream the entire stored CSV with this credential to a private local file.

**Usage**

```text
mb query-results csv [OPTIONS] ID
```

**Options**

- `--output VALUE`: New CSV file; existing paths are refused. Required.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb query-results csv <id> --output result.csv --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

### `mb query-results show`

Read one stored page, with a fresh authorization decision and audit.

**Usage**

```text
mb query-results show [OPTIONS] ID
```

**Options**

- `--cursor VALUE`: Opaque next cursor from a page.
- `--page-size VALUE`: Rows per page: 1..1,000; default 100.
- `--sort VALUE`: Result columns, e.g. amount:desc,date:asc; keep the cursor's sort.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb query-results show <id> --page-size 10 --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

## questions

### `mb questions answer`

Post an answer to a question you may see.

**Usage**

```text
mb questions answer [OPTIONS] ID
```

**Options**

- `--body VALUE`: The text, as one argument.
- `--body-file VALUE`: Read the text from a file; - is standard input.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb questions answer 6a1d3c52-0000-4000-8000-000000000001 --body Yes --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `question_not_found`, `questions.person_required`, `questions.forbidden`, `questions.rate_limited`, `questions.not_verified`, `questions.docs_state`, `questions.already_verified`, `questions.self_verify`, `access.impersonation_read_only`, `usage`.

### `mb questions answers`

Read the verified answers on a resource, before asking again.

**Usage**

```text
mb questions answers [OPTIONS] TARGET
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb questions answers metric:sales.net_sales --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `question_not_found`, `questions.person_required`, `questions.forbidden`, `questions.rate_limited`, `questions.not_verified`, `questions.docs_state`, `questions.already_verified`, `questions.self_verify`, `access.impersonation_read_only`, `usage`.

### `mb questions ask`

Ask the owner of a metric, dataset, page or report.

**Usage**

```text
mb questions ask [OPTIONS] TARGET
```

**Options**

- `--title VALUE`: The question, one line. Required.
- `--body VALUE`: The text, as one argument.
- `--body-file VALUE`: Read the text from a file; - is standard input.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb questions ask metric:sales.net_sales --title "Net of returns?" --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `question_not_found`, `questions.person_required`, `questions.forbidden`, `questions.rate_limited`, `questions.not_verified`, `questions.docs_state`, `questions.already_verified`, `questions.self_verify`, `access.impersonation_read_only`, `usage`.

### `mb questions docs`

Request, or close by hand, the docs gap of a verified answer.

**Usage**

```text
mb questions docs [OPTIONS] ID
```

**Options**

- `--request`: Say a verified answer belongs in the docs: adds a quality gap. Default: `false`.
- `--done`: Mark the docs gap done by hand. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb questions docs 6a1d3c52-0000-4000-8000-000000000001 --request --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `question_not_found`, `questions.person_required`, `questions.forbidden`, `questions.rate_limited`, `questions.not_verified`, `questions.docs_state`, `questions.already_verified`, `questions.self_verify`, `access.impersonation_read_only`, `usage`.

### `mb questions show`

Read one question with its routing, answers and what you may do.

**Usage**

```text
mb questions show [OPTIONS] ID
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb questions show 6a1d3c52-0000-4000-8000-000000000001 --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `question_not_found`, `questions.person_required`, `questions.forbidden`, `questions.rate_limited`, `questions.not_verified`, `questions.docs_state`, `questions.already_verified`, `questions.self_verify`, `access.impersonation_read_only`, `usage`.

### `mb questions unverify`

Take the verified mark off an answer.

**Usage**

```text
mb questions unverify [OPTIONS] ID
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb questions unverify 7b2e4d63-0000-4000-8000-000000000002 --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `question_not_found`, `questions.person_required`, `questions.forbidden`, `questions.rate_limited`, `questions.not_verified`, `questions.docs_state`, `questions.already_verified`, `questions.self_verify`, `access.impersonation_read_only`, `usage`.

### `mb questions verify`

Mark an answer as the answer: the assignee, the asker or an admin may.

**Usage**

```text
mb questions verify [OPTIONS] ID
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb questions verify 7b2e4d63-0000-4000-8000-000000000002 --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `question_not_found`, `questions.person_required`, `questions.forbidden`, `questions.rate_limited`, `questions.not_verified`, `questions.docs_state`, `questions.already_verified`, `questions.self_verify`, `access.impersonation_read_only`, `usage`.

## records

### `mb records history`

List every version of one record, oldest first, hidden versions marked.

**Usage**

```text
mb records history [OPTIONS] TYPE ID
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb records history partner_note 6f1c2d3e-0000-4000-8000-000000000000 --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

### `mb records list`

List the current records of an entity type on these keys, newest first.

**Usage**

```text
mb records list [OPTIONS] TYPE
```

**Options**

- `--key VALUE`: An entity key to read; repeat for up to 200 keys.
- `--metric VALUE`: Bare metric name, for an attach type such as annotation.
- `--from VALUE`: First date, YYYY-MM-DD.
- `--to VALUE`: Last date, YYYY-MM-DD.
- `--narrow VALUE`: dimension=value to narrow on; repeat as needed.
- `--include-narrower`: Also show records narrowed on a dimension not filtered here. Default: `false`.
- `--where VALUE`: field=option, a choice field's declared option; up to 4.
- `--page-size VALUE`: Records per page, 1 to 200; 50 by default.
- `--cursor VALUE`: The next_cursor of the page before, to read on.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb records list partner_note --key P-1042 --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `records.metric_qualified`, `records.filter_form`, `records.filter_not_choice`, `records.filter_value`, `records.find_period_type`, `records.find_needs_metric`, `records.cursor_invalid`, `usage`.

### `mb records orphans`

Read the last passed chain's orphan counts and first 100 keys per type.

**Usage**

```text
mb records orphans [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb records orphans --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

## reports

### `mb reports definition`

Read a report's HTML as inert, escaped terminal text.

**Usage**

```text
mb reports definition [OPTIONS] PATH
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb reports definition sales/daily.html --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

### `mb reports list`

List reports this credential may view, with their answers and references.

**Usage**

```text
mb reports list [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb reports list --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

### `mb reports preview`

Download the stored preview for a role this credential holds.

**Usage**

```text
mb reports preview [OPTIONS] PATH
```

**Options**

- `--theme VALUE`: Preview theme. Default: `"light"`.
- `--out VALUE`: New PNG output path; default <report>-<theme>.png.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb reports preview sales/daily.html --theme dark --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

### `mb reports show`

Read a report's description, visible references and UI link as text.

**Usage**

```text
mb reports show [OPTIONS] PATH
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb reports show sales/daily.html --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

## sa

### sa api-key

#### `mb sa api-key create`

Save the one-time API key to --output; print only metadata.

**Usage**

```text
mb sa api-key create [OPTIONS] NAME
```

**Options**

- `--output VALUE`: Required absolute new private file outside git and projects. Required.
- `--expires-in-days VALUE`: Lifetime in whole days; omitted uses the server maximum.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb sa api-key create reporting --output ~/.config/mb/token --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.scope_required`, `usage`.

#### `mb sa api-key revoke`

Revoke by id at the next request; retain any local output file.

**Usage**

```text
mb sa api-key revoke [OPTIONS] NAME
```

**Options**

- `--id VALUE`: Required API-key UUID id, never the raw key. Required.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb sa api-key revoke reporting --id <uuid> --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.scope_required`, `usage`.

### `mb sa keygen`

Save a local Ed25519 private key and upload only its public JWK.

**Usage**

```text
mb sa keygen [OPTIONS] NAME
```

**Options**

- `--private-key-file VALUE`: New external private JWK output path; never overwritten.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb sa keygen reporting --url https://metrics.example.com --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.scope_required`, `usage`.

### `mb sa revoke`

Revoke a key at the next resource request; keep the local private file.

**Usage**

```text
mb sa revoke [OPTIONS] NAME
```

**Options**

- `--kid VALUE`: Required public JWK kid, not an API-key id. Required.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb sa revoke reporting --kid <thumbprint> --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.scope_required`, `usage`.

## saved

### `mb saved add`

Save a resource, optionally in a folder. A saved item sits in one folder.

**Usage**

```text
mb saved add [OPTIONS] KIND TARGET
```

**Options**

- `--folder VALUE`: Your folder, by id or path such as "Q4 review/Board pack". Leave it out, or give /, for the top level.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb saved add metric sales.net_sales --folder "Q4 review/Board pack" --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `saved.target_unavailable`, `saved.folder_unavailable`, `saved.folder_limit`, `saved.item_limit`, `saved.depth`, `saved.cycle`, `saved.name_taken`, `saved.restore_conflict`, `saved.person_required`, `pins.limit`, `pins.revision_conflict`, `pins.order_invalid`, `access.impersonation_read_only`, `usage`.

### saved folder

#### `mb saved folder create`

Make a folder, at the top level or inside --parent. Folders nest three deep.

**Usage**

```text
mb saved folder create [OPTIONS] NAME
```

**Options**

- `--parent VALUE`: The parent folder, by id or path.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb saved folder create "Board pack" --parent "Q4 review" --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `saved.target_unavailable`, `saved.folder_unavailable`, `saved.folder_limit`, `saved.item_limit`, `saved.depth`, `saved.cycle`, `saved.name_taken`, `saved.restore_conflict`, `saved.person_required`, `pins.limit`, `pins.revision_conflict`, `pins.order_invalid`, `access.impersonation_read_only`, `usage`.

#### `mb saved folder delete`

Delete a folder; its items and sub-folders move to its parent.

**Usage**

```text
mb saved folder delete [OPTIONS] FOLDER_SPEC
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb saved folder delete "Q4 review" --dry-run --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `saved.target_unavailable`, `saved.folder_unavailable`, `saved.folder_limit`, `saved.item_limit`, `saved.depth`, `saved.cycle`, `saved.name_taken`, `saved.restore_conflict`, `saved.person_required`, `pins.limit`, `pins.revision_conflict`, `pins.order_invalid`, `access.impersonation_read_only`, `usage`.

#### `mb saved folder move`

Move a folder under another, or to the top level with --parent /.

**Usage**

```text
mb saved folder move [OPTIONS] FOLDER_SPEC
```

**Options**

- `--parent VALUE`: The new parent, by id or path; / is the top. Required.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb saved folder move "Board pack" --parent "Q4 review" --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `saved.target_unavailable`, `saved.folder_unavailable`, `saved.folder_limit`, `saved.item_limit`, `saved.depth`, `saved.cycle`, `saved.name_taken`, `saved.restore_conflict`, `saved.person_required`, `pins.limit`, `pins.revision_conflict`, `pins.order_invalid`, `access.impersonation_read_only`, `usage`.

#### `mb saved folder rename`

Rename a folder. Names are unique inside their parent.

**Usage**

```text
mb saved folder rename [OPTIONS] FOLDER_SPEC NAME
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb saved folder rename "Q4 review" "Q4 board review" --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `saved.target_unavailable`, `saved.folder_unavailable`, `saved.folder_limit`, `saved.item_limit`, `saved.depth`, `saved.cycle`, `saved.name_taken`, `saved.restore_conflict`, `saved.person_required`, `pins.limit`, `pins.revision_conflict`, `pins.order_invalid`, `access.impersonation_read_only`, `usage`.

#### `mb saved folder restore`

Put a deleted folder back, with its items and sub-folders, from its undo.

**Usage**

```text
mb saved folder restore [OPTIONS] [UNDO]
```

**Options**

- `--undo-file VALUE`: Read the undo JSON from a file; - is standard input.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb saved folder restore --undo-file undo.json --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `saved.target_unavailable`, `saved.folder_unavailable`, `saved.folder_limit`, `saved.item_limit`, `saved.depth`, `saved.cycle`, `saved.name_taken`, `saved.restore_conflict`, `saved.person_required`, `pins.limit`, `pins.revision_conflict`, `pins.order_invalid`, `access.impersonation_read_only`, `usage`.

### `mb saved move`

Move a saved resource to another folder, or to the top level with /.

**Usage**

```text
mb saved move [OPTIONS] KIND TARGET
```

**Options**

- `--folder VALUE`: The folder to move it to, by id or path; / is the top. Required.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb saved move metric sales.net_sales --folder "Q4 review" --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `saved.target_unavailable`, `saved.folder_unavailable`, `saved.folder_limit`, `saved.item_limit`, `saved.depth`, `saved.cycle`, `saved.name_taken`, `saved.restore_conflict`, `saved.person_required`, `pins.limit`, `pins.revision_conflict`, `pins.order_invalid`, `access.impersonation_read_only`, `usage`.

### `mb saved pin`

Pin a resource to your home. Pinning and filing in a folder are independent.

**Usage**

```text
mb saved pin [OPTIONS] KIND TARGET
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb saved pin metric sales.net_sales --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `saved.target_unavailable`, `saved.folder_unavailable`, `saved.folder_limit`, `saved.item_limit`, `saved.depth`, `saved.cycle`, `saved.name_taken`, `saved.restore_conflict`, `saved.person_required`, `pins.limit`, `pins.revision_conflict`, `pins.order_invalid`, `access.impersonation_read_only`, `usage`.

### `mb saved remove`

Remove a resource from your saved items. It stays pinned if it was.

**Usage**

```text
mb saved remove [OPTIONS] KIND TARGET
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb saved remove metric sales.net_sales --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `saved.target_unavailable`, `saved.folder_unavailable`, `saved.folder_limit`, `saved.item_limit`, `saved.depth`, `saved.cycle`, `saved.name_taken`, `saved.restore_conflict`, `saved.person_required`, `pins.limit`, `pins.revision_conflict`, `pins.order_invalid`, `access.impersonation_read_only`, `usage`.

### `mb saved space`

Your space as the web shows it: your sections in order, each with its items (pages, reports, metrics and page blocks) and sub-sections. A block names its page, its place and the filters it keeps; one you can no longer read is left out.

**Usage**

```text
mb saved space [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb saved space --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `saved.target_unavailable`, `saved.folder_unavailable`, `saved.folder_limit`, `saved.item_limit`, `saved.depth`, `saved.cycle`, `saved.name_taken`, `saved.restore_conflict`, `saved.person_required`, `pins.limit`, `pins.revision_conflict`, `pins.order_invalid`, `access.impersonation_read_only`, `usage`.

### `mb saved unpin`

Unpin a resource from your home. A saved copy stays in its folder.

**Usage**

```text
mb saved unpin [OPTIONS] KIND TARGET
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb saved unpin metric sales.net_sales --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `saved.target_unavailable`, `saved.folder_unavailable`, `saved.folder_limit`, `saved.item_limit`, `saved.depth`, `saved.cycle`, `saved.name_taken`, `saved.restore_conflict`, `saved.person_required`, `pins.limit`, `pins.revision_conflict`, `pins.order_invalid`, `access.impersonation_read_only`, `usage`.

## `mb search`

Search the authorized catalog with explicit filters and a small preview.

**Usage**

```text
mb search [OPTIONS] QUERY
```

**Options**

- `--kinds VALUE`: Comma-separated kinds: metric, dimension, dataset, term, report, page, entity, block, model, column, source
- `--include-templates`: Include library templates even when project items match.
- `--limit VALUE`: Maximum results; no automatic pagination. Default: `10`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb search "net sales" --kinds metric,dataset --url https://mb.test --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

## secrets

### `mb secrets check`

Fail unless every required name is set for every container that uses it.

**Usage**

```text
mb secrets check [OPTIONS]
```

**Options**

- `--runtime`: Inspect mount metadata for all five Infisical native monitors, without a provider call. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb secrets check --json
```

**Refusal codes**

`secrets.refused`, `project.unusable`, `sync.adapter_unregistered`, `secrets.check`, `usage`.

### `mb secrets copy`

Put a secret's value on the clipboard for the person to paste elsewhere.

**Usage**

```text
mb secrets copy [OPTIONS] NAME
```

**Options**

- `--container VALUE`: Copy this container's value.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb secrets copy SOURCES__SHOPIFY__ACCESS_TOKEN --json
```

**Refusal codes**

`secrets.refused`, `project.unusable`, `sync.adapter_unregistered`, `secrets.unknown_name`, `secrets.container`, `secrets.not_set`, `secrets.core_name`, `usage`.

### `mb secrets generate`

Make a random value for a name marked `generate` and write it.

**Usage**

```text
mb secrets generate [OPTIONS] [NAME]
```

**Options**

- `--missing`: Every generate name that is not set. Default: `false`.
- `--rotate`: Replace a value that is already set. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb secrets generate --missing --json
```

**Refusal codes**

`secrets.refused`, `project.unusable`, `sync.adapter_unregistered`, `secrets.unknown_name`, `secrets.container`, `usage.conflict`, `secrets.not_generated`, `secrets.already_set`, `secrets.shared_split`, `usage`.

### `mb secrets init`

Make the age keys, sops rules and container files the sops provider needs.

**Usage**

```text
mb secrets init [OPTIONS]
```

**Options**

- `--keys-dir VALUE`: Where to write the keys. Default: ~/.config/metrics-book/age/<name in stack.yml>.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb secrets init --json
```

**Refusal codes**

`secrets.refused`, `project.unusable`, `sync.adapter_unregistered`, `usage.conflict`, `usage`.

### `mb secrets list`

Show every name stack.yml needs, the core's and secrets.yml's, per container.

**Usage**

```text
mb secrets list [OPTIONS]
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb secrets list --json
```

**Refusal codes**

`secrets.refused`, `project.unusable`, `sync.adapter_unregistered`, `usage`.

### `mb secrets provision`

Provision database logins and the env provider's backup identity.

**Usage**

```text
mb secrets provision [OPTIONS]
```

**Options**

- `--host-env VALUE`: The file outside the project that holds each Postgres role password as NAME=value, mode 0600. Compose reads it at first start. Required.
- `--compose-override VALUE`: Required for env or --enable-delivery: the file outside the project that maps host names to service environments. Names only.
- `--postgres-host VALUE`: The live Postgres server's host name. Default: `"postgres"`.
- `--enable-delivery`: Prepare the reviewed project's isolated delivery roles and URLs. Requires --compose-override; a person activates the roles separately. Default: `false`.
- `--dry-run`: List the names, paths and mode; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb secrets provision --host-env /etc/metrics-book/shop.env --dry-run --json
```

**Refusal codes**

`secrets.refused`, `project.unusable`, `sync.adapter_unregistered`, `usage`, `usage.conflict`, `filesystem.error`, `secrets.format_mismatch`, `secrets.provision_unsupported`, `secrets.database_allowed_hosts`, `secrets.provision_path_inside`, `secrets.provision_path_in_git`, `secrets.backup_pair_incomplete`, `secrets.backup_keygen_required`, `secrets.backup_pair_mismatch`, `secrets.shared_split`, `usage`.

### `mb secrets remove`

Remove one stored sops name atomically. Never prints or previews values.

**Usage**

```text
mb secrets remove [OPTIONS] NAME
```

**Options**

- `--container VALUE`: The one container to change. Required.
- `--dry-run`: Preview names only, without a key. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb secrets remove OPENAI_API_KEY --container jobs --dry-run --json
```

**Refusal codes**

`secrets.refused`, `project.unusable`, `sync.adapter_unregistered`, `secrets.unknown_name`, `secrets.container`, `usage`.

### `mb secrets run`

Run one command with the named secrets in its environment and no others.

**Usage**

```text
mb secrets run [OPTIONS] COMMAND...
```

**Options**

- `--only VALUE`: The names from secrets.yml to give it, comma separated. Required.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb secrets run --only SOURCES__SHOPIFY__ACCESS_TOKEN -- curl -s https://shop.example/admin
```

**Refusal codes**

`secrets.refused`, `project.unusable`, `sync.adapter_unregistered`, `secrets.unknown_name`, `secrets.container`, `secrets.core_name`, `secrets.run_failed`, `usage`.

### `mb secrets set`

Take a secret's value from a person and write it through the provider.

**Usage**

```text
mb secrets set [OPTIONS] NAME
```

**Options**

- `--container VALUE`: Set it for this container only. Default: every one that uses it.
- `--from-clipboard`: Take the value from the clipboard and clear it. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
op read op://vault/token | mb secrets set SOURCES__SHOPIFY__ACCESS_TOKEN
```

**Refusal codes**

`secrets.refused`, `project.unusable`, `sync.adapter_unregistered`, `secrets.unknown_name`, `secrets.container`, `secrets.value_on_command_line`, `secrets.held_by_host`, `secrets.empty_value`, `secrets.format_mismatch`, `secrets.value_too_large`, `secrets.no_clipboard`, `usage`.

### `mb secrets show`

Show a secret: its description, containers, hint, set date and rotation due date.

**Usage**

```text
mb secrets show [OPTIONS] NAME
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb secrets show SOURCES__SHOPIFY__ACCESS_TOKEN --json
```

**Refusal codes**

`secrets.refused`, `project.unusable`, `sync.adapter_unregistered`, `secrets.unknown_name`, `secrets.container`, `usage`.

### `mb secrets start`

Start one container after checking its provider folder names.

**Usage**

```text
mb secrets start [OPTIONS]
```

**Options**

- `--container VALUE`: Internal service, native monitor or restore. Required.
- `--dry-run`: Preview without provider or Docker calls. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb secrets start --container serve_init --dry-run --json
```

**Refusal codes**

`secrets.refused`, `project.unusable`, `sync.adapter_unregistered`, `usage`.

### `mb secrets status`

Show what a deployment's containers report of their own secrets, by area.

**Usage**

```text
mb secrets status [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb secrets status --url https://metrics.example.com --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `secrets.scope_required`, `access.person_required`, `usage`.

## shell

### shell links

#### `mb shell links set`

Set where a link of one kind points while our screen for it is off, an absolute https URL. Each kind uses exactly its placeholders: metric uses {dataset}, {name}; dataset uses {name}; term uses {name}; model uses {name}; report uses {path}; page uses {path}; question uses {id}. With --none the link is null: alerts and answers carry no link for that kind, as when the kind is left out. Example: mb shell links set metric 'https://bi.example.com/m/{dataset}/{name}'. Exit codes: 0 done, 1 refused or a check failed, 2 used wrongly.

**Usage**

```text
mb shell links set [OPTIONS] KIND [TEMPLATE]
```

**Options**

- `--none`: Write null: no link, on purpose. Default: `false`.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb shell links set metric 'https://bi.example.com/m/{dataset}/{name}'. Exit codes: 0 done, 1 refused or a check failed, 2 used wrongly.
```

**Refusal codes**

`shell.section_unknown`, `shell.sections_without_ui`, `shell.link_kind_unknown`, `shell.link_placeholder`, `shell.link_not_https`, `usage`, `repository.not_found`, `project.unusable`, `brand.symlink`, `brand.outside_project`, `usage`.

#### `mb shell links unset`

Remove a kind's link; the last one removes links.

**Usage**

```text
mb shell links unset [OPTIONS] KIND
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb shell links unset metric
```

**Refusal codes**

`shell.section_unknown`, `shell.sections_without_ui`, `shell.link_kind_unknown`, `shell.link_placeholder`, `shell.link_not_https`, `usage`, `repository.not_found`, `project.unusable`, `brand.symlink`, `brand.outside_project`, `usage`.

### `mb shell parts`

List each part of the screen, what the project chose and what else it could.

**Usage**

```text
mb shell parts [OPTIONS]
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb shell parts --json
```

**Refusal codes**

`repository.not_found`, `project.unusable`, `brand.symlink`, `brand.outside_project`, `usage`.

### `mb shell preview`

Shoot the navigation on the local dev stack and test it as a person uses it.

**Usage**

```text
mb shell preview [OPTIONS]
```

**Options**

- `--size VALUE`: One of the four sizes; repeat for more. Every size by default.
- `--timeout VALUE`: Seconds to wait for the chain, then again for the shots. By default the job's own budget, its wait for the api and a minute. Default: `1020`.
- `--request VALUE`: Wait for an earlier run instead of asking again: the request id a kit.preview.pending refusal names.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb shell preview --json
```

**Refusal codes**

`nav.falls_back`, `nav.every_entry_reachable`, `nav.current_marked`, `nav.everything_fits`, `nav.readable`, `kit.render.error`, `kit.preview.no_stack`, `kit.preview.failed`, `kit.preview.pending`, `kit.preview.symlink`, `project.unusable`, `usage`, `dev.refused`, `dev.chain_running`, `dev.remote_target`, `dev.request_id_invalid`, `dev.run_failed`, `dev.run_pending`, `dev.run_status_invalid`, `filesystem.error`, `usage`.

### shell sections

#### `mb shell sections off`

Stop serving sections of the web app. Sections: home, catalog, search, inbox, goals, saved, questions, reports, pages, apps, book, settings, admin. Groups and the home stay as written: the API still serves them to a custom frontend. A link into a section that is off goes to the kind's template (mb shell links set), or there is none. Example: mb shell sections off catalog reports --dry-run. Exit codes: 0 done, 1 refused or a check failed, 2 used wrongly.

**Usage**

```text
mb shell sections off [OPTIONS] NAMES...
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb shell sections off catalog reports --dry-run. Exit codes: 0 done, 1 refused or a check failed, 2 used wrongly.
```

**Refusal codes**

`shell.section_unknown`, `shell.sections_without_ui`, `shell.link_kind_unknown`, `shell.link_placeholder`, `shell.link_not_https`, `usage`, `repository.not_found`, `project.unusable`, `brand.symlink`, `brand.outside_project`, `usage`.

#### `mb shell sections on`

Serve sections again. Sections: home, catalog, search, inbox, goals, saved, questions, reports, pages, apps, book, settings, admin. Turning the last one on drops sections. Example: mb shell sections on catalog. Exit codes: 0 done, 1 refused or a check failed, 2 used wrongly.

**Usage**

```text
mb shell sections on [OPTIONS] NAMES...
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb shell sections on catalog. Exit codes: 0 done, 1 refused or a check failed, 2 used wrongly.
```

**Refusal codes**

`shell.section_unknown`, `shell.sections_without_ui`, `shell.link_kind_unknown`, `shell.link_placeholder`, `shell.link_not_https`, `usage`, `repository.not_found`, `project.unusable`, `brand.symlink`, `brand.outside_project`, `usage`.

### shell template

#### `mb shell template copy`

Write shell/side.js, a copy of our side navigation to change.

**Usage**

```text
mb shell template copy [OPTIONS] NAME
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb shell template copy side --dry-run --json
```

**Refusal codes**

`shell.template_name`, `shell.template_exists`, `usage`, `repository.not_found`, `project.unusable`, `brand.symlink`, `brand.outside_project`, `usage`.

#### `mb shell template new`

Write shell/<name>.js, a small working navigation to change.

**Usage**

```text
mb shell template new [OPTIONS] NAME
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb shell template new tabs --dry-run --json
```

**Refusal codes**

`shell.template_name`, `shell.template_exists`, `usage`, `repository.not_found`, `project.unusable`, `brand.symlink`, `brand.outside_project`, `usage`.

### `mb shell ui`

Serve the web app (on, the default) or none of its screens (off).

**Usage**

```text
mb shell ui [OPTIONS] STATE
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb shell ui off --dry-run --json
```

**Refusal codes**

`shell.section_unknown`, `shell.sections_without_ui`, `shell.link_kind_unknown`, `shell.link_placeholder`, `shell.link_not_https`, `usage`, `repository.not_found`, `project.unusable`, `brand.symlink`, `brand.outside_project`, `usage`.

## sizing

### `mb sizing apply`

Write the sized service limits where compose reads them.

**Usage**

```text
mb sizing apply [OPTIONS]
```

**Options**

- `--to VALUE`: The sized file to write, of its own, such as /etc/metrics-book/<project>.sizing.env. Compose reads it as the --env-file after the stack's. Required.
- `--env-file VALUE`: The stack's env file, such as /etc/metrics-book/<project>.env; repeat it in the order compose reads them. Only the sizing's own settings are read from it.
- `--project-name VALUE`: The stack's compose project. Its own containers are not counted as other containers on the host. Default: COMPOSE_PROJECT_NAME.
- `--host-memory VALUE`: Size for this much memory, such as 32g, not docker info's.
- `--host-cpus VALUE`: Size for this many CPUs, not docker info's.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb sizing apply --to acme.sizing.env --env-file acme.env --dry-run --json
```

**Refusal codes**

`sizing.docker_unreachable`, `sizing.host_too_small`, `sizing.stack_budget_exceeds_host`, `sizing.budget_below_minimum`, `sizing.pins_exceed_budget`, `sizing.value_invalid`, `sizing.setting_unknown`, `sizing.env_file_foreign`, `project.unusable`, `usage`.

### `mb sizing set`

Set one sizing setting in the stack's env file.

**Usage**

```text
mb sizing set [OPTIONS] NAME VALUE
```

**Options**

- `--env-file VALUE`: The stack's env file to edit, such as /etc/metrics-book/<project>.env. Required.
- `--project-name VALUE`: The stack's compose project. Its own containers are not counted as other containers on the host. Default: COMPOSE_PROJECT_NAME.
- `--host-memory VALUE`: Size for this much memory, such as 32g, not docker info's.
- `--host-cpus VALUE`: Size for this many CPUs, not docker info's.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb sizing set MB_STACK_MEMORY 50% --env-file acme.env --dry-run --json
```

**Refusal codes**

`sizing.docker_unreachable`, `sizing.host_too_small`, `sizing.stack_budget_exceeds_host`, `sizing.budget_below_minimum`, `sizing.pins_exceed_budget`, `sizing.value_invalid`, `sizing.setting_unknown`, `sizing.env_file_foreign`, `project.unusable`, `usage`.

### `mb sizing show`

Show the host, the stack's budget and every sized limit, with why.

**Usage**

```text
mb sizing show [OPTIONS]
```

**Options**

- `--env-file VALUE`: The stack's env file, such as /etc/metrics-book/<project>.env; repeat it in the order compose reads them. Only the sizing's own settings are read from it.
- `--project-name VALUE`: The stack's compose project. Its own containers are not counted as other containers on the host. Default: COMPOSE_PROJECT_NAME.
- `--host-memory VALUE`: Size for this much memory, such as 32g, not docker info's.
- `--host-cpus VALUE`: Size for this many CPUs, not docker info's.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb sizing show --env-file acme.env --project-name acme --json
```

**Refusal codes**

`sizing.docker_unreachable`, `sizing.host_too_small`, `sizing.stack_budget_exceeds_host`, `sizing.budget_below_minimum`, `sizing.pins_exceed_budget`, `sizing.value_invalid`, `sizing.setting_unknown`, `sizing.env_file_foreign`, `project.unusable`, `usage`.

### `mb sizing unset`

Remove one sizing setting from the stack's env file: its default returns.

**Usage**

```text
mb sizing unset [OPTIONS] NAME
```

**Options**

- `--env-file VALUE`: The stack's env file to edit, such as /etc/metrics-book/<project>.env. Required.
- `--project-name VALUE`: The stack's compose project. Its own containers are not counted as other containers on the host. Default: COMPOSE_PROJECT_NAME.
- `--host-memory VALUE`: Size for this much memory, such as 32g, not docker info's.
- `--host-cpus VALUE`: Size for this many CPUs, not docker info's.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb sizing unset MB_JOBS_MEMORY --env-file acme.env --dry-run --json
```

**Refusal codes**

`sizing.docker_unreachable`, `sizing.host_too_small`, `sizing.stack_budget_exceeds_host`, `sizing.budget_below_minimum`, `sizing.pins_exceed_budget`, `sizing.value_invalid`, `sizing.setting_unknown`, `sizing.env_file_foreign`, `project.unusable`, `usage`.

## skills

### `mb skills sync`

Install bundled core skills and the skills skills.lock.yml pins.

**Usage**

```text
mb skills sync [OPTIONS] [SOURCE]
```

**Options**

- `--update`: Show what the newest commits change; install nothing. Default: `false`.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--yes`: With --update and --expect: write the commits to the lock. Default: `false`.
- `--expect VALUE`: With --yes: a commit whose diff was reviewed, in full; repeat for each source that moves.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb skills sync --update --json
```

**Refusal codes**

`skills.refused`, `skills.unknown_source`, `skills.ambiguous_source`, `skills.commit_not_reviewed`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

## source

### `mb source list`

List visible dlt sources, resources, raw tables and what ran.

**Usage**

```text
mb source list [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.
- `--day VALUE`: One calendar day (YYYY-MM-DD) in --tz, at most 400 days back. Default: today.
- `--since VALUE`: First day of a period (YYYY-MM-DD), with --until.
- `--until VALUE`: Last day of a period (YYYY-MM-DD), at most 31 days.
- `--tz VALUE`: IANA time zone the days are in. Default: UTC.

**Example**

```bash
mb source list --day 2026-12-17 --tz Europe/Copenhagen --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

### `mb source preview`

Read up to 50 cached rows from an approved raw table.

**Usage**

```text
mb source preview [OPTIONS] NAME
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb source preview raw_sample_ecommerce.orders --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

### `mb source profile`

Read saved column statistics for a published synthetic demo source.

**Usage**

```text
mb source profile [OPTIONS] NAME
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb source profile raw_sample_ecommerce.order_lines --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

## `mb styles`

List each class styles.css defines and what uses it.

**Usage**

```text
mb styles [OPTIONS]
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb styles --json
```

**Refusal codes**

`repository.not_found`, `project.unusable`, `styles.file`, `styles.too_large`, `styles.syntax`, `styles.import`, `styles.media`, `styles.important`, `styles.math`, `styles.hides`, `styles.property`, `styles.value`, `styles.selector`, `styles.contrast`, `styles.class_unknown`, `palette.report.colour`, `kit.literal.size`, `kit.literal.space`, `kit.literal.radius`, `kit.literal.shadow`, `kit.literal.font`, `kit.literal.weight`, `kit.literal.motion`, `kit.role.property`, `palette.unknown`, `palette.invalid`, `palette.cycle`, `palette.role.missing`, `conventions.invalid`, `conventions.unknown`, `conventions.fixed`, `conventions.conflict`, `conventions.exception_invalid`, `usage`.

## sync

### `mb sync catalog`

Read visible Reverse ETL definitions, field mappings and delivery history.

**Usage**

```text
mb sync catalog [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb sync catalog --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `sync.unavailable`, `sync.definition_changed`, `sync.snapshot_unavailable`, `sync.pending_load`, `sync.destination_address`, `sync.non_idempotent`, `sync.limit_exceeded`, `sync.delivery_ambiguous`, `sync.preview_local_only`, `sync.contract`, `sync.deadline`, `sync.state_lost`, `sync.state_insecure`, `sync.storage_exceeded`, `sync.busy`, `sync.lock_lost`, `sync.invalid`, `sync.quota_exceeded`, `sync.result_failed`, `sync.transaction`, `sync.uncertain`, `sync.masking_key_missing`, `sync.unmask_refused`, `sync.field_denied`, `policy_tags.lineage_untagged`, `sync.key_masked`, `usage`.

### `mb sync discard`

Request an audited discard of the expected retained pending payload.

**Usage**

```text
mb sync discard [OPTIONS] NAME
```

**Options**

- `--expect VALUE`: Exact failed invocation to discard; cannot undo remote effects. Required.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb sync discard crm_customers --expect FAILED_RUN_ID --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `sync.unavailable`, `sync.definition_changed`, `sync.snapshot_unavailable`, `sync.pending_load`, `sync.destination_address`, `sync.non_idempotent`, `sync.limit_exceeded`, `sync.delivery_ambiguous`, `sync.preview_local_only`, `sync.contract`, `sync.deadline`, `sync.state_lost`, `sync.state_insecure`, `sync.storage_exceeded`, `sync.busy`, `sync.lock_lost`, `sync.invalid`, `sync.quota_exceeded`, `sync.result_failed`, `sync.transaction`, `sync.uncertain`, `sync.masking_key_missing`, `sync.unmask_refused`, `sync.field_denied`, `policy_tags.lineage_untagged`, `sync.key_masked`, `usage`.

### `mb sync list`

List syncs visible to this credential without changing definitions.

**Usage**

```text
mb sync list [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb sync list --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `sync.unavailable`, `sync.definition_changed`, `sync.snapshot_unavailable`, `sync.pending_load`, `sync.destination_address`, `sync.non_idempotent`, `sync.limit_exceeded`, `sync.delivery_ambiguous`, `sync.preview_local_only`, `sync.contract`, `sync.deadline`, `sync.state_lost`, `sync.state_insecure`, `sync.storage_exceeded`, `sync.busy`, `sync.lock_lost`, `sync.invalid`, `sync.quota_exceeded`, `sync.result_failed`, `sync.transaction`, `sync.uncertain`, `sync.masking_key_missing`, `sync.unmask_refused`, `sync.field_denied`, `policy_tags.lineage_untagged`, `sync.key_masked`, `usage`.

### `mb sync run`

Queue one pinned upsert, or a counts-only preview with --dry-run.

**Usage**

```text
mb sync run [OPTIONS] NAME
```

**Options**

- `--source-run-id VALUE`: Exact retained published source; defaults to the served generation.
- `--resume VALUE`: Failed invocation to resume with its exact source and package.
- `--preview-rows VALUE`: Remote previews require zero; local rows need a trusted runner. Default: `0`.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb sync run crm_customers --dry-run --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `sync.unavailable`, `sync.definition_changed`, `sync.snapshot_unavailable`, `sync.pending_load`, `sync.destination_address`, `sync.non_idempotent`, `sync.limit_exceeded`, `sync.delivery_ambiguous`, `sync.preview_local_only`, `sync.contract`, `sync.deadline`, `sync.state_lost`, `sync.state_insecure`, `sync.storage_exceeded`, `sync.busy`, `sync.lock_lost`, `sync.invalid`, `sync.quota_exceeded`, `sync.result_failed`, `sync.transaction`, `sync.uncertain`, `sync.masking_key_missing`, `sync.unmask_refused`, `sync.field_denied`, `policy_tags.lineage_untagged`, `sync.key_masked`, `usage`.

### `mb sync status`

Read the latest request and safe counters; unknown observations are null.

**Usage**

```text
mb sync status [OPTIONS] NAME
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb sync status crm_customers --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `sync.unavailable`, `sync.definition_changed`, `sync.snapshot_unavailable`, `sync.pending_load`, `sync.destination_address`, `sync.non_idempotent`, `sync.limit_exceeded`, `sync.delivery_ambiguous`, `sync.preview_local_only`, `sync.contract`, `sync.deadline`, `sync.state_lost`, `sync.state_insecure`, `sync.storage_exceeded`, `sync.busy`, `sync.lock_lost`, `sync.invalid`, `sync.quota_exceeded`, `sync.result_failed`, `sync.transaction`, `sync.uncertain`, `sync.masking_key_missing`, `sync.unmask_refused`, `sync.field_denied`, `policy_tags.lineage_untagged`, `sync.key_masked`, `usage`.

## tags

### `mb tags apply`

Add a tag to a column's meta.policy_tags in the YAML file that declares it.

**Usage**

```text
mb tags apply [OPTIONS] TAG COLUMN
```

**Options**

- `--downstream`: Also tag every column derived from this one, through column lineage, except one that declassifies the tag. Default: `false`.
- `--upstream`: Also tag every column this one passes through unchanged or renamed, never one it is computed from. Default: `false`.
- `--project VALUE`: A folder in the project. Default: the working directory.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb tags apply pii shop.customers.email --downstream --dry-run --json
```

**Refusal codes**

`policy_tags.undeclared`, `project.unusable`, `policy_tags.column_unknown`, `policy_tags.edit_refused`, `policy_tags.mask_type`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

### `mb tags candidates`

List columns not tagged with the tag whose name or description matches one of its examples.

**Usage**

```text
mb tags candidates [OPTIONS] TAG
```

**Options**

- `--project VALUE`: A folder in the project. Default: the working directory.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb tags candidates pii --json
```

**Refusal codes**

`policy_tags.undeclared`, `project.unusable`, `policy_tags.column_unknown`, `policy_tags.edit_refused`, `policy_tags.mask_type`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

### `mb tags list`

List, show and apply the project's column policy tags; bare mb tags runs mb tags list. mb tags list prints every policy tag with its description, applies_when, examples and policy, the columns and fields tagged in files, every declassification, and every lineage refusal mb check gives. Read mb tags show <tag> before tagging a column.

**Usage**

```text
mb tags list [OPTIONS]
```

**Options**

- `--project VALUE`: A folder in the project. Default: the working directory.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb tags list --json
```

**Refusal codes**

`policy_tags.undeclared`, `project.unusable`, `policy_tags.column_unknown`, `policy_tags.edit_refused`, `policy_tags.mask_type`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

### `mb tags show`

Show one tag in full: what it means, when to apply it, examples and counter-examples, its mask and aggregates, where it is applied, and each lineage refusal mb check gives for it.

**Usage**

```text
mb tags show [OPTIONS] TAG
```

**Options**

- `--project VALUE`: A folder in the project. Default: the working directory.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb tags show pii --json
```

**Refusal codes**

`policy_tags.undeclared`, `project.unusable`, `policy_tags.column_unknown`, `policy_tags.edit_refused`, `policy_tags.mask_type`, `transaction.busy`, `transaction.rollback_failed`, `usage`, `filesystem.error`, `usage.conflict`, `usage.root_option`, `project.unusable`, `project.input_type`, `project.definition_file`, `project.assignments_retired`, `repository.not_found`, `usage`.

## templates

### `mb templates copy`

Copy single items of a template, and print what they are built on.

**Usage**

```text
mb templates copy [OPTIONS] TEMPLATE_ID ITEMS...
```

**Options**

- `--project VALUE`: A folder in the project. Default: the working directory.
- `--into VALUE`: Insert the metrics into this dataset file, a path in the project, instead of only printing them.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb templates copy ecommerce net_sales --dry-run --json
```

**Refusal codes**

`sync.package_contents_unpinned`, `template.refused`, `template.unknown`, `template.differs`, `template.sample_not_installed`, `template.fills_unreadable`, `template.package_seed_enabled`, `usage.conflict`, `project.unusable`, `warehouse_drops.invalid`, `conventions.invalid`, `conventions.unknown`, `conventions.fixed`, `conventions.conflict`, `conventions.exception_invalid`, `usage`.

### `mb templates guide`

Print how a template defines things, for an agent writing similar ones.

**Usage**

```text
mb templates guide [OPTIONS] TEMPLATE_ID
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb templates guide ecommerce
```

**Refusal codes**

`sync.package_contents_unpinned`, `template.refused`, `template.unknown`, `template.differs`, `template.sample_not_installed`, `template.fills_unreadable`, `template.package_seed_enabled`, `usage.conflict`, `project.unusable`, `warehouse_drops.invalid`, `usage`.

### `mb templates install`

Copy a template into the project, with its sample data.

**Usage**

```text
mb templates install [OPTIONS] TEMPLATE_ID
```

**Options**

- `--project VALUE`: A folder in the project. Default: the working directory.
- `--check`: Change nothing; exit 1 if an installed file differs from the template or from templates.lock.yml. Default: `false`.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb templates install ecommerce --dry-run --json
```

**Refusal codes**

`sync.package_contents_unpinned`, `template.refused`, `template.unknown`, `template.differs`, `template.sample_not_installed`, `template.fills_unreadable`, `template.package_seed_enabled`, `usage.conflict`, `project.unusable`, `warehouse_drops.invalid`, `usage`.

### `mb templates list`

List the templates this mb carries.

**Usage**

```text
mb templates list [OPTIONS]
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb templates list --json
```

**Refusal codes**

`sync.package_contents_unpinned`, `template.refused`, `template.unknown`, `template.differs`, `template.sample_not_installed`, `template.fills_unreadable`, `template.package_seed_enabled`, `usage.conflict`, `project.unusable`, `warehouse_drops.invalid`, `usage`.

### `mb templates look`

Put a template's look on the project: colours, fonts and sign-in picture.

**Usage**

```text
mb templates look [OPTIONS] TEMPLATE_ID
```

**Options**

- `--project VALUE`: A folder in the project. Default: the working directory.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb templates look ecommerce --dry-run --json
```

**Refusal codes**

`sync.package_contents_unpinned`, `template.refused`, `template.unknown`, `template.differs`, `template.sample_not_installed`, `template.fills_unreadable`, `template.package_seed_enabled`, `usage.conflict`, `project.unusable`, `warehouse_drops.invalid`, `accent_format`, `alert_editors.not_member`, `alert_editors.unknown_team`, `apps.contract_newer`, `apps.exists`, `apps.feed_type_changed`, `apps.feed_untagged_personal`, `apps.frame_ancestors`, `apps.guests_closed`, `apps.invalid`, `apps.live_no_metric`, `apps.live_not_served`, `apps.live_order`, `apps.live_repeated`, `apps.live_sort`, `apps.manifest_differs`, `apps.manifest_invalid`, `apps.masked_filter`, `apps.name_repeated`, `apps.name_taken`, `apps.not_answering`, `apps.not_found`, `apps.not_https`, `apps.open_conflict`, `apps.open_entity`, `apps.open_key`, `apps.open_not_entity_key`, `apps.origin_invalid`, `apps.origin_not_bare`, `apps.origin_not_https`, `apps.origin_shared`, `apps.owner_missing`, `apps.owner_unreviewed`, `apps.permission_unheld`, `apps.policies_outdated`, `apps.policy_invalid`, `apps.policy_untested`, `apps.preview_font_missing`, `apps.preview_no_address`, `apps.preview_no_frame`, `apps.preview_no_holder`, `apps.preview_not_installed`, `apps.preview_not_local`, `apps.provides_key`, `apps.redirect_invalid`, `apps.scope_not_allowed`, `apps.screen_unreachable`, `apps.secret_missing`, `apps.sensitive_for_everyone`, `apps.service_account_shared`, `apps.starter_folder`, `apps.token_accepted`, `apps.try_no_key`, `apps.try_not_local`, `apps.try_unexpected`, `apps.unknown_action`, `apps.unknown_app`, `apps.unknown_column`, `apps.unknown_dimension`, `apps.unknown_metric`, `apps.unknown_open`, `apps.unknown_page`, `apps.unknown_part`, `apps.unknown_permission`, `apps.unknown_policy`, `apps.unknown_policy_tag`, `apps.unknown_record_type`, `apps.unknown_role`, `apps.unknown_screen`, `apps.unknown_service_account`, `apps.unknown_view`, `apps.view_entity`, `apps.view_key`, `apps.view_limit`, `apps.view_takes`, `apps.wildcard`, `apps.write_without_mark`, `areas.metric_domain`, `areas.unknown_domain`, `areas.unknown_metric`, `asset_conflict`, `assistants.allow_without_effect`, `assistants.client_unproven`, `assistants.deny_by_role`, `assistants.hard_to_choose`, `assistants.level_not_fitting`, `assistants.metric_by_name`, `assistants.name_taken`, `assistants.never_asked`, `assistants.policies_outdated`, `assistants.run_not_allowed`, `assistants.sends_out`, `assistants.tool_unknown`, `assistants.try_failed`, `bad_document`, `benchmark_warehouse_bills`, `brand.component`, `brand.contrast`, `brand.default_mode`, `brand.default_mode_one_mode`, `brand.density`, `brand.font_block_faces`, `brand.font_family`, `brand.font_files`, `brand.font_name`, `brand.font_no_regular`, `brand.font_not_font`, `brand.font_too_large`, `brand.font_too_many`, `brand.font_twice`, `brand.icon_wide_logo`, `brand.labels`, `brand.logo.text`, `brand.look_key`, `brand.material`, `brand.material.opaque`, `brand.media_metadata`, `brand.modes`, `brand.outside_project`, `brand.radius`, `brand.rail.logo`, `brand.rail.palette`, `brand.reset_part`, `brand.shadow`, `brand.sign_in_image_missing`, `brand.sign_in_image_too_large`, `brand.sign_in_image_too_small`, `brand.sign_in_image_type`, `brand.sign_in_video_audio`, `brand.sign_in_video_missing`, `brand.sign_in_video_too_large`, `brand.sign_in_video_too_long`, `brand.sign_in_video_type`, `brand.sign_in_video_without_image`, `brand.source_not_regular`, `brand.source_unreadable`, `brand.svg.not_clean`, `brand.svg.processing_instruction`, `brand.symlink`, `brand.tracking`, `budgets.metric_unlisted`, `budgets.no_owner_tag`, `budgets.no_plan_metric`, `budgets.not_additive`, `budgets.owner_cannot_run`, `budgets.owner_tag_invalid`, `budgets.owner_tag_unlisted`, `budgets.policies_outdated`, `budgets.several_owner_tags`, `budgets.split_binding_conflict`, `budgets.split_not_a_dimension`, `budgets.split_not_in_plan`, `budgets.split_unlisted`, `chain_argument_unknown`, `chain_load_incomplete`, `chain_skip_load_invalid`, `currency_unknown`, `data_source_environment_reference`, `domains.changed`, `domains.compiled_outdated`, `domains.dataset_missing`, `domains.groups_stale`, `domains.invalid`, `domains.literal_restricted_read`, `domains.manifest_unavailable`, `domains.metric_mismatch`, `domains.misplaced`, `domains.policies_outdated`, `domains.restricted_exposed`, `domains.undeclared`, `domains.unknown`, `domains.unresolved_model`, `domains.unresolved_relation`, `entity_keys.unknown_field`, `entity_keys.unknown_page`, `entity_keys.untested`, `entity_keys.worked_out`, `font_unknown`, `image_format`, `image_missing`, `kit.block.duplicate`, `kit.block.foreign`, `kit.block.missing`, `kit.block.stale`, `kit.chart.stretched`, `kit.compose.glow`, `kit.compose.kpi_row`, `kit.compose.primary`, `kit.file.encoding`, `kit.literal.focus`, `kit.literal.font`, `kit.literal.motion`, `kit.literal.radius`, `kit.literal.shadow`, `kit.literal.size`, `kit.literal.space`, `kit.literal.weight`, `kit.look.duplicate`, `kit.look.foreign`, `kit.look.missing`, `kit.look.stale`, `kit.preview.failed`, `kit.preview.no_stack`, `kit.preview.pending`, `kit.preview.symlink`, `kit.preview.target`, `kit.render.chart_label`, `kit.render.clipped`, `kit.render.contrast`, `kit.render.error`, `kit.render.min_size`, `kit.render.overflow`, `kit.render.series`, `kit.render.tap`, `kit.render.zoom`, `kit.role.property`, `kit.variant.stale`, `labels.edit_unsafe`, `labels.invalid`, `labels.misplaced`, `labels.undeclared`, `labels.unknown`, `labels.unknown_resource`, `lake.catalog_missing`, `lake.location_refused`, `lake.option_refused`, `lake.setting_out_of_range`, `lane.arguments_invalid`, `load.scratch_ceiling`, `load_sources_invalid`, `local_uri_invalid`, `locale_invalid`, `map_tiles.archive_invalid`, `map_tiles.fetch_refused`, `map_tiles.places_invalid`, `map_tiles.setting_invalid`, `map_tiles.too_large`, `mark_not_square`, `marts.build_failed`, `marts.date_unordered`, `marts.differ`, `marts.extension_unpinned`, `marts.not_found`, `marts.out_not_empty`, `marts.path_glob`, `marts.unknown_column`, `marts.unreadable`, `metric_values.rows_no_key`, `metric_values.rows_repeat`, `metric_values.rows_two_way`, `metric_values.rows_unknown_model`, `metric_values.rows_unreachable`, `metric_values.rows_unused`, `model_description.only_grain`, `model_folder.no_readme`, `model_folder.readme_unusable`, `name_control_character`, `name_length`, `notifications.secret_missing`, `page.many_queries`, `page.too_many_queries`, `palette.categorical.chroma`, `palette.categorical.lightness`, `palette.categorical.separation.deutan`, `palette.categorical.separation.normal`, `palette.categorical.separation.protan`, `palette.contrast.change`, `palette.contrast.ink`, `palette.contrast.input`, `palette.contrast.mark`, `palette.contrast.text`, `palette.cycle`, `palette.grounds.order`, `palette.invalid`, `palette.report.colour`, `palette.report.duplicate`, `palette.report.missing`, `palette.report.stale`, `palette.role.missing`, `palette.sequential.order`, `palette.sidebar.rail`, `palette.unknown`, `partial_build_mart_unserved`, `partial_build_synced_mart_skipped`, `partial_build_unsupported`, `partial_build_view_skipped`, `pipelines.catalog_invalid`, `pipelines.column_conflict`, `pipelines.pseudonymize_key`, `pipelines.pseudonymize_value`, `pipelines.reserved_name`, `pipelines.resource_unknown`, `pipelines.settings_invalid`, `pipelines.source_database`, `pipelines.store_moved`, `png_invalid`, `png_too_large`, `png_too_small`, `png_unsupported`, `publish.lake_refused`, `publish.served_tables`, `quality.documentation_missing`, `quality.freshness_missing`, `quality.manifest_unavailable`, `quality.ownership_missing`, `quality.questions_not_all_served`, `quality.questions_not_local`, `quality.response_invalid`, `quality.tests_missing`, `rollback_before_upgrade`, `run.failed`, `schedule_source_unknown`, `schedule_sources_job`, `semantic.ai_context_unread`, `semantic.average_of_averages`, `semantic.bracket_open`, `semantic.breakdown_metric`, `semantic.file_linked`, `semantic.format_invalid`, `semantic.formula_other_dataset`, `semantic.importance_required`, `semantic.left_out_form`, `semantic.metric_link_spelling`, `semantic.moves_with_form`, `semantic.moves_with_repeated`, `semantic.moves_with_twice`, `semantic.name_shared`, `semantic.raw_sql_reads_beyond_arguments`, `semantic.read_it_by_unknown`, `semantic.section_aliases`, `semantic.section_comparison`, `semantic.section_form`, `semantic.section_generated`, `semantic.section_link_unknown`, `semantic.section_missing`, `semantic.section_short_name`, `semantic.section_wording`, `semantic.sql_not_kept`, `semantic.tag_count`, `semantic.tag_value`, `semantic.unique_source_other_fact`, `serving_directory_unsafe`, `serving_limits_invalid`, `serving_manifest_unsupported`, `serving_retirement_unreadable`, `sign_in_line_control_character`, `sign_in_line_length`, `social_size`, `stack_invalid`, `state_baseline_missing`, `state_baseline_project_changed`, `state_baseline_unreadable`, `statement_footer_control_character`, `statement_footer_length`, `step.host_out_of_memory`, `step.out_of_memory`, `support_invalid`, `svg_attribute`, `svg_doctype`, `svg_element`, `svg_event_handler`, `svg_external_reference`, `svg_not_utf8`, `svg_not_xml`, `svg_reference_cycle`, `svg_root`, `svg_size_unknown`, `svg_style_url`, `svg_too_large`, `svg_use_limit`, `svg_value`, `time_zone_unknown`, `transform_full_refresh_invalid`, `transform_selector_invalid`, `unknown_field`, `value_descriptions.hidden`, `value_descriptions.key_collision`, `value_descriptions.link`, `value_descriptions.not_text`, `value_descriptions.shape`, `value_descriptions.text`, `value_descriptions.two_sources`, `value_descriptions.unknown_field`, `value_descriptions.unquoted_key`, `week_starts_unknown`, `styles.class_unknown`, `styles.contrast`, `styles.file`, `styles.hides`, `styles.import`, `styles.important`, `styles.math`, `styles.media`, `styles.property`, `styles.selector`, `styles.syntax`, `styles.too_large`, `styles.value`, `layouts.column_unknown`, `layouts.extends`, `layouts.group_conflict`, `layouts.limit`, `layouts.name`, `layouts.option`, `layouts.part_missing`, `layouts.part_twice`, `layouts.part_unknown`, `layouts.span`, `layouts.sticky_twice`, `layouts.top_bar`, `layouts.unknown`, `usage`.

### `mb templates remove`

Delete the files the lock lists for a template, and the packages.yml entries install added.

**Usage**

```text
mb templates remove [OPTIONS] TEMPLATE_ID
```

**Options**

- `--project VALUE`: A folder in the project. Default: the working directory.
- `--sample-only`: Remove only the sample; keep the core models and metrics. Default: `false`.
- `--force`: Delete files changed since install too, not refuse. Default: `false`.
- `--keep-data`: Write no new warehouse drop entry. Withdraw a matching interrupted entry; data already dropped stays dropped. Report other entries still scheduled to drop data. Default: `false`.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb templates remove ecommerce --sample-only --dry-run --json
```

**Refusal codes**

`sync.package_contents_unpinned`, `template.refused`, `template.unknown`, `template.differs`, `template.sample_not_installed`, `template.fills_unreadable`, `template.package_seed_enabled`, `usage.conflict`, `project.unusable`, `warehouse_drops.invalid`, `usage`.

### `mb templates show`

Show what a template holds, and where each part lands in a project.

**Usage**

```text
mb templates show [OPTIONS] TEMPLATE_ID
```

**Options**

- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb templates show ecommerce --json
```

**Refusal codes**

`sync.package_contents_unpinned`, `template.refused`, `template.unknown`, `template.differs`, `template.sample_not_installed`, `template.fills_unreadable`, `template.package_seed_enabled`, `usage.conflict`, `project.unusable`, `warehouse_drops.invalid`, `usage`.

## `mb term`

Read one authorized term from the deployment.

**Usage**

```text
mb term [OPTIONS] NAME
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb term Cohort --url https://metrics.example.com --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

## `mb unfollow`

Stop following a visible metric with your own sign-in.

**Usage**

```text
mb unfollow [OPTIONS] METRIC
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb unfollow ecommerce_sales.total_net_sales_excl_vat --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

## `mb upgrade`

Move this project to VERSION, refresh managed files and run mb check --all.

**Usage**

```text
mb upgrade [OPTIONS] VERSION
```

**Options**

- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb upgrade 0.1.0 --dry-run --json
```

**Refusal codes**

`project.unusable`, `brand.symlink`, `brand.outside_project`, `upgrade.version_invalid`, `upgrade.dirty_tree`, `upgrade.mb_version_mismatch`, `upgrade.downgrade`, `upgrade.format_ahead`, `upgrade.no_migration`, `upgrade.changelog_missing`, `upgrade.migration_failed`, `upgrade.check_failed`, `conventions.invalid`, `conventions.unknown`, `conventions.fixed`, `conventions.conflict`, `conventions.exception_invalid`, `usage`.

## `mb usage`

Read who uses what, as counts only: never a person's name.

**Usage**

```text
mb usage [OPTIONS] [KIND] [KEY]
```

**Options**

- `--range VALUE`: The report's window: 7d, 30d or 90d.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb usage metric sales.net_sales --json
```

**Refusal codes**

`usage`, `remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`.

## `mb verify`

Check a deployment with MB_API_KEY using GET requests only.

**Usage**

```text
mb verify [OPTIONS]
```

**Options**

- `--sha VALUE`: Merged git SHA to verify; with --permissions-from, the later commit. Required.
- `--baseline VALUE`: Private baseline captured before merge.
- `--pr-body VALUE`: Pull request body with expected_changes.
- `--first-deploy`: Prove this deployment has no previous evidence. Default: `false`.
- `--without-host-inventory`: Allow unmeasured host inventory; keep measured failures. Default: `false`.
- `--permissions-from VALUE`: Only list app permission changes from this local commit to --sha; no deployment or credential.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb verify --sha SHA --baseline baseline.json --pr-body pr.md --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `usage`, `verify.sha_mismatch`, `verify.doctor`, `verify.host_crash_dumps`, `verify.budget`, `verify.metric_unanswered`, `verify.number_moved`, `verify.baseline_unreadable`, `verify.not_first_deploy`, `verify.pr_body_unreadable`, `sync.review_unverified`, `project.unusable`, `usage`.

## `mb verify-baseline`

Capture every authorized metric's closed months before merging.

**Usage**

```text
mb verify-baseline [OPTIONS]
```

**Options**

- `--out VALUE`: New private baseline file, never overwritten. Default: `".metrics_book/state/verify_baseline.json"`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb verify-baseline --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `verify.baseline_unreadable`, `usage`.

## warehouse

### `mb warehouse reset-resources`

Restore project defaults using an administrator's access:write grant.

**Usage**

```text
mb warehouse reset-resources [OPTIONS]
```

**Options**

- `--expect-revision VALUE`: Revision from warehouse resources. Required.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb warehouse reset-resources --expect-revision 1 --dry-run --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

### `mb warehouse resources`

Read active warehouse limits and today's reserved usage as an administrator.

**Usage**

```text
mb warehouse resources [OPTIONS]
```

**Options**

- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb warehouse resources --json
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.

### `mb warehouse set-resources`

Apply a warehouse policy using an administrator's access:write grant.

**Usage**

```text
mb warehouse set-resources [OPTIONS]
```

**Options**

- `--from VALUE`: JSON containing the edited policy object. Required.
- `--expect-revision VALUE`: Revision from warehouse resources. Required.
- `--dry-run`: Check and show the change as a diff; write nothing. Default: `false`.
- `--url VALUE`: Deployment origin; overrides MB_URL and the saved login.
- `--json`: Print one JSON document to stdout and nothing else. Default: `false`.

**Example**

```bash
mb warehouse set-resources --from policy.json --expect-revision 0 --dry-run
```

**Refusal codes**

`remote.url`, `remote.network`, `remote.protocol`, `remote.redirect`, `remote.refused`, `remote.unauthenticated`, `remote.forbidden`, `remote.not_found`, `remote.rate_limited`, `remote.unavailable`, `auth.missing`, `auth.config`, `auth.storage`, `auth.expired`, `auth.denied`, `auth.timeout`, `auth.key`, `auth.write_uncertain`, `access.owner_cannot_query`, `access.person_required`, `access.admin_required`, `access.scope_required`, `access.stale_revision`, `access.assignment_exists`, `access.last_admin`, `access.self_suspend`, `access.sensitive_self`, `access.invitation_expired`, `access.target_unavailable`, `access.pause_not_found`, `access.impersonation_read_only`, `access.recovery_local_only`, `access.password_sign_in_off`, `access.password_no_assignment`, `access.password_other_provider`, `usage`.
