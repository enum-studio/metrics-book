# The mb command line, built for agents

**Every `mb` command answers the same way: one result document, one exit-code
rule, no question asked.** An agent that has learned one command has learned
them all. The principle is in `docs/agents/agent-first.md`; this
file records how the commands keep it and what each choice costs.

Holds for every command except mb secrets set with a terminal attached, which
prompts without echo. Without a terminal, it accepts stdin.

## Exit codes

**0 is success, 1 is a refusal or a failed check, 2 is a command used wrongly.**
Wrongly means flags that cannot go together (`--staged` with `--all`), a
usage error from the parser, or no project or repository to run in. The split
tells an agent whether to change its input (2) or the project (1). It is the
`EXIT_CODES` line in `metrics_book/output/result.py`, which every command's
help ends with.

Stops being right when a third kind of outcome needs its own code, such as a
check that could not run at all (a missing tool, no Docker). Today that is a
refusal with exit 1 and its reason.

## One result shape

**A command builds a `Result` and calls `emit`; nothing else prints a result.**
Both live in `metrics_book/output/`. With `--json`, stdout holds exactly one
document and logs go to stderr:

- `command`: the command's name, such as `brand apply`.
- `ok`: true when there are no refusals.
- `changed`: the files the command wrote, or would write under `--dry-run`.
- `checks`: each check and the number it measured, passed or not.
- `refusals`: each refusal, with five fields that are always there: `code`,
  `field`, `value`, `rule` and `suggestion`.

A command may add keys of its own (`diff`, `dry_run`, `error`). A command raises a `RefusalError` where it finds the problem and
the `refusing` decorator answers it, so a refusal looks the same wherever it
starts. A read or write the operating system refuses becomes a refusal with
code `filesystem.error`, never a traceback.

`mb --help --json` prints every command, its flags, an example and the refusal
codes it can return, read from the command tree, so it cannot drift from the
code.

One command streams. `mb apps try <app> --queued --watch --json` prints the
same result document on one line for each send, `ok` false with its refusal
where the send is not done, and a refusal that ends the watch is one more such
line. `mb dev logs` returns the last lines in `log`.

Stops being right when another command's answer is a stream that one document
cannot hold. It needs the same line-by-line form with the same fields.

## Refusal codes are a published contract

**`docs/` carries the list of refusal codes, and the same page is the
changelog.** `apps/docs/src/content/docs/reference/cli/refusal-codes.md` has one
row per code in `metrics_book.output.codes`. An agent matches on a code, so a
rename or a removal breaks it. A code is never deleted from the page: its
status becomes `removed` or `renamed to <code>` and a line under Changes says
when.

`apps/cli/tests/agent_first/test_refusal_codes.py` guards it three ways:

- every code in `codes.py` is `current` on the page, and every other row has a
  Changes line;
- `released_codes.txt` is a committed, sorted snapshot of every code ever
  released, so deleting a code together with its table row still fails;
- no refusal is built with a code written out in place.

A new code joins the snapshot in the pull request that adds it: the test
refuses a current code the snapshot lacks.

Stops being right when the page and the snapshot are two lists to keep for an
agent to read. Then the snapshot is generated from the page.

## --dry-run runs the real code on a copy

**A command whose writing is done by code of its own (`mb init`,
`mb templates install` and `remove` and `copy`, `mb fmt`) runs that code on a
copy of the project and diffs the copy against the project.** The diff is what
the real run writes, because the same code wrote it, and the project is not
touched (`metrics_book/output/dry_run.py`). The copy leaves out `.git`,
`node_modules`, `.venv`, caches and `.metrics_book/state`, which holds the dev
passwords. `mb brand` builds its change in memory and writes nothing under
`--dry-run`; `mb skills sync --update` writes nothing without `--yes` and
`--expect`, so `--dry-run` with it is refused.

**Prettier is the exception.** It runs through pnpm, which may reinstall
`node_modules` in a copy. So under `mb fmt --dry-run` prettier runs with
`--list-different` on the real tree. It writes nothing, and the files it would
change are findings and entries in `changed`, with no diff.

Stops being right when prettier gets a diff mode or a way to run on a copy
without installing, or when a copy of a project costs more than the command it
previews.

## typer is pinned exactly

