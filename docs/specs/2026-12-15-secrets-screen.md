# Secrets in Settings, 15 December 2026

Status: approved by a maintainer on 15 December 2026, with the three
recommendations at the end: no reveal, hints only where `secrets.yml` opts a
secret in, and no setting of values from the browser yet. It is built in the
order under "Build order". An independent security review read this text three
times. Its findings, four of them High, are fixed here.

## The goal

A stack uses dozens of secrets: source tokens, database logins, sign-in
clients, alert passwords. Today only someone with a checkout and the
provider's credentials can answer "is the Shopify token set, what uses it, and
when do we have to replace it?", with `mb secrets`. A Secrets page in Settings
answers it for the people a project chooses, at three levels:

| Level | The person sees |
|---|---|
| **Open** | That the section exists, how many secrets are set, missing or due for rotation, and when each container last reported. No name. |
| **Names** | Also each name: its description, what uses it, required or not, set or missing, age and rotation. |
| **Hints** | Also the last four characters of the values that may show them. |

No level shows a value. There is no reveal (S10).

**Worked example.** A marketing lead holds Names for pipeline secrets only.
They open Settings, Secrets and read that
`SOURCES__SHOPIFY__ACCESS_TOKEN` is set, is used by the pipeline `shopify`, and
was due for rotation on 2 December. They see no row for the database logins,
only "31 more secrets you may not see". An admin sees the same row with `…k3P9`
and matches it to the token list in Shopify's own admin.

## What exists today

- **Names are in git.** The core's are in `core.yml`, a project's in
  `secrets.yml`, with `used_by` (containers), `description`, `required`,
  `rotate_days` and `how_to_get`.
- **Values reach each container at start**, from `env`, `sops` or `infisical`,
  through `stack/secrets/with_secrets.sh`. After that they are in the
  container's environment, whichever provider they came from.
- **The api holds its own secrets only.** It has no route to the jobs' ones
  (`docs/security/threat_model.md`, B2 and B4), and can send what it reads to
  any internet host. This design keeps that.
- **The CLI has a hint** (`secrets/hint.py`): a public prefix, the last four
  characters and the length, or a URL with its password masked.
- **No provider gives a set date everywhere.** sops has the line's last commit.
  Infisical's CLI and the host file have none (`docs/decisions/secrets.md`).
- **Only api and jobs run our code with a login to the app database and their
  full set of secrets.** serve_init and anfra have no such login. restore uses
  the jobs' login. The monitors and Postgres are upstream images.

## Decisions

### S1. Each container reports on itself, and only hints leave it

api and jobs each work out a report about the secrets in their own
environment, and write it to the app database. The api reads the reports. No
container reads another's secrets, and no provider is ever asked.

```
jobs: environment -> report (in memory) -> secret_report_write() -> Postgres
api:  environment -> report (in memory) -> secret_report_write() -> Postgres
                                           api reads: name, state, dates, hint
```

For each name the manifest gives the container, the report holds:

| Field | Meaning |
|---|---|
| `name` | The secret's name. |
| `state` | `set`, or `missing` when the variable is absent or empty. |
| `hint` | Four characters, or none (S3). |
| `change_mark` | Four hex digits that tell whether the value changed (S4). Never read by the api. |

It also holds the project commit the container runs. Nothing else: no length,
no reason a hint was left out, no format check result. Each would say something
about the value. The names come from the manifest's `environment_names()`, which
leaves out what only the host holds.

**Where jobs does it.** The supervisor (`mbr worker --with-scheduler`) is the
one process with the container's full environment. It runs core code only.
Project code runs in the lanes it starts later. It builds the report before it
starts a lane. A daemon thread then holds the finished report and one login,
its own `DATABASE_URL`, and no other value. It sends the report at once, again
every 30 seconds until it is stored, then every hour. After an upgrade the
first tries can come before the api has run its migration; the next ones
succeed. Connecting and sending each have a short timeout, and the thread never
holds up a lane or a shutdown. A failure logs `secrets.report_unavailable` and
the error's class, no name and no driver text.

**Where the api does it.** In the server process after start, the same way, with
a TypeScript twin of the hint rules. `MIGRATOR_DATABASE_URL` is gone from that
process; it is reported as set, because the container stops before the server
when the migration has no login. With no value to compare, it has no date.

