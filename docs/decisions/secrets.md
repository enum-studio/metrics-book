# Secrets at start

## Provision the env backup identity

`mb secrets provision` generates a missing backup age pair with the same helper
as `mb dev up`. Install age first. The external mode-0600 host file holds
`BACKUP_AGE_IDENTITY` for restore alone and `JOBS_BACKUP_AGE_RECIPIENT` for jobs,
mapped to `BACKUP_AGE_RECIPIENT` by the names-only override. Neither output nor
the override contains the identity. Dry runs list the names without generating
keys. Complete existing pairs are kept; incomplete pairs are refused before any
write. Restore both entries from secure storage before retrying. This prevents
provisioning from replacing the key that decrypts older backups. Sops and
Infisical backup identities remain operator-managed.

After provisioning creates the pair, copy `BACKUP_AGE_IDENTITY` from the host
file to an offline recovery store. Without that copy, offsite backups cannot be
decrypted.

## A short, plain password in a URL is hidden only inside its URL

A job redacts the password of a connection URL by itself, not only the whole
URL. A build record that holds a secret value is refused, so a password such as
`warehouse` would stop every build and, as `[redacted]` in place of each such
word, tell a reader what it is. A password under 12 characters with only
lowercase letters, digits and underscores is therefore hidden inside its URL
alone. This stops being right when a build record is no longer refused for
holding a secret value, or when the core refuses such passwords itself.

## The sops key mount ships in compose.yml

The core's `compose.yml` mounts each sops container's own age key, so the
operator writes no override by hand. api, jobs, serve_init and anfra each bind
the host path in their own variable (`API_AGE_KEY_FILE`, `JOBS_AGE_KEY_FILE`,
`SERVE_INIT_AGE_KEY_FILE`, `ANFRA_AGE_KEY_FILE`) read-only at
`/run/secrets/age.key`, where `with_secrets.sh` points sops. `mb secrets init`
prints the four lines for the host env file; `--json` gives each key's
`compose_variable`. This copies the infisical identity mount, described below
in "The identities".

- **Unset means `/dev/null`.** A project on env or infisical sets none of the
  four and still starts: the mount is an empty file the entrypoint never reads.
  A bind of a missing host path would stop `docker compose up`; a profile would
  need a second start command; a written override would be one more file to keep
  in step with the core.
- **One variable per container, never one shared file.** No service mounts
  another's key: the test refuses a bind, a `secrets` or `configs` file, a
  volume device and `volumes_from` in every shipped combination. Restore and
  the native services mount none (`stack/tests/age_key_mount_security_test.py`).
- **No project file.** The variables live in the host env file outside the
  project, so an existing project needs nothing new (rule 16).

Stops being right when a sops container is added or removed, or when keys move
off the VM's disk into something compose cannot bind, such as a TPM or a remote
key service.

## How the infisical entrypoint gets the folder

`stack/secrets/with_secrets.sh` signs in as the container's own machine identity,
reads its folder once with `infisical export --format=json`, and starts the
command with the values of the names the secrets manifest gives that container,
and nothing else the folder holds. It does not use `infisical run`: that hands
every key in the folder to its child, so a key such as `TMOUT`, `BASH_ENV` or
`LD_PRELOAD` would act on that child before anything filtered it.

- The export goes into a shell variable of the entrypoint and is parsed there
  (python3 in the jobs image, node in the api image, whichever the image has; a
  parse that fails stops the container, saying nothing of the input). No process
  other than the CLI sees the folder, and no environment holds a key from it
  until the final `exec env NAME=value ... command`.