**`typer==0.27.3`, not a range.** `metrics_book/cli.py` reads usage errors from
the Click that typer bundles: `from typer._click.exceptions import
ClickException, UsageError`. That module is private, so any release may move
it. `tests/agent_first/test_typer_internals.py` imports the same names and
checks `UsageError.exit_code == 2`, so a bump fails there first and says where
to look.

Stops being right when typer publishes those exceptions, or when mb stops
needing them.

## Children get no stdin

**Every child process `mb` starts has `stdin=subprocess.DEVNULL`.** A tool that
waits for input (a git or docker prompt, a formatter asking to continue) then
reads end of file and fails at once instead of hanging an agent for ever. It
holds for the checks, `mb init`, `mb dev`, the dbt harness, the anfra checks
and the secrets keys. `test_children_get_no_stdin.py` runs a child that waits
on an open pipe and expects it to fail, and another test fails when a
`subprocess` call in the source names no stdin.

Stops being right when a command must pass input to a child. It then writes the
input itself and names the exception in that test.

## A usage error under --json is a refusal

**With `--json`, a mistake in the command line is a refusal document with code
`usage`, and exit 2.** Without it, Click's own text. The document names the
flag or argument in `field`, carries Click's message as the `rule`, and
suggests `<command> --help`. `AgentGroup.main` in `cli.py` turns the parse error
into it, so an agent that mistypes a flag reads the same shape it reads for
any other failure. `test_usage_errors.py` covers an unknown option, a missing
argument, a bad value and an unknown flag on `mb` itself.

Stops being right when typer stops raising a `UsageError` for these cases.

## Help topics follow gh help

**Guidance that is not a command is a help topic, read with `mb help <topic>`,
as `gh help environment` and `gh help formatting` are.** A topic is one
Markdown file in `metrics_book/help_topics/`, named for the topic, whose first
line is its title. `mb help` lists them, `mb --help` names them under the
commands, and `--json` gives `{topic, title, body, links}`, where `links` are
the `[label](https://...)` links in the body, written once. An unknown topic is
the refusal `usage.unknown_help_topic`, exit 2, with the topics in the
suggestion. The first topic is `reports`. No second mechanism: not a
`--guide` flag on each command, and not text kept in the docs only, since an
agent looks in the CLI's help first.

The cost is that a topic is prose the checks cannot run. Only what a test can
read is tested: the topic list against the folder and the docs page, and the
`reports` topic's claims about the template's reports against those reports.