Both implementations run the same table of made-up values and expected hints
(`apps/cli/src/metrics_book/secrets/screen_hint_cases.json`), so they cannot
drift apart. The api reads its names, and which may show a hint, from
`catalog/secrets.json` (S5), never from a list of its own. If that file is
missing or unreadable it sends no report. Both match the whole value: a trailing
newline fails in each, though Python's `$` would allow it.

**The same under every provider.** The report reads the environment after the
entrypoint has filled it:

| Provider | What the report sees | When the provider fails |
|---|---|---|
| `env` | What the host file and the compose override gave the container, which `mb secrets check` on a laptop cannot see. | A name missing from the override is reported missing. |
| `sops` | The decrypted file of that container. | The container does not start, so its last report goes stale. |
| `infisical` | The names the entrypoint kept from the container's own folder. | Same as sops. |

A value changed in the provider shows after the container restarts. That is
correct: until then the container runs with the old one.

### S2. The containers that cannot report

`anfra`, `serve_init`, `restore`, the monitors, `postgres` and
`restore_sandbox` do not report in the first version. Giving one of them a
login to the app database, or a route to it, to fill in a status page would
widen a boundary for little.

- A secret only they use shows **Not reported**, and its panel explains:
  "alertmanager does not report. Ask whoever runs the server."
- A secret api or jobs also use shows what those two report, and names the
  containers that did not.
- A secret marked `held_by: host` shows **Held on the server**.

Not reported is never counted as set or as missing.

### S3. What a hint may show

**The last four characters, or nothing.** No prefix, no length, no masked URL.
That is narrower than the CLI's hint on purpose: `mb secrets show` runs with
the provider's own credential, whose holder can read the value anyway. This
page reaches people who cannot.

A hint is decided in the container that holds the value, so no policy can widen
it. **All** of these must hold.

*Someone opted the name in, through review:*

- **A project name** shows a hint only when its `secrets.yml` entry says
  `hint: last4`. Without it the page says "No hint". Whoever adds a source
  knows whether the value is a token the vendor generated; a list of forbidden
  words does not. The docs and the project's `AGENTS.md` tell an agent to add
  the line for a vendor's token and never for a value a person chose.
- **A core name** shows one only when `core.yml` says the same. These do:
  `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GITHUB_REVIEW_TOKEN`,
  `GOOGLE_CLIENT_SECRET` and `MICROSOFT_CLIENT_SECRET`. The vendor generates
  each one and lists its last characters. Every other core name never does:
  the database logins and passwords, `AUTH_SECRET`, the backup identity, the
  masking and pseudonymizing keys, the signing JWK, the warehouse credentials,
  the monitoring passwords and tokens, the Infisical identity, and
  `OIDC_CLIENT_SECRET`, which a self-hosted provider lets a person choose.

*The name does not say it is a password.* `mb check` refuses `hint: last4`, and
the reporter ignores it, on these. The rule reads everything after the package,
sync or connection name, so a pipeline called `pinterest` is not caught by
`PIN`. A name without `__` is read whole:

- it contains `PASSW`, `PASSC`, `PASSP`, `PWD`, `PRIVATE`, `CRED` or `DSN`;
- or one of its parts between underscores, without trailing digits, is `PASS`,
  `DBPASS`, `USERPASS`, `PW`, `PIN`, `PINCODE`, `AUTH` (unless `TOKEN`
  follows), `BASICAUTH`, `URL`, `URI`, `JSON`, `PEM`, `CERT`, `CONN`, `CONNSTR`,
  `CONNECTION`, `WEBHOOK`, `USER`, `USERNAME`, `LOGIN` or `EMAIL`;
- or the name is a `DESTINATION__<warehouse>__CREDENTIALS__*` one.

*The value looks like a generated token:*

- at least 24 characters, so 20 or more stay hidden;
- only `A-Z a-z 0-9 _ - . ~ + / =`: no space, quote, `@`, `:`, `;`, brace or
  line break. A URL with a scheme, a connection string, JSON and a PEM key all
  fail here;
- at least 10 different characters, and both a letter and a digit;
- its last 8 characters are all letters and digits, and not all digits, so
  `merchant-0001-4821` and `Sommer-Kampagne-Shop-2026` show nothing;
