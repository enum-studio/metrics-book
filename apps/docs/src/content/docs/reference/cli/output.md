---
title: Output
description: The one JSON document every mb command prints with --json, its fields, the exit codes and how --dry-run works.
---

With `--json`, every `mb` command prints one JSON document to stdout and nothing
else. Logs go to stderr. The document has the same shape for every command, and
for success, refusal and misuse alike, so a script reads `ok` and the exit code
and knows where it stands.

## An example

A refusal from `examples/ecommerce/`, captured by running
`mb brand name "Northwind Outdoor Group Sales and Margin Book" --dry-run --json`.
The name is 45 characters and the limit is 40. The exit code is 1.

```json
{
  "command": "brand name",
  "ok": false,
  "changed": [],
  "checks": [
    {
      "code": "name_length",
      "field": "brand.name",
      "value": "45 characters",
      "rule": "1 to 40 characters",
      "passed": false,
      "suggestion": "Northwind Outdoor Group Sales and Margin"
    },
    {
      "code": "name_control_character",
      "field": "brand.name",
      "value": "none",
      "rule": "no control characters",
      "passed": true,
      "suggestion": null
    }
  ],
  "refusals": [
    {
      "code": "name_length",
      "field": "brand.name",
      "value": "45 characters",
      "rule": "1 to 40 characters",
      "suggestion": "Northwind Outdoor Group Sales and Margin"
    }
  ],
  "dry_run": true,
  "diff": ""
}
```

The `suggestion` is a value that would pass. An agent can run the command again
with it.

## Fields of the document

| Field | Type | Meaning |
|---|---|---|
| `command` | string | The command that ran, as in `brand name` or `templates install`. A usage error at the top level has `mb`. |
| `ok` | boolean | `true` when `refusals` is empty. |
| `changed` | list of strings | The files the command wrote, relative to the project and with forward slashes. With `--dry-run`, the files it would write. Empty when the command refused. |
| `checks` | list of checks | Every check the command ran, passed or not, each with the value it measured. Empty when the command stopped before it could check anything. |
| `refusals` | list of refusals | Why the command refused. Empty when `ok` is `true`. |
| `dry_run` | boolean | Whether this was a `--dry-run`. Present on the commands that take `--dry-run`. |
| `diff` | string | The change as a unified diff, one section per file. Empty when the command refused. |
| `error` | string | One sentence that says what stopped the command. Present when the command stopped on a single problem, such as a usage error, no project found, or a file the system refused to read or write. |

A command can add fields of its own after these. `mb dev logs` adds `service` and
`log`, `mb templates list` adds `templates`, and `mb secrets run` adds
`exit_code`. Run the command with `--json` to see them. The fields above are the
same everywhere.

### A check

A check is one rule and the number it measured. It is listed whether it passed or
not, so an agent sees how close a passing value came to the limit.

| Field | Type | Meaning |
|---|---|---|
| `code` | string | The refusal code the check would raise. |
| `field` | string | What was checked, such as `brand.name`. |
| `value` | string, number or `null` | What was measured, such as `45 characters`. |
| `rule` | string | The rule the value is held to, such as `1 to 40 characters`. |
| `passed` | boolean | Whether the value met the rule. |
| `suggestion` | string or `null` | A value that would pass, or `null` when there is none. |

### A refusal

A refusal is a failed check, or a problem found before any check ran. It has the
same fields as a check, without `passed`.

| Field | Type | Meaning |
|---|---|---|
| `code` | string | A stable code to match on. The list is on [the refusal codes page](/docs/reference/cli/refusal-codes/). |
| `field` | string | What was wrong: a setting, a flag, an argument or a path. Empty when no single field is to blame. |
| `value` | string, number or `null` | What was found. |
| `rule` | string | What the value had to satisfy. |
| `suggestion` | string or `null` | What to do, or a value that would pass. `null` when there is none. |

Match on `code`. The `rule` and `suggestion` are written for a reader and their
wording can change.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Done. `ok` is `true`. |
| 1 | Refused, or a check failed. `ok` is `false`. |
| 2 | Used wrongly: flags that conflict, a missing argument, an unknown option, or no project or repository to run in. `ok` is `false`. |

Every command prints `ok` and exits 0 or non-zero to match, so either can be
trusted. `mb secrets run` is the one exception: it exits with the exit code of
the command it ran, and puts that code in `exit_code`.

## Dry runs

A command that changes files takes `--dry-run`. It runs every check, shows the
change in `diff`, lists the files it would write in `changed`, and writes
nothing.

- The `brand` commands work out the new files in memory and check that every
  path may be written.