Stops being right when a topic needs to differ per project (it would need the
project's files, so it becomes a command), or when the topics outgrow a flat
list and need groups.

## Phase 6 remote choices

**Choose an origin before credentials.** Leaf `--url` overrides `MB_URL`, then
the saved active origin. Nothing discovers a deployment from project content.
Like gh's host-bound token flow, environment credentials require `MB_URL` and
may only go to that normalized origin. Precedence is `MB_API_KEY`, then
`MB_CLIENT_ID` with `MB_PRIVATE_KEY_FILE`, then the per-origin device login.
An invalid higher source refuses without fallback. Stops being right when a
reviewed multi-deployment workflow needs explicit named profiles.

**Copy gh auth and wrangler's device workflow.** `mb login` and `mb auth login`
announce a code and verified bare `/device` URL; `--web` opens it without a
local listener. Status verifies online and emits metadata. Local logout deletes
only the saved login, not environment credentials or the server grant. Tokens
end with the approving browser session, which can predate CLI login; there is
no promise of 24 hours from CLI login. Stops being right when server-side
revocation is deliberately added to logout with a distinct contract.

**Ship schema-checked raw JSON wire types from packaged OpenAPI.**
`remote/contracts.py` reads the compact packaged contract, validates requests
and answers, and preserves decimal strings and upstream field names. Modules
in `commands/` define exactly one of `app` or `command`; shared helpers live
outside that discovery folder. Stops being right when code generation offers
useful static types without a second hand-maintained schema or lossy conversion.

**Store device tokens and private material only in explicit local exceptions.**
Device tokens live at `~/.config/mb/credentials.json`, mode 0600 under 0700,
with no-follow ownership checks and locked atomic rotation. The two exceptions
to environment-only secret delivery are the device store and caller-local
private files (private JWKs and one-time API-key output). `MB_PRIVATE_KEY_FILE`
names an absolute external owned 0400/0600 private JWK; keygen creates one before
uploading only the public half. The device store is the spec's CLI token-at-rest
exception. Server digest/public-key storage rules remain unchanged, including
the separate Better Auth session decision in `auth.md`.
Stops being right when a portable OS credential store can preserve agent use,
per-origin isolation and safe concurrent rotation.

**Only explicit `mb auth token` prints a token.** A person may pipe it to a
trusted consumer. Agents work with injected environments and names and never
read real keys, token files or token output. API-key create writes its one-time
value only to an exclusive private external output file. File modes protect
other users, not processes running as the same user. Stops being right when a
reviewed credential handoff replaces token output entirely.

**No implicit retries, and dry-run checks no server authorization.**
Changing remote commands return a redacted metadata diff with `dry_run: true`
and `authorization_checked: false`, without HTTP, refresh or writes. Query POST
is a read. HTTP and disk cannot commit together: keygen keeps a private file
after an uncertain remote outcome; failed API-key persistence attempts one
compensating revoke without refreshing, retaining a nonempty partial file when
revocation is uncertain. Inspect and explicitly revoke leftovers before creating
another credential. An ambiguous refresh attempts local login deletion; disk
failure can leave stale state. Replies 429/503 and definitely-unsent failures
retain the login. Stops being right when
server idempotency keys can prove a mutation's outcome across network failure.

## Manage people's access as the signed-in person

`mb access` reads people, assignments, invitations and conditional address
matches. Writes apply directly through the same service as the Access page and require
`mb login --scopes access:write --url <origin>`. That fixed mb-cli device grant
lasts at most one hour, has no refresh and is stored separately in the protected
origin-bound `access-write.json`. It neither replaces nor upgrades the read login.
Read and ops grants cannot change access. Missing or expired scope returns
`access.scope_required` with the selected origin's login suggestion.

`mb secrets status` follows the same pattern with a scope of its own:
`mb login --scopes secrets:read`, kept in `secrets-read.json`, and
`secrets.scope_required` without it
([Restricted scopes](auth.md#restricted-scopes)).

Creates refuse duplicates; edits and revokes take an explicit revision.
Revoke and suspend repeat safely. Dry-run produces a local metadata diff
without HTTP, credential refresh or authorization. After an uncertain write,
inspect state and audit; never retry automatically. Bootstrap and recover-admin
are explicit local operator commands, not remote recovery endpoints.
Agents do not run access-changing commands unless a person tells them to.
The API cannot distinguish a person from a process using that person's write
grant; audit attributes both to the person as `cli`. Browser impersonation
adds no CLI command. Revisit when that accepted shared-grant risk changes.

## Read stored results through the CLI

`mb query` returns the first page and accepts `--page-size`, `--sort` and
`--csv PATH`. `mb query-results show ID --cursor CURSOR --page-size 100
--sort amount:desc` reads another stored page; `mb query-results csv ID
--output result.csv` downloads the entire run without rerunning anfra.
An agent inspects the first page, then works from a CSV when it needs every row.
The CLI strips `csv_url` from output and downloads by result id with its own
credential. Hosted MCP agents use the bearer link because they hold no API
credential. Stops being right when a reviewed client workflow needs explicit
link handoff, with its exposure and revocation made clear.

CSV uses the one origin-bound transport, streams at most 512 MiB within a
60 s budget, and publishes a 0600 file only after the complete download.
Existing paths refuse; failed downloads remove the temporary file. A failed
`mb query --csv` returns `result_id` so the download can be retried with
`mb query-results csv`, without repeating the query. Output paths are the
caller's choice and CSV rows must stay out of git. Stops being right when
measured exports require a resumable or longer-lived download contract.

## Verify deployment without a write credential

**`mb verify-baseline` captures authorized metrics before merge; `mb verify`
checks the deployed SHA, doctor evidence, budgets and closed months afterwards.**
Both use GET requests through `ApiClient.call` with `MB_API_KEY`, bound to
`MB_URL`. They refuse roles outside ops_reader, viewer and domain viewers.
A person declares `agent_readonly` and reviews custom policy grants.
The baseline is a private ignored file for the same origin, account and roles.
It covers up to twelve closed months; unanswered metrics fail and exclusions
are reported. `expected_changes` permits only the named metrics to move.
`--first-deploy` requires no previous deployment evidence.
`--without-host-inventory` excludes unmeasured inventory, never measured failures.
The reviewer checks the reported SHA and PR-body digest against the merge and
saved body: the command cannot bind that file to the pull request.
Failures suggest a person's rollback; neither command queues a job or rolls back.

Stops being right when verification needs a new production write path.