- it does not decode from base64 to printable text (ASCII 32 to 126, line breaks
  at the end ignored), as `user:password` in a basic auth header does. The test
  runs on the whole value and on each part between dots that has at least 12
  characters. In a JWT, which is three parts whose first two each decode to a
  JSON object, it runs on the third part alone. It takes both base64 alphabets
  and missing padding, and refuses any other character, so Python and Node
  agree.

A JWT passes, and shows the end of its signature. Anything that fails shows
**No hint**, with the same words whatever the reason. The report does not say
which rule failed, because "too short" or "not random" would be the more useful
half of a guess. About one generated token in five that uses `-` and `_` has
one near its end and shows no hint either. That is the price of the fourth
rule.

**Withdrawing a hint works at once.** `catalog/secrets.json` carries whether the
name may show one, and the api drops any hint its own catalog does not allow.
It also sends no hints from a report that is over 3 hours old or from another
commit. So adding `hint: none`, or removing `hint: last4`, hides the hint when
the api is deployed, even if jobs does not start.

**What this leaves.** Someone can opt in a name whose value a person made up,
and the value can still look generated. Then four of its characters show, and
fewer than 20 characters' worth of guessing may be left. Review of
`secrets.yml`, which already needs a code owner, is the control. Two values can
share their last four characters, so equal hints do not prove equal values.

### S4. Age and rotation

A set date comes from no provider under `env` or `infisical`, so the reports
give one: `since` is when a report first carried this value.

**The change mark.** To notice a change without keeping the value, the
container computes HMAC-SHA256 over the name and the value and keeps only the
first 16 bits. The key is derived by HKDF, under the label
"metrics-book secrets change mark", from a secret the container already has:
`AUTH_SECRET` for api, `DATABASE_URL` for jobs. The name and the value are kept
apart in the input by the name's length. A mark:

- is useless without that key, which the database does not hold. The one
  exception is the key's own mark, which is also the report's key mark: someone
  who guesses the whole `DATABASE_URL` or `AUTH_SECRET` can test the guess
  against 16 bits. Both are long random values by default;
- narrows a guess by at most 16 bits even with the key. That is for each mark:
  one password used under three names gives three, and so does each key change
  that someone keeps a copy of;
- misses one change in 65,536.

**When the key itself changes**, every mark changes, which says nothing about
the other values. The report carries a mark of the key too. When that differs:

- the key's own name (`AUTH_SECRET`, or jobs' `DATABASE_URL`) gets `since` = now,
  because it did change;
- a name whose old and new reports both have a hint, and they differ, gets it
  too;
- every other name keeps `since` and gets `maybe_since` = now, shown as "may have
  been replaced on 3 December". The next change that is seen clears it.

A name that goes missing and comes back with the same mark keeps its `since`.
When the key changes, a missing name's mark is cleared; if it comes back with no
mark to compare, it keeps `since` and gets `maybe_since` = now. A name never
seen set has no mark and no date until it is. A date here is evidence, not
proof: it can be wrong in either direction after a key change or a forged report
(below).

**What the page says:**

| Case | Text |
|---|---|
| A change was seen | Set on "3 December 2026", Replace by "1 June 2027" |
| The first report already had this value | Set on "First seen 3 December 2026", and behind its (?) "The first report already had this value, so it may be older." |
| The key changed since | the same (?) adds "It may have been replaced on 10 December 2026." |
| Due in 14 days or less | Replace by "24 December 2026" in the warning colour |
| Past due | Replace by "12 days overdue" in the warning colour |
| `missing` or not reported | No age and no date. |

The date is `since` plus the manifest's `rotate_days`. Where api and jobs both
hold a name, the list shows the first day to come and the secret's panel gives
each its own line if they differ. The column's (?) says that a date counted from
a first sight may come sooner. `AUTH_SECRET` and the other
core names get ages too: an age is not a hint.

### S5. What uses it

`mb build` writes `catalog/secrets.json` into the api image, from the same
manifest that decides the containers' names, after `only_when`. It holds names
and git metadata, never a value. For each secret: `name`, `description`,
`how_to_get`, `required`, `rotate_days`, `containers`, `held_by`, `hint_allowed`,
`origin` (`core` or `project`), `area`, and `used_by`, a list worked out from the
project's files. A name takes the first row that fits:

| Name | `area` | `used_by` |
|---|---|---|
| `DESTINATION__<warehouse>__CREDENTIALS__*` | `warehouse` | every pipeline |
| `SOURCES__<NAME>__*` | `pipelines` | the package `pipelines/<name>`, the only load child that receives it. The project's own `jobs/*.py` can read it too. |
| in a sync's `destination.secret_names` | `syncs` | each sync |
| in a connection's `secret_names` | `connections` | the connection |
| `DBT_ENV_SECRET_*` | `dbt` | dbt models |
| in `NOTIFICATION_SECRET_NAMES` | `notifications` | the channel |
| a core name | its `area` in `core.yml`: `sign_in`, `search`, `warehouse`, `app_database` (sessions and the report signing key too), `monitoring`, `delivery`, `backups` or `provider` (the Infisical identity) | the containers |

A project name nothing uses shows "Nothing uses this", which is how a leftover
is found. The page groups by area, project areas first.

**Names includes what a secret is used for.** Someone with Names reads the names
of the pipelines, syncs and connections beside the secrets they may list, and
the `description` and `how_to_get` text, even for a sync they could not open
elsewhere. The level is defined that way. Both texts are shown as plain text,
a part in backticks as code, a command among them with a button to copy it;
only an `https:` address in `how_to_get` becomes a link, and the schema's help and the docs tell
authors that people will read them.

**One source for Settings and Ops.** The Ops health checks "Secret manifest" and
"Secret rotation" cannot measure anything today, because the api knows neither
the names nor a date. The service behind this page gives them its `summary`: how
many required secrets are missing, how many are due and when each container
reported. Both pages then count with the same code over the same rows. Ops shows
counts and report times only, and says when a report is missing or stale instead
of passing. The doctor's present items per secret, which carry names, and its
read of `secrets.yml` are removed.

It stays a display, because a report can be forged (see "What an attacker
gains"). Both checks carry the code `secret_report`. `mb ops doctor` prints them
but leaves them out of its exit code, `--strict` included. `mb verify`, metrics
and alerts never read them.

The catalog is the list of what exists. The reports only add state to it. A
name in a report that the catalog lacks is ignored. The page never shows a
name that is not in git.

### S6. Who may see what

A new Cerbos resource kind, `secret`, has three actions:

| Action | Asked of | Gives |
|---|---|---|
| `open` | the section (id `section`) | the counts and the containers' report times |
| `list` | each secret | its row |
| `hint` | each secret | its hint |

Each level needs the one before it: the service asks `list` only after `open`
is allowed and `hint` only for the names `list` allowed. A policy that grants
`hint` alone shows nothing.

The api sends `area`, `origin` and `containers` for each secret, so a project can
grant part of the list. It does not send the name. Cerbos can be set to log each
question whole, with the resource's id and attributes (the stack leaves that
decision log off, `stack/cerbos/config.yaml`), so the id is the secret's position
in the catalog, such as `secret-17`. A grant for one pipeline's secrets alone is
therefore not possible in the first version. `secret.yaml` holds the rules and
`secret_readers.yaml` the three derived roles. **The shipped ones name `admin`
alone, for a person:**

```yaml
derivedRoles:
  name: secret_readers
  definitions:
    - name: secret_section_reader
      parentRoles: [admin]
    - name: secret_name_reader
      parentRoles: [admin]
    - name: secret_hint_reader
      parentRoles: [admin]
```

A project widens a level in `secret_readers.yaml`, through a reviewed pull
request. The marketing lead above needs `open`, and `list` for pipelines:

```yaml
    - name: secret_section_reader
      parentRoles: [admin, marketing_lead]
    - name: secret_name_reader
      parentRoles: [marketing_lead]
      condition:
        match:
          all:
            of:
              - expr: has(R.attr.area) && type(R.attr.area) == string
              - expr: R.attr.area == "pipelines"
```

`secret.yaml` lists `admin` and the derived roles in each rule, so replacing
`admin` in a derived role, as here, leaves admins their access. A condition
that errors is different: Cerbos then refuses the action to everyone the rule
could match, admins included. That is why the example checks presence and type
first. The shipped policy tests cover each level, each kind of principal and
each missing or wrongly typed attribute.

**Who never gets in, whatever a policy says.** The service refuses these
before it asks Cerbos, as warehouse limits do today:

- service accounts and their API keys, and the report and export renderers;
- MCP tokens, connectors and declared apps;
- the anonymous visitor of a public demo;
- anyone viewing as another person (impersonation).