- `init`, `fmt`, `skills sync` and the `templates` commands run the real change
  on a copy of the project in a temporary folder, then diff the copy against the
  project. The diff is what the real run writes, because the same code wrote it.
  The copy leaves out `.git`, `node_modules`, `.venv`, caches and
  `.metrics_book/state`, so none of those appear in a diff.

A refusal under `--dry-run` is the same refusal the real run would give, with the
same code and exit code 1.

A successful dry run of `mb brand name "Northwind Sales"` from the same project
prints `ok: true`, `changed: ["stack.yml"]`, `dry_run: true` and this diff:

```diff
--- stack.yml
+++ stack.yml
@@ -18,3 +18,6 @@
   model: text-embedding-3-large
 checks:
   off: []
+
+brand:
+  name: Northwind Sales
```

## All or none

A change that touches several files is checked as a whole before the first file
is written. If any check refuses, nothing is written and `changed` is empty.
`mb brand apply` is the clearest case: it sets the logo, mark, colours and
settings from one document, and either all of it lands or none of it does. Each
file is written to a new file in the same folder and then renamed over the old
one, so a reader never sees half a file.

## Without `--json`

- A command that succeeds prints a short text to stdout and nothing to stderr.
- A command that refuses prints one sentence per refusal to stderr, in the form
  `field: value breaks rule (code); suggestion`, and nothing to stdout.

## Usage errors

A usage error is a refusal like any other. With `--json`, stdout holds one
document, the exit code is 2, and the single refusal has the code `usage`:

```json
{
  "command": "brand name",
  "ok": false,
  "changed": [],
  "checks": [],
  "refusals": [
    {
      "code": "usage",
      "field": "value",
      "value": null,
      "rule": "Missing argument 'value'.",
      "suggestion": "mb brand name --help"
    }
  ],
  "error": "Missing argument 'value'."
}
```

`field` names the argument or option at fault, `rule` is the parser's message,
and `suggestion` is the help command for that command. A mistake before any
command is named, such as an unknown top-level option, has `command` set to `mb`.

Without `--json`, a usage error is the parser's own text on stderr, stdout is
empty, and the exit code is still 2.

A command run outside a project gives the same shape with the code
`project.unusable` and exit code 2. Outside a repository, `check`, `fmt` and
`skills sync` give `repository.not_found` and exit code 2.

## Remote results and dry-run

Remote leaves use the same `Result`, `emit` and `refusing` contract. Successful
payloads stay under `data`, with the wire's field names and decimal strings.
`http_status` and sanitized `api_error` describe remote refusals without adding
fields to the five-field refusal itself. Ordinary read leaves keep the optional
safe HTTP correlation id under `request_id`. Ops job leaves call that field
`http_request_id` and keep the worker's request id under `job_request_id`, including
`--wait 0` and polling failures. The wire's `data.request_id` is also the job id.
Enqueue prints the accepted job id and deployment to stderr before polling, while
JSON stdout remains one Result. Inspect the job id on the returned `origin`;
the HTTP correlation id cannot identify a job.
Untrusted text previews are escaped and bounded. Report HTML and returned links
are inert; the CLI never fetches a server-selected link.

Changing remote commands preview only redacted metadata in a unified `diff`.
They return `dry_run: true` and `authorization_checked: false`. They make no
HTTP request, refresh, credential write or remote mutation. `mb ops refresh
--dry-run` alone makes one read, to show what a start would need confirmed. The
preview cannot promise the server will authorize the change. A query POST is an ordinary read.

An ops write approval requires a saved read login, even for its offline preview.
`mb login --scopes ops:write --url <origin>` stores a separate, non-refreshable
grant in `~/.config/mb/ops-write.json`, mode 0600, for at most one hour. Rollback
and `mb ops refresh` spend the local grant before their POST and return it only after a definite
refusal: a 4xx other than 401, or a transport failure known not to have reached the
server. An uncertain outcome or interruption costs another device approval.
Other enqueue jobs retain the grant until expiry; an enqueue 401 removes a
rejected grant. `mb logout` removes both local stores, including a corrupt write
grant. It does not revoke a token already copied by another process.

`ops.write_uncertain` forbids resubmitting, even after a 404. Inspection suggestions
retain `--url`. If no job id arrived, an administrator uses `mb ops audit --from
<post_started_at> --limit 20 --json --url <origin>` and takes the row's `resource_id`
to `mb ops request <id> --watch --json --url <origin>`. A person with `ops_reader`
asks an administrator for that audit lookup, because `ops_reader` cannot read
audit.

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

`auth.write_uncertain` means a remote credential mutation may have completed.
Inspect the selected deployment's connections and explicitly revoke leftovers;
never retry creation automatically. Local disk and remote HTTP are not one
transaction. API-key creation's one-time material goes only to its private output
file. Only an explicit `mb auth token` may print a token, for a person's deliberate
pipe; agents use environment injection and secret names.