- The names are in `/project/secret_names/<container>`, which `mb build` writes
  into the api and jobs images from the manifest (the core's `core.yml` and the
  project's `secrets.yml`, after `only_when`). The file is root's and mode 0644,
  so the container's user cannot widen it. A name starting `INFISICAL_`, and any
  name on the reserved list (`RESERVED_NAMES` in `secrets/manifest.py`, copied
  between two markers in the script, equal by a test), is dropped even if the
  file lists it. The manifest refuses a reserved name outright.
- Every Infisical call, the entrypoint's and `mb`'s, passes `--telemetry=false
  -l info` and runs with `INFISICAL_DISABLE_UPDATE_CHECK=true`, so the CLI asks
  nothing of any server but the one stack.yml names.
- The server loses `MIGRATOR_DATABASE_URL` after the migration
  (`exec env -u MIGRATOR_DATABASE_URL node dist/main.js`): the migrator owns every
  table, `audit_event` included, and only the migration needs it.

## The identities

`INFISICAL_UNIVERSAL_AUTH_CLIENT_ID` and `_SECRET` are in `core.yml` for api and
jobs only (`per_container`, `held_by: host`, `only_when: secrets.provider:
[infisical]`). The host mounts a file per container, two lines (client id,
client secret), mode 0400 and owned by the container's user, read-only at
`/run/secrets/infisical_identity`; compose names the host path in
`API_INFISICAL_IDENTITY_FILE` and `JOBS_INFISICAL_IDENTITY_FILE`. The entrypoint
reads it into the environment of the login call alone, so no value of an
identity is in compose.yml, `docker compose config`, `docker inspect` or any
container's environment.

`held_by: host` means `mb secrets set` refuses the name, `mb secrets list` shows
it as "on the VM", `mb secrets check` fails when a folder holds it, and the
names file never lists it. serve_init and anfra hold no identity: the host uses
`mb secrets start --container <container>` with theirs. The reviewed launcher
authenticates once, checks an exported snapshot and injects that same snapshot.
Its internal model needs no monitoring credentials. serve_init must finish
successfully on the selected jobs image before anfra starts.

## Where the identity is sent

`mb build` bakes `MB_SECRETS_PROVIDER` and the `MB_INFISICAL_*` settings from
`stack.yml` into the api and jobs images as `ENV` (and the provider into anfra's),
as it bakes the names file. Changing the server an identity is sent to is a
reviewed commit and a new image; no setting of what runs compose, and no key in a
folder, reaches it. The entrypoint also removes `INFISICAL_UNIVERSAL_AUTH_*` and
`INFISICAL_TOKEN` from its environment under every provider.

## Residuals of the infisical entrypoint

- **serve_init runs the jobs image, so under infisical it carries the CLI.** It
  has no identity, no route out, and an entrypoint that never calls the CLI. A
  fifth image to remove 160 MB from a container that cannot use it was not
  worth a second build path.
- **The entrypoint trusts the environment compose and the image give it.** That
  environment is a reviewed commit's; a folder writer cannot reach it.
- **Between login and `exec`, the token and the folder's values are in the
  entrypoint's memory and the export call's environment**, readable to the same
  user through `/proc` for the seconds that takes. Nothing of the container's
  runs yet. After the `exec` no parent process holds either.
- **The identity file stays mounted and readable to the container's user while
  it runs**, so a compromised api or jobs can sign in again as its own identity
  and read its own folder. That is the same trade as the mounted age key under
  sops. The entrypoint refuses a file group or others can read, as ssh does with
  a key. The identity's token TTL and Trusted IPs, set as `mb secrets init` says,
  bound what a stolen one is worth.
- **Checked against a live server** on 24 November 2026, Infisical CLI 0.43.128
  against a self-hosted Infisical server, in a throwaway project with one dummy secret.
  Only the JSON shape was printed, never a value. `infisical export
  --format=json` is a list of objects with string `key` and `value`, plus
  `_id`, `Etag`, `comment`, `secretPath`, `skipMultilineEncoding`, `tags`,
  `type` and `workspace`, which the launch ignores. An empty folder exports
  `[]`; the launch also accepts `null`. `secrets --output json` lists objects
  with `secretKey` and `secretValue` only: the value comes back with every
  listing, and `secret_keys` keeps the key and drops it; an empty folder lists
  `null`, which it reads as no names. `secrets get --plain`
  ends the value with exactly one newline, which `reveal` removes. A different
  shape in a later CLI still stops the container with a sentence rather than
  starting it with wrong values. The images pin CLI 0.44.9, so the export a
  container runs at launch was not itself checked live; check it there, and
  again when that pin changes.
- **Writing a folder is still as powerful as merging**, for the names the
  manifest gives: protect the environment with an approval policy, as
  `mb secrets init` says.

## Working with a secret alongside an agent

Each decision says when it stops being right.

- **`set` reads like `gh secret set`.** A terminal gets the prompt without
  echo. With no terminal, `set` reads stdin to its end and drops trailing `\r`
  and `\n` (gh does `TrimRight(body, "\r\n")`), so `gh auth token | mb secrets
  set NAME` and `mb secrets set NAME < key.json` both work. A file goes through
  `<`; there is no `--from-file`. The limit is 64 KiB for the value after the
  trailing break is trimmed: `set` reads 64 KiB plus 3 bytes, one more if that
  filled the buffer, and refuses while input remains, so nothing is cut short
  and a stream that never ends cannot fill memory. A value over the limit or an
  empty one is refused with nothing written. An agent gets a value it does not
  see by piping it from where it comes from (`op read`, `gh auth token`), or the
  person copies it and the agent runs `--from-clipboard`. The agent never
  `echo`es a value into `set`: a value it can type is one it has already seen,
  and the person sees the whole command at the approval prompt. That is
  guidance, not a guard: nothing in `set` can tell a piped value from a typed
  one. An entry page on 127.0.0.1 was built first and removed on 2026-10-27 for
  gh-style stdin. Stops being right when the agent tools approve a command's
  arguments less visibly than today, so the person no longer sees what is
  piped; or when a secret regularly exceeds 64 KiB.
- **`run` excludes the core's names.** The core's names (database logins,
  `AUTH_SECRET`, identities) can write to production, and rule 14 says no agent
  holds one. `run --only` takes names from the project's `secrets.yml` only: a
  source's credential, to check it while building the source. Stops being right
  when a core name has a read-only twin an agent may hold; that name would then
  be a project name.
- **`run` passes the command's exit code through**, as `env` and `uv run` do, so
  a wrapped test runner keeps its meaning. Refusals made before the command
  starts exit 1 or 2; `--json` has `refusals` for those and `exit_code` for the
  command. The child gets the names asked for, and `PATH`, `HOME` and `LANG` from
  the caller. Stops being right if a caller needs to tell the command's exit 2
  from mb's usage exit 2 without `--json`.
- **Hints show 4 characters.** A prefix of 8 characters or fewer that is
  lowercase words ending in `_` or `-`, the last 4 and the length: enough to
  match a vendor's dashboard. The prefix shows only while 16 or more
  characters stay hidden, so a short value never shows 12 of 16. Under 16
  characters only the length shows. A URL with a password shows with the
  password masked and the path left out, since a path can carry a secret
  (`/hooks/T0/B0/<token>`); a URL whose username is 16 characters or more
  (`https://ghp_...:x-oauth-basic@github.com`) takes the generic hint, so the
  username is not shown. Stops being right if a vendor's last 4 are not shown
  in its dashboard, or a credential gets short enough that 4 characters
  narrow a search.
- **The person's approval is the control for `set`, `copy`, `generate`, `run`,
  `remove` and `status`.** `Bash(mb *)` is allowed in a project, so each of these has an
  ask rule in the Claude Code settings (`Bash(mb secrets run*)` and the `uv run mb`
  form), a `prompt` rule in Codex's, and no allow rule in Cursor's, whose CLI
  asks for any shell command its allow list does not name. `remove` rewrites an
  encrypted file, and its `--dry-run` asks too, because the rules match the
  command's opening words. `status` changes nothing, and asks because it puts a
  deployment's secret names in front of the agent; `mb login --scopes` asks too.
  `run` can run any command, as the user, with the
  user's files readable: the exclusion of the
  core's names and the redaction catch a slip, not an attack. It runs with a
  fresh empty `HOME`, so it finds no age key under `~/.config` and no Infisical
  session under `~/.infisical` by default. `copy` refuses a core name unless a
  person is at a terminal. Stops being right when an agent tool offers a way
  to approve a command's arguments, or a sandbox that hides the user's files.
  An ask rule matches the text after `mb`, so no token may sit between `mb` and
  its command: `mb --json secrets run` is refused with `usage.root_option` and
  runs nothing (only `--help` and `--version` may come first; `mb --help --json`
  still lists the commands). The rules also carry a wildcard form
  (`Bash(*mb *secrets *run*)`) that catches `mb --json`, extra spaces, an
  environment prefix, `uv run --quiet`, a path to `mb` and `bash -c`, and
  `agent_settings_security_test.py` matches each of those typed lines against the
  rules, and Codex's through `codex execpolicy check`, rather than reading the
  rule strings. Codex splits a shell line into its plain commands
  and matches each, but a line with a redirection (`< key.json`, `<<<`, `>`,
  `2>&1`) reaches the rules whole as `<shell> -lc '<line>'`. Run against codex
  0.160.0 with a project that had no such rule, `/bin/zsh -lc 'mb secrets set X <
  key.json'` ran unasked. A rule on `bash`, `zsh` and `sh`, bare or by full path
  (`/bin/zsh`, `/usr/bin/bash`), with `-c`, `-lc`, `--login`, `-l`, `-ec`, `-xc`,
  `-ic` or `-cl`, and on `/usr/bin/env` before a shell, makes Codex ask for such
  lines; it also asks for `ls > out.txt`, which a prefix rule cannot tell apart.
  The `mb` rules also match `.venv/bin/mb`, `./.venv/bin/mb` and a call behind
  `exec`, `nohup`, `nice`, `command`, `time` or `xargs`. A rule cannot close
  `timeout N mb`, `xargs -n1 mb`, `python -c`, `node -e`, a script the agent
  writes, `uvx`, `sudo` or `uv run` with other flags; they are a residual in the
  threat model. Stops being right when Codex rules can match the script text.
- **`set` makes one write and no read.** The result has the new hint only. To
  tell a rotation, run `show` first and note the hint.
- **`generate` writes hexadecimal**, `generate: N` meaning N random bytes from
  the standard library's `secrets`. Only `AUTH_SECRET` is marked: `GATUS_TOKEN`
  must equal a value in Gatus's own config, outside the containers mb writes, and
  `PGPASSWORD` must equal the password inside a database URL.
- **Set dates.** Under sops, the date of the last commit that touched the name's
  line in the container's file; sops writes fresh ciphertext on every save, so
  the date can be later than the value's, never earlier, and is empty before the
  first commit. Under infisical and env `set_at` is `null` and `show` says so:
  the Infisical CLI's listing carries no date (checked 24 November 2026, CLI
  0.43.128). Stops being right when a CLI version lists one; then read it there.
- **The clipboard** is written by a child that reads the value on stdin; on macOS
  the entry carries `org.nspasteboard.ConcealedType`. A detached child compares
  the SHA-256 of the clipboard with the one it was given on stdin after 45
  seconds and clears it only on a match.

### Residuals

- An agent on the same machine could read the clipboard during the 45 seconds.
  The deny rules in the agent settings cover the common readers, not a program
  the agent writes.
- Redaction misses a value the command encodes (base64, hex, split across
  lines of its output) and a value under 4 characters.
- A value piped into `set` passes through the pipe's other end: the command that
  makes it, and the agent's own shell if it chooses to `echo` one. Guidance in
  the managed block and `docs/security/agents.md` says not to; the person's
  approval of the whole command is the check.
- A value is in `mb`'s memory, and on `run`, in the child's environment, readable
  by the same user through `/proc` or `ps eww` while it runs.
- The `run` child can read every file the user can, by absolute path: an empty
  `HOME` removes the default places only. The operator's age key and any
  Infisical session are readable by anything the agent starts as that user.

## A sync destination's secret names

A project secret named `DESTINATION__<destination>__<suffix>` passes the allow
list only while a sync in `syncs.yml` whose `destination.adapter` is registered
in `ADAPTERS` lists it under
`destination.secret_names`, and only with `used_by: [jobs]`. The suffix is one
of `SECRET_SUFFIXES` in `apps/cli/src/metrics_book/project/sync_adapters.py`
(`API_KEY` or `TOKEN`), the one credential an adapter's `auth_header` carries.
The allow list and the sync check both read that tuple and the
`SYNC_DESTINATION_NAME` pattern in `secrets/manifest.py`; there is no second
list. The destination token holds no double underscore and is never a
supported warehouse's name nor `CREDENTIALS`, dlt's section for destination
credentials, so a sync name cannot take the form
`DESTINATION__<warehouse>__CREDENTIALS__*`, and the sync check refuses a sync
that lists a warehouse credential. An undeclared name is refused with
`secrets.refused` and a suggestion to add the sync to `syncs.yml`. Removing the
sync makes the name refused again. An unregistered adapter is refused with
`sync.adapter_unregistered` on `destination.adapter`, naming the adapter.
Its suggestion is to use a registered adapter or remove the sync and its
destination entries from `secrets.yml`.
Stops being right when an approved adapter
takes a credential other than one header value: then the suffixes move onto
`AdapterDescriptor`, per adapter, and both readers take them from there.

## A setting lists its plain values

A pipeline's own setting, such as a mode or a date, has to be declared in
`secrets.yml` to reach the pipeline, and jobs treat every declared value as a
secret. A value that is part of a model's name then stopped a whole build: a
record that would hold a secret is refused, and the model's name held it.

`plain_values` on the entry lists the values that are no secret:

```yaml
- name: SOURCES__SHOP__MODE
  used_by: [jobs]
  description: Which orders to load
  required: true
  rotate_days: 365
  plain_values: [full, recent]
```

- **The list is of values, not a mark on the name.** Only a value equal to a
  listed one is left out of `secret_values` in the runner. A real key put in the
  same variable by mistake is not on the list, so jobs redact it and refuse it as
  before. The comparison is exact: another case or a space makes it a secret.
- **It belongs to one name.** The same text under another name stays a secret.
- **`SOURCES__` names only, and not with `hint` or `generate`**, which describe a
  secret. `mb check` refuses the rest as `secrets.refused` and never quotes a
  listed value, since someone may paste a key there.
- **A listed value is public**, because the file is in git. Leaving it out of the
  redaction tells nobody more than the file does.
- **Only the runner reads the list.** `mb secrets` and `mb check` go on treating
  the value as a secret in what they print, which costs nothing.

Stops being right when settings get a place of their own in the project, which
no secret shares.

## What a container reports of its own secrets

api and jobs each write a report on the secrets in their own environment to the
app database. The service below shows it to people. The design is
`docs/specs/2026-12-15-secrets-screen.md`; these are the choices behind the
code.

- **Each container reports on itself.** No container reads another's secrets
  and no provider is asked, so the boundary between api and jobs stays. The
  other containers have no login to the app database, so they do not report.
- **A hint is opt in.** `hint: last4` lets a report hold a value's last four
  characters. It is separate from the hint `mb secrets` prints, which reaches
  someone who holds the provider's credential. Without the line, or when a name
  or value fails a rule in `secrets/screen_hint.py`, there is none, and nothing
  says which rule failed.
- **Two implementations, one table of cases.** jobs runs Python and the api
  TypeScript. `secrets/screen_hint_cases.json` holds both to the same answers.
  A new rule gets its cases there first.
- **The api reads `catalog/secrets.json`.** `mb build` writes it from the
  manifest, with each secret's position, area and users. There is no list of
  names in TypeScript. jobs reads the manifest itself, which its image holds.
- **A position is part of the format.** It counts from 1 over the core's names
  that apply, then the project's, each in file order. The commit fixes it, so a
  later audit row can name a secret without its name.
- **A change mark, not a digest.** 16 bits of an HMAC under a key derived from
  a secret the container already has. It shows that a value changed and is
  useless without that key. When the key itself changes every mark does, so a
  date then says "may have been replaced" and not "was".
- **The database decides dates and shape.** `secret_report_write` is the only
  way in. Its constraints refuse a longer hint or a wrong name.
- **Keep statement logging off for this database.** A server with
  `log_statement = all` or a low `log_min_duration_statement` writes the
  report's parameters to its log: names, four-character hints and marks. The
  shipped Postgres sets neither. This matters on a managed server.
- **`description` and `how_to_get` go into the api image.** Write them for
  people to read, without account names or internal addresses.

### Who reads the reports

`apps/api/src/services/secrets.ts` serves two routes and two Ops checks. The
Secrets page in Settings uses both routes, and `mb secrets status` the names
alone.

- **The floor is in code, the levels in policy.** `secretsRefusal` refuses every
  caller but a person in their own browser session, and for the names that
  person's `mb` with `secrets:read`, whatever a policy says. Cerbos then decides
  the three levels (`docs/decisions/access.md`, "Who sees the stack's secrets").
- **`mb` gets a scope of its own, for an hour.** `mb login --scopes secrets:read`
  asks the person in the browser. The data login does not include it, so an agent
  with that login reads no secret name. Nor does `access:write`: changing who has
  access and reading which vendors a project uses are two decisions. The rules
  are in [Sign-in and sessions](auth.md#restricted-scopes).
- **`mb` never gets a hint.** `mb secrets show` gives the CLI's own to whoever
  holds the provider's credential. A hint from the deployment stays in the
  browser, where no agent reads it by default.
- **`mb secrets status` exits 0 whatever it finds**, and 1 only when refused. A
  report can be forged, so an exit code that followed it would let one stop or
  pass a script. `mb secrets check` reads the provider and fails on a missing
  secret.
- **The api's own catalog is the list.** A report adds state to a name in git and
  nothing else, so a forged one cannot add a name, and removing `hint: last4`
  hides the hint when the api is deployed.
- **The hints answer has a name for each secret the person may see hints of**,
  with an empty list where there is none to show. A screen can then tell "no hint
  for this secret" from "you may not see hints". The audit log gets a
  `list_secrets` row for those names and a `read_secret_hints` row for the secrets
  whose hints were sent.
- **A hint belongs to a container.** Where api and jobs hold different values, the
  answer has both hints, each with its container, in the order of the secret's
  `containers`. One hint for the name would hide that they differ. jobs' login can
  forge jobs' hint, never the api's.
- **A secret has the worst state a container gave it.** Missing in one of two
  containers is missing. A container that never reports leaves the state to the
  others, and a secret nobody reports is "not reported", never set or missing.
- **Due means 14 days or less to the date, or past it.** The section and the Ops
  check count the same rows with the same code.
- **The Ops checks never decide anything.** They carry the code `secret_report`,
  which `mb ops doctor` leaves out of its exit code, because a report can be
  forged. They do not pass while a report is missing, over 3 hours old or from
  another version.

Stops being right when api and jobs no longer share one Postgres, when a project
runs several jobs containers, since a report is keyed by container, or when a
provider gives a set date the entrypoint can read.