**One exception, for counts.** The two Ops health checks give the `summary`
counts and the report times to anyone who may read Ops, service accounts and an
ordinary `mb login` included. They give no name, area, position or hint. An
anonymous visitor and anyone viewing as another person get neither check.

There is no MCP tool. Search, the catalog, lineage and `describe` answers do
not mention the section. Hints need the person's own browser session. Names
and states can also be read by `mb` (S9).

The app learns whether to show the Settings entry from the profile answer it
already reads, which gains `may_open_secrets`. That is false for every caller
the floor refuses and for an app's token. The entry depends on it alone, not on
`may_admin`, which a marketing lead lacks. The app never probes the route, which
would write a refusal to the audit log on every visit.

So an agent gets no name, state or hint by default. It sees what this page shows
only if it drives a signed-in person's browser, or if the person grants `mb` one
hour of `secrets:read`.

### S7. The routes and what is stored

Two routes, both `GET`, with no parameters:

- `/api/v1/admin/secrets` answers `summary`, `containers` and `secrets` (the
  rows the person may list), and `not_shown`, how many more there are.
- `/api/v1/admin/secrets/hints` answers
  `{hints: {NAME: [{container: "jobs", hint: "k3P9"}]}}` for the names the person
  may see hints of: one entry for each container that has a hint to show, in the
  order of the secret's `containers`, and an empty list when none has.

They are separate so that the first one's SQL never selects the hint column:
a person without Hints cannot be sent one by a mistake in a filter. No route
takes a name, so no answer tells someone that a name they guessed exists.
`summary` counts every secret, because Open is defined as those counts. Someone
with Names for a part can subtract their rows and learn that one they may not
see is missing. That is accepted: it is what Open already tells them.

**The tables.** `secret_report` (container, commit, key mark, `reported_at`) and
`secret_report_item` (container, name, state, hint, change mark, `since`,
`since_exact`, `maybe_since`). A missing item keeps its last mark and dates and
has no hint. Their rules are in the database (rule 3):

- The only way to write is `secret_report_write(commit, key_mark, items)`, a
  `SECURITY DEFINER` function owned by the migrator, with a fixed search path
  and `EXECUTE` revoked from `PUBLIC`. The container is not a parameter. It
  comes from `session_user`: `api_rw` writes api's report, `jobs_rw` writes
  jobs', and anyone else is refused. One call replaces the container's whole
  report.
- The function compares marks and sets every date from the database's clock. It
  returns nothing. An unchanged report updates `reported_at` alone. A call
  within a minute of the last stored one writes nothing; if its report changed
  it is refused, and the reporter tries again.
- Its errors are fixed sentences without the row, and callers bind every
  parameter, so an error prints no hint. A server set to log every statement
  with its parameters would still print four-character hints; ours does not, and
  the docs say not to turn that on for this database.
- A hint must match `^[A-Za-z0-9_-]{4}$`, a name `^[A-Z][A-Z0-9_]*$` and at most
  200 characters, a mark `^[0-9a-f]{4}$`. A report has at most 1,000 items.
- `jobs_rw` may execute the function and select nothing. `api_rw` may execute it
  and select every column but the two marks. `PUBLIC`, `audit_writer` and the
  delivery roles get nothing.
- **Backups leave the rows out.** Both tables are named in
  `--exclude-table-data`, and the migration revokes `SELECT` from
  `backup_reader`, which gets it on every new table by default, and grants it
  `MAINTAIN`, which `pg_dump` needs for its lock (as migration 0130 does). After
  a restore the containers report again, and ages start over as "first seen".

### S8. Audit, and where a name or hint must never go

Every read is audited, and the row is committed before the answer is sent. A
log that cannot be written is a 503, as for other admin reads.

| Event | Row |
|---|---|
| Open allowed or refused | `open_secrets`, resource `secret/section` |
| Names answered | `list_secrets`: the project commit and the positions of the secrets listed, such as `{commit, secrets: [3, 17]}`, in `after` (a new field of the audit writer, limited to these two actions) |
| Hints answered | `list_secrets` for every name in the answer, then `read_secret_hints`: the same, for the secrets whose hints were sent |
| A caller refused by S6 | `open_secrets`, `deny`, with the reason code, such as `service_account`. Two are stopped before the service: an anonymous visitor gets a 401 and no row here, and someone viewing as another person gets the impersonation guard's own row |

**No audit row holds a name or a hint.** A position is the secret's place in
`catalog/secrets.json`, whose order is fixed by the commit: the core's names
that apply, then the project's, each in file order, counted from 1. The file
stores each position, it is the number Cerbos sees, and the commit is the api's
own. A build from uncommitted files cannot be traced this way. Someone who
investigates runs `mb secrets list --json` at that commit, which prints each
position, so the log answers "who saw the hint of which token" for people with
the repository and tells nobody else a name. The audit page, its API, its export
and the backups need no special rule.

**Names and hints never reach:**

- **Logs and traces.** Both routes log the route, status and request id. A
  failure logs its class. Cerbos is told positions, not names (S6).
- **Errors.** A refusal says the permission that is missing and never a name.
- **Caches.** `Cache-Control: no-store`, no kept answer, no prefetch on hover.
  The decision cache in the api's memory holds positions and areas.
- **The browser's storage.** The two answers live in memory while the page is
  open (`gcTime: 0`), never in `localStorage`, `sessionStorage`, IndexedDB or
  the address. Search text and which secret is open stay in the page. The address
  holds one thing, the chosen type, and takes only a known one.
- **Audit rows** (above), **search, the catalog, lineage and every MCP answer.**
- **Metrics, usage counts, page exports and previews.**

A whole value never leaves its container this way: the report has no field that
could hold one, and the database refuses a hint longer than four characters.

### S9. `mb` reads it too

The container's own view is new information, so the CLI gets it: `mb secrets
status --url <origin> [--json]` prints what Names shows, from the same service.
It needs a new scope, `secrets:read`, with the rules `access:write` has: the
device flow only, at most one hour, no refresh, never for a declared app, a
connector or a service account. A login for reading data does not include it.
`mb secrets status` joins the commands an agent must ask before running.

That rule is spread over several lists today, and missing one opens the scope to
connectors. It goes into `WRITE_SCOPES` (renamed for what it means: restricted
scopes), the `mb-cli` client's scopes and the token check in
`apps/api/src/auth/oauth.ts`, the literal list in `authenticate.ts`, the service
account refusal and the consent text. It never goes into `OAUTH_SCOPES` or
`APP_SCOPE_CEILING`. `access:write` does not imply it, nor the reverse. The
device flow adds `metrics:read` to a `secrets:read` grant, as it does for
`access:write`, because the api refuses every token without it. That check in
`authenticate.ts` does not change.

It never answers hints. `mb secrets show` already gives the CLI's own, to
someone who holds the provider's credential.

### S10. Left out, with a recommendation

**Reveal: never.** Showing a full value would need the jobs' secrets to reach
the api, which is the boundary this stack is built on: a compromised api could
then send every source credential out. It would also need them stored, or an
on-demand channel into jobs. Nobody needs it to run the stack. Someone who must
read a value uses the provider (Infisical's own page, `sops`, the host file),
where access and audit for that already exist.

**Setting a value from the browser: not now, and as its own design.** It is
useful for one case: the person who holds a vendor token is not the operator.
It can be done without the api reading the value, as GitHub does for Actions
secrets: the browser seals it to a public key whose private half only jobs
holds. But it also needs:

- somewhere to keep it, since no container may write the host file, the sops
  file or the Infisical folder;
- a rule for which wins when the provider has one too;
- protection against an admin, or an agent with their session, swapping a
  source credential for one that points somewhere else;
- a change to rule 14, which lets people change access and curation only.

If it is wanted, start with `SOURCES__*` names only. Until then the page shows
where the value comes from (`how_to_get`), and the operator sets it as today.
The page names no command: commands live in `mb secrets --help` and the docs.

Also left out: alerts for overdue rotation, history of past rotations, reports
from the other containers, and testing whether a credential still works.

### S11. Existing projects

- **Project format.** Unchanged for existing files. `secrets.yml` gains one
  optional value, `hint: last4`, so every project starts with no hints on its
  own secrets. `area` is for the core's `core.yml` only, and a project's file
  that uses it is refused as any unknown field is. The CLI's own hint stays as
  it is for all three settings of `hint`.
- **Policies.** A project owns its copy, so an upgraded one has no rule for
  `secret`, and Cerbos refuses what no rule allows: the page stays hidden from
  everyone, admins included. `mb upgrade` writes `secret.yaml`,
  `secret_readers.yaml` and their tests when the project has never had them and no
  file of its own holds such a policy under another name. It says so, and
  replaces nothing. A project that deleted them, and a shallow clone, whose
  history cannot tell, get nothing and are told. `mb access policies sync` is
  the manual way. The first person to see the page is then an admin, after that pull
  request is merged.
- **Database.** One migration adds the tables and the function. An older jobs
  image sends no report, and the page says jobs has not reported.
- **Nothing else to configure.** No new secret, variable or network.

## The list and one secret

The list groups by area and has one row for each secret: a name in words with
the exact one under it, what uses it, its state, the day to replace it by and
its last four characters. A filter by area stands beside the search. Three or
more of a project's secrets that differ only by a market stand together and
lead with the market. An optional secret that every container says is missing is
folded into one closed row at the end of its group, "3 optional, not in use". One
that a container holds, or has not reported, stays in view. The fold's
opened rows also show the first sentence of what they are for, and a search
opens the fold that holds a match. The counts are Set, Missing, Replace soon,
Not reported when above 0, and Optional, not in use. A row opens a panel with the rest: what it is for, each
container's state and dates, and how to get it.

## The states of the page

| State | What shows |
|---|---|
| Not allowed to open | No Settings entry. The address answers "You cannot open Secrets. Ask an admin for access." |
| Open only | The counts, the two containers' report times, and "You can see how many secrets there are, not which." |
| Names without Hints | Rows without a Hint column. |
| Names for some | Those rows, then "31 more secrets you may not see". |
| No hint for a value | An empty cell in the list and "No hint" in the panel. Its explanation: "Only secrets marked as a vendor token show their last four characters." |
| No report yet | Rows from git with "Not reported yet", and "jobs has not reported. It reports when it starts." |
| A report over 3 hours old | A notice above the list: "jobs last reported 14 December, 06:10. It may be stopped, or unable to reach its secrets provider." Rows keep their last state and show no hint. |
| A report from another commit | "jobs is running another version." Its rows show no hint. Names it does not know show "Not reported yet". |
| Cerbos or Postgres down | The normal unavailable message (503). No row and no count is shown. |
| No project secrets | The core's groups, and "This project has no secrets of its own yet." |

A missing required secret comes first in its group and is counted in red. An
optional one shows "Not set, optional" and is not counted as missing; missing in
every container, it is in its group's fold. Note
that a container missing one can fail to start, and then it cannot report it:
the stale or absent report is the sign.

The mock of each level is in `docs/assets/specs/2026-12-15-secrets-screen/`:
`mock.html`, drawn in the design kit's components and tokens with made-up
names and hints, and its renders at 1280 and 375.

![Hints level at 1280](../assets/specs/2026-12-15-secrets-screen/hints-1280.png)

## What an attacker gains

| Attacker | Before | With this |
|---|---|---|
| A compromised api | its own secrets | also the names, states and four-character hints of jobs' tokens. Not their values, lengths or change marks. |
| Someone with a copy of the database | no secret values | hints and marks, without the key to the marks. Backups hold neither. |
| Anything that holds jobs' database login: the build, sync worker and observer lanes, a project's `jobs/*.py` in the build worker, and the restore container | `jobs_rw` | can write a false report for jobs: hide a missing secret, change dates, or plant four characters on a name that may show a hint. It cannot touch api's report. |
| Someone who can read the containers' logs | Cerbos's decisions, where a decision log was turned on | which positions and areas a person asked about, no names |
| A person with Open, or anyone who may read Ops | nothing, or the stack's health | counts |
| A person with Names | nothing | which vendors and databases the project uses, which helps phishing. That is why it is a level of its own. |
| A person with Hints | nothing | four characters of a value a reviewer marked as generated. At least 20 stay hidden, and they are hard to guess only if it really was generated. |
| A stolen admin session | People, audit, operations | names and hints, each read audited. No value. |

Because a report can be forged, **it is for people to look at**. No job, alert,
exit code or automation may act on one.

This adds rows to B2 (api and Postgres) and B4 (jobs and Postgres) of the
threat model, and to its residual risks: the hints a compromised api can read,
the person-chosen password someone marked as a token, and the forged report.

## Security tests

Each is a `*_security_test` file, written with the part it guards. All values
in them are made up.

1. **Each level sees only its own.** For a person at no level, Open, Names for
   one area, Names and Hints: the exact answer of both routes. No hidden name
   and no hint appears anywhere in the response, headers included. The example
   policy of S6 is one of the cases, with a
   `DESTINATION__POSTGRES__CREDENTIALS__PASSWORD` it must not show.
2. **The floor holds under a policy that allows everyone everything:** service
   account, API key, MCP token, connector, declared app, anonymous,
   impersonation, and an `mb` token without `secrets:read`, with it but expired,
   and with it on the hints route. `secrets:read` is refused through the code
   flow, a refresh, a service account and a declared app. On the Ops checks, an
   Ops reader of each kind gets counts and no name, and an anonymous visitor and
   someone viewing as another person get neither check. A forged report leaves
   the exit code of `mb ops doctor` unchanged.
3. **No value leaves.** A planted value for every name in the manifest, in real
   api and jobs containers on each provider's entrypoint. Then a search for it,
   in plain, base64 and hex, and for any 5-character piece of it, in every
   table, log, audit row and answer. The same search for every name in the logs
   of api, jobs, Postgres and Cerbos after both routes were read.
4. **The hint rules**, from the shared cases, in both languages: short,
   repetitive, made-up, URL, connection string, JSON, PEM, base64 login,
   padding, space, trailing newline and non-ASCII values give none, a JWT gives
   one, and each refused name gives none. Every name without `hint: last4` gives
   none for a value that would pass. A hint withdrawn in the catalog, from a
   stale report or from another commit is not sent.
5. **The database refuses:** a write by another role, a write for another
   container, a longer hint, a direct insert, `jobs_rw` selecting, and `api_rw`
   or `backup_reader` selecting a mark. A real `backup_reader` dump succeeds and
   holds no row.
6. **The audit** has the row before the answer, and refuses when it cannot be
   written. After both routes were read at every level, no name and no hint is
   in any audit row, search answer, MCP answer, error or log line, and each
   position leads back to the right name at its commit.
7. **The browser** holds nothing after the page closes: storage, the address and
   the query cache.
8. **The supervisor** starts its lanes when Postgres refuses the report, and the
   thread holds no value but its own login and does not delay a stop.

## Build order

Each is one pull request with a security review, and nothing is visible before
the third.

1. **Reports.** The migration and its function, `catalog/secrets.json`, the hint
   rules and shared cases in both languages, the reporter in jobs and in api,
   `hint: last4`, `core.yml`'s `area`, the backup exclusion. Tests 5 and 8, test
   3 without the routes, and test 4's rules.
2. **Service and policies.** The policy files and their tests, the two routes,
   the audit, the positions in `mb secrets list`, the two Ops health checks,
   `mb upgrade`. Tests 1, 2 and 6, and the rest of 3 and 4.
3. **Screen.** The page at every level and state, its Settings entry, at 1920,
   1280, 768 and 375. Test 7. The public demo leaves the page out.
4. **CLI and docs.** `secrets:read`, `mb secrets status`, the agent ask rules,
   the guide for operators and `docs/decisions/secrets.md`. The threat model
   changes with each pull request that moves a boundary.

## Decisions a maintainer took

All three were approved as recommended on 15 December 2026.

1. **No reveal, at any level.** Recommended: yes, for good. A value is read in
   the provider.
2. **A hint is the last four characters, only where `secrets.yml` opts the
   secret in.** Core database logins and keys never show one, nor does a name
   that says password, login or URL. A password someone marks as a token could.
   Recommended: yes. The cost is one line for each vendor token,
   `hint: last4`, added once in a project and reviewed. The alternative is
   hints on by default with a list of forbidden names. The security review ran
   that version and it showed `2026` from a made-up password and the whole
   secret part of a merchant key.
3. **Setting a value from the browser waits for its own spec.** Recommended:
   ship the read-only page first, then decide with it in use. If it comes,
   pipeline secrets only.

## When this stops being right

- When api and jobs no longer run on one Postgres, or a project runs several
  jobs containers: a report is keyed by container name.
- When a provider gives a trustworthy set date through the route the
  entrypoint already uses. Then take it from there and drop the marks.
- When `jobs/*.py` runs apart from the build worker's login. Then the forged
  report closes.
