# Who may do what: the default access policies

**Every default rule allows, every "unless" is a `none` inside an allowing
condition, and Cerbos evaluates strictly, so a condition that errors refuses.**
The policies and their tests have one source,
`apps/cli/src/metrics_book/assets/project/access/`. `mb init` copies it into a
new project's `access/`, and the project owns the copy from then on.
`apps/cli/scripts/sync_assets.py` keeps `examples/ecommerce/access/policies/`
and `tests/` equal to it, and `test_assets.py` fails while they differ. `mb
check` compiles and tests a project's copy (`cerbos_compile`,
`apps/cli/src/metrics_book/checks/cerbos.py`).

Found 2026-10-26 with Cerbos 0.57.0, rechecked 2026-12-09 on 0.58.0. Holds until
the next Cerbos bump; the policy tests and `apps/cli/tests/check/test_cerbos_check.py` check it.

## The roles

| role | may |
|---|---|
| `viewer` | `describe` and `query` a dataset in a declared domain that is not restricted |
| `<domain>_viewer` | `describe` and `query` every dataset in its declared domain, restricted or not, and `open` that domain |
| any role | `view` a report whose `audience` is a list naming one of its roles; `open` a domain that is not restricted |
| `ops_reader` | `ops` `read` |
| `admin` | every action the kinds name, on every resource (on `secret`, as a person only), and `open` every domain |

`assistant` is no resource of its own but a ceiling on the others: every role has it as
shipped ("A person's assistant is asked about twice", below).

**A dataset is decided by its declared domain.** Since phase 2 of access by
domain (Martin, 29 November 2026), Cerbos reads three attributes the build
baked into the api image, never a tag. `mb build` writes each dataset's one
`domain:` tag into `catalog/datasets.json` with its domain's `restricted` flag
from `access/domains.yml`, and the api build, run in the project's jobs image,
writes `catalog/model_domains.json`, the declared domains and their flags. The api
reads both once at start and sends:

- `R.attr.domain`, the dataset's domain, a string;
- `R.attr.restricted`, that domain's flag, a boolean;
- `R.attr.declared`, true when `access/domains.yml` declares the domain.

`open_reader` gives `viewer` a dataset when `declared` is true and `restricted`
is false. `domain_reader` gives `<domain>_viewer` every dataset whose
`declared` is true and whose `domain` names its domain. Each rule checks
presence and type first, under strict evaluation. So a restricted domain is
closed to `viewer` and to every other domain's viewer, alone or together.

**A dataset without a declared domain is admin's alone.** The api sends it
with `declared: false`, and a report whose audience is missing, null, empty, a
string or a map is admin's alone too. The api refuses to start when a dataset
names a domain `model_domains.json` does not declare, when a dataset's flag
differs from the declared one, or when either file is missing or does not
parse. `mb check` refuses a misspelt or undeclared domain first
(`domains.undeclared`, with the closest declared name), so a lookalike never
reaches the image.

**The substring rule is retired.** `viewer` used to read any tagged dataset
unless a tag held `sensitiv` or `restricted`, or a character outside printable
ASCII. That rule, `sensitivity:restricted` and the build's copy of the rule
for the catalog's "who may see" text are gone. `mb check`, the api build and
the api start refuse a `sensitivity:` tag (`access.sensitivity_tag_retired`) and
suggest a restricted domain, since older policies closed on it and current ones
ignore it. The match on a domain is exact: `finance.payroll_viewer`,
`finance_payroll_viewer` and a label give `finance_viewer`'s datasets to no
one, and a nested metric domain (`domain:finance.payroll` on a metric) grants
nothing to read. It can name who sets the metric's target, where a record type
says `owners_from: [domain]` (`docs/decisions/budgets.md`).

**A domain is opened by its own viewers.** The `domain` resource
(`access/policies/domain.yaml`) has one action, `open`: admin opens every
domain, `<name>_viewer` opens its own, and any principal opens a domain that
is not restricted. Phase 3 asks it for models. `domain.yaml` is where a
project widens who opens a domain; keep `dataset_readers.yaml` in step, since
a dataset in the domain is read through it.

**A project's older copy keeps the old rules.** The project owns its copy of
the policies, so a project from before phase 2 keeps reader rules that ignore
`restricted`. `mb check` refuses a restricted domain such a copy cannot
enforce (`domains.policies_outdated`). `mb access policies sync` writes the
core's policies and their tests over the project's copy, all or none, and
keeps files the core does not ship; read its `--dry-run` diff first, since a
project's own edits to a shipped file are replaced.

**A label never reaches Cerbos, and never opens or closes a dataset.** A label
is a `label:<name>` tag, the name spelt as `labels.yml` declares it
(`docs/decisions/labels.md`). The api leaves every label out of the `tags` it
sends to Cerbos, in the authorizer itself, so no service can pass one through.
`catalog/datasets.json` leaves them out at `mb build`, and the api's loader
leaves them out again. No shipped rule reads a tag, so `label:restricted`
closes nothing and `label:sales` gives `sales_viewer` nothing. A malformed
spelling such as `label:Restricted` is not a label: it stays in `tags` for a
project's own rules, and `mb check` refuses it. `labels_security_test.ts`
(api) and `labels_security_test.py` (CLI) hold each case. A team that wants a
grouping to decide access declares a domain.

## Why the rules are written this way

- **Strict evaluation, in the server and in every test run.** Without it, a
  `none` whose expression errors counts as satisfied: with the list check
  loosened to `type(R.attr.tags) != map`, `viewer` read a dataset whose tags were
  a string. `stack/cerbos/config.yaml` sets `engine.strictEvaluation: true`
  (Cerbos refuses a misspelt key there and does not start), and the check
  passes `--strict-evaluation`. A suite option cannot turn it off: the check
  refuses every suite option but `now`. `stack/tests/compose_security_test.py`
  fails if the config loses it.
- **Every condition checks an attribute's type (`type(...) == bool`) before it
  reads it.** Both reader rules check presence (`has()`) too, so a `declared`
  or `restricted` that is a string, or a `domain` that is a list or empty,
  opens nothing. Under strict
  evaluation an error in one rule refuses that action to everyone the rule
  could match, even someone another rule allows: with the guard taken out of
  `domain_reader`, whose parent role is `*`, `admin` lost `describe` and `query`
  on an untagged dataset. The suite's admin cases fail when a guard is missing.
- **The suite holds the shapes the guards exist for.** Null, string and map
  tags, and the same for audiences. A missing guard that would let someone in
  fails a test lenient too; the other missing guards fail strict, where the
  error refuses admin. Tags in the fixtures are quoted: Cerbos's YAML reads an
  unquoted `domain:sales` inside a flow mapping as a map.
- **Reading is written once.** `open_reader` and `domain_reader` are derived
  roles; `describe` and `query` go to either.
- **A domain needs no policy.** `domain_reader` matches any role named
  `<domain>_viewer` against the declared `domain`, so a new domain is an entry
  in `access/domains.yml`, a `domain:` tag in AML and a database role
  assignment managed through Access or `mb access`.
- **Admin's actions are listed, not `*`.** An action the api adds, or
  misspells, is refused to everyone until a policy names it; the suite asks
  `delete` of every kind and expects a refusal.

## The check

`cerbos_compile` runs when a project's `access/`, its
`.metrics_book/stack/cerbos/config.yaml`, its `compose.yml` or a file that
changes how compose resolves it (below) changes. It runs
the image `x-base-images.cerbos` pins, and refuses one without `@sha256:`. It
mounts `access/policies` and `access/tests` read-only under one folder and
compiles that folder (`--tests` is deprecated in 0.57.0), with no network, no
capabilities and a read-only root. It refuses an `access/` folder that is a
symlink, and fails when Cerbos ran no test (`testsCount` in the JSON output),
since a missing suite would otherwise pass, or skipped one (a suite or a test
with `skip: true`).
Inside the eval image, `cerbos_compile` instead uses the fixed Cerbos binary when both it and the hash manifest are root-owned and unwritable, and the binary matches the manifest; otherwise it uses Docker.

The check refuses anything that is not what the core ships, so a project
cannot pass it while the server it ships behaves differently:

- **Files among the tests.** Cerbos compiles any file under the folder that is
  not a suite or in `testdata/` as a policy, but the image ships
  `access/policies/` alone. So every file in `access/tests/` outside
  `testdata/` must end in `_test.yaml`, `_test.yml` or `_test.json`, in lower
  case, and is never a symlink. A fix kept anywhere else would pass while the
  image ships the hole.
- **Suite options.** A suite or test that sets `defaultPolicyVersion`,
  `globals`, `lenientScopeSearch` or `strictEvaluation` changes what the tests
  evaluate, and the server never sees it. Only `now` is allowed. A suite that
  repeats a key is refused too: tools disagree on which copy wins.
- **Everything shipped must be compiled.** `cerbos.Dockerfile` copies all of
  `access/policies/` into the image, but Cerbos skips `testdata/`, hidden
  folders and hidden files when it compiles. So every file under
  `access/policies/` must be a visible `.yaml`, `.yml` or `.json` file, in no
  hidden folder and no `testdata/` folder, and not a symlink. Anything else is
  refused, naming it: an allow-all policy kept there would be served and never
  tested.
- **The Cerbos server: `compose.yml` is exactly what mb generates.** A project's
  `compose.yml`, parsed, must equal the core's compose file as `mb init` writes
  it for the project: every service, `include`, `networks`, `volumes` and `x-*`
  key. And `.metrics_book/stack/cerbos/config.yaml` must equal the shipped file
  byte for byte. A project changes either only through `stack.yml` or an `mb
  upgrade`. The reason is that the policies `mb check` tests must be the ones the
  deployed Cerbos serves, and compose can change that from outside the cerbos
  service: an `include` that merges an `entrypoint` into it, another service that
  takes the `cerbos` alias, the api's `CERBOS_URL` pointed elsewhere. Comparing
  only the cerbos service left all of those open, so the whole file is compared.
  This is a constraint on projects, and it follows the file's own header and the
  spec ("generated from the core's, at the pinned version"). Beside it, the check
  refuses any compose override or shadow file (`compose.override.y(a)ml`,
  `docker-compose.override.y(a)ml`, `compose.yaml`, `docker-compose.y(a)ml`),
  whatever it names. A `.env` at the project root can add files to compose
  (`COMPOSE_FILE`), and compose's dotenv grammar is not line-based, so the check
  does not read it: it refuses a `.env`, or any `.env.*` but `.env.example`,
  that git tracks, whatever it holds. A project never commits one; its
  `.gitignore` ignores them, and an operator's own `.env` is not part of a PR.
  Outside a git work tree it refuses any `.env` present, since nothing tells
  committed from local. `compose.yml`, `.env` and the Cerbos config must not be
  symlinks. Each refusal says what differs and that mb writes the file. These
  files, and any `.env*` at the root, trigger the check when they change.

A project path with a comma works: the mount is quoted as docker's CSV syntax
allows.

## One answer per question in a request

Decided 11 December 2026, for page speed. A page read asked Cerbos the same
questions again and again: Profit made 22 checks, one per planned query for
the query's dataset and more for the page, its datasets and its catalog, most
of them repeats. Each check is a local round trip of about 1 ms, and a query's
check sits on its lane's path before anfra.

Each HTTP request now opens a decision memo (`apps/api/src/access/decision-scope.ts`,
opened by the app's first middleware). Inside it `authorize` keeps the answer
to each question it asked, and a question asked again takes that answer. A
question is the exact input a check sends for one action: the principal as
Cerbos sees it (id, roles, attributes, kind), the resource's kind, id and
attributes, labels taken out as for every check, and the action. Every request
is still decided by Cerbos as the principal it carries, and every audit row is
written as before.

Questions a request asks in one turn of the event loop and has not had
answered go to Cerbos together: one check per principal, sent when the turn
ends. A page read starts its page, dataset, action and record type checks at
once, so they share one round trip instead of one each. Cerbos decides each
resource of a check on its own, so a question's answer does not depend on
what it was sent with. A check carries at most 50 resources, Cerbos's limit,
and never one kind and id twice, because Cerbos answers by kind and id: the
same resource asked with other attributes goes in a check of its own. A
failed check refuses every question in it.

It is safe because nothing a decision reads can change inside one request
without changing the question. Cerbos loads its policies once at start
(`watchForChanges: false`), the request's principal is resolved once when the
request begins, and a resource's attributes are part of the question. What
it does not see is the clock: a policy condition on `now()` is read once per
question, as of its first asking. An answer is kept at most 5 s
(`MAX_AGE_MS`), so a long stream asks again. A failed check leaves nothing
behind, and the next asking calls Cerbos. The answer warm-up
(`services/answer-warm-up.ts`), which reads pages as each reader shape would,
opens a memo for each set of reads it runs side by side, and one for each
repeated read, as a request does: without one, a cold start's warm-up asked
Cerbos every question of every read and every query in a check of its own,
beside the first person's read. One such memo holds the answers of several
reader shapes, each its own principal; a memo's key and its checks are by the
whole principal, so no shape takes another's answer. Other
work no HTTP request started has no memo, and the sync lane's own
check, with its reserved slot and 1 s deadline, never uses one. `decide`,
which returns the outputs an audit rests on, and `hasAdminPermission` ask
every time.

This stops being right if Cerbos reloads policies while it runs, or if a
request can change its principal's roles or attributes without making a new
principal.

## A few seconds of answers across requests

Decided 11 December 2026, for page speed. On a
test VM, a warm page read asked Cerbos 29 to 30 questions (resource and
action) in 5 to 6 calls, and Cerbos spent 11 to 19 ms of CPU on them whatever
the transport: the engine, not the wire, is the cost. A unix socket saved
under 1 ms a page, and an embedded Cerbos needs bundles Cerbos Hub builds.
But after the first page, 0 to 2 of those questions were new: the 18 dataset,
5 action and 5 record type checks are the same for a principal on every page.

`authorize` now also takes an answer from an earlier request: one store per
authorizer (`createSharedDecisions` in `access/decision-scope.ts`), asked
after the request's own memo and before Cerbos. A remembered decision is still
Cerbos's decision: the key is the same exact input the memo uses (the
principal as sent, with id, roles, attributes and kind; the resource's kind,
id and attributes; the action), Cerbos answers by that input and nothing else
while its policies are the same, and the policies are the same for as long as
the api and Cerbos pair runs. Roles and attributes are resolved from Postgres
on every request and are part of the key, so a revoked role, a changed
attribute or a changed catalog attribute is another question on the very next
request, and no mark is needed to see it. The store is a backstop around the
one gap, a Cerbos replaced with other policies:

- compose restarts the api when Cerbos is recreated (`restart: true`, pinned
  in all three compose files by `decision-scope_security_test.ts`), and
  Cerbos never reloads (`watchForChanges: false`, pinned in every shipped config);
- an answer is kept 10 s from when it was asked (`SHARED_MAX_AGE_MS`), and a
  use never makes it younger, so a deployment that replaces Cerbos on its own
  shows the new policies within 10 s;
- any failed check, and any answer that does not match what was asked, empties
  the store, so a Cerbos that went away to come back with other policies is
  asked afresh; an answer still on its way from before the clearing is not kept;
- at most 4096 answers are kept, the oldest out first, and a question longer
  than 4 KiB is not kept;
- only a settled answer is kept: a pending one is not shared, and a failed
  check keeps nothing;
- the answer warm-up reads and fills the store as a request does. Its
  principals are its own service accounts, one per reader shape, so a person
  never takes its answers; a full pass can push people's answers out sooner,
  which only asks Cerbos again.

Every request still writes its audit rows for every decision it uses, kept or
asked: the store answers the boolean, the caller records the decision as
before. `query-decision-store-audit_security_test.ts` reads the same dataset
with Cerbos asked every time, asked for the first time and answered from the
store, and requires the same answers on the wire and the same audit rows in
number and content from each, for an allow and a deny. `decide` (the outputs
an audit rests on), `hasAdminPermission` and the sync lane never read or write
the store (`decision-scope_security_test.ts`). An impersonated or narrowed
principal is another question, because its id, roles or attributes differ from
the impersonator's, and that test proves an impersonated read never takes the
impersonator's kept answer. Roles are resolved from Postgres on every request,
through a held credential too: `decision-scope-roles_security_test.ts` revokes
a role and requires the very next request, held session included, to ask
Cerbos and be refused.

The store is on only while the policies read nothing but the question. `mb
build` walks every condition, output and variable of the project's
`access/policies` (`project/policy_reads.py`) and bakes the result into the api
image as `catalog/policy_reads.json`, root's and mode 0644, from the same files
Cerbos's image is built from. A condition may name `P.id`, `P.roles`,
`P.attr`, `R.id`, `R.kind` and `R.attr` and call a short list of pure
functions; the request, runtime values, auxiliary data, the clock and any other
function are reads. The api reads the file at start (`access/policy-reads.ts`):
when it names a policy, is missing or does not parse, the authorizer keeps no
answer and logs once for each file why. Cerbos still decides every question.
Each listed file also says `clock`: whether it may call `now()` or `timeSince()`. Only the
words about a person's limits read it, to say that more rules apply; a list without it says
yes, and it never turns the store on.
`policy_reads_security_test.py` proves the shipped policies read only the
question and that each kind of read is found, and `policy-reads_security_test.ts`
proves the api keeps nothing for each. A key written twice, a CEL comment and a file the walk cannot parse count as reads. The record and Cerbos's policies come from one `mb build`; images of different commits must be replaced together. An `mb check` refusal that shows the
author the same before deploying is not built yet.

Not built: a policy bundle digest or Postgres change marks in the key. The
marks add nothing the key lacks, and a digest needs the api to learn the
deployed bundle, which is a new environment variable or a file baked into the
api image. This stops being right if a decision starts to read anything that
is not in the question, if Cerbos reloads policies while it runs, or if a
deployment replaces Cerbos with other policies without restarting the api and
10 s is too long: then the bundle digest goes in the key.

## Domains

Martin approved access by domain on 29 November 2026
([spec](../specs/2026-11-29-access-by-domain.md)). A project declares its
domains in `access/domains.yml`, each with a required `owner` and a
`restricted` flag that defaults to false. `mb check` refuses an undeclared
domain, a dataset with no domain, a metric outside its dataset's domain, a
dataset that exposes another domain's restricted model, a `_groups.yml` that
`mb domains sync` would change, a retired `sensitivity:` tag and policies too
old to enforce a restricted domain. `mb domains` lists and shows them.

**Phase 2 decides datasets by domain** (the rules above). The build stops
when a dataset exposes a model whose restricted domains include one other
than its own (`domains.restricted_exposed`), so even a skipped `mb check`
cannot serve a restricted model's data to another domain's readers. A
reverse ETL field is restricted when its dataset's domain is restricted.
Models and syncs reading a mart are decided in phases 3 and 4.

**Raw table keys are lowercase.** `model_domains.json` keys a raw table by its
lowercased id, the way the runner matches warehouse tables. Phase 3's api
lowercases a raw table id before it looks the table up. A missed lookup
hides the table, which fails closed but hides it from its own readers too.

**The template restricts nothing.** The e-commerce template declares its nine
dataset domains, none restricted, so the demo's anonymous visitor and every
`viewer` read what they read under the retired rule, and `marketing_viewer`
reads the marketing domain's datasets alone. `template-views_security_test.ts`
proves both on the example project, on the real Cerbos. A domain is not a
label: a label names a topic and never decides access.

## Who sees the stack's secrets

The kind `secret` has three actions: `open` for the section (id `section`), and
`list` and `hint` for each secret. `secret.yaml` holds the rules and
`secret_readers.yaml` a derived role for each level, all with the parent `admin`.
No action shows a value.

- **Admins alone, and only as people.** The names say which vendors and databases
  a project uses. Each rule checks `P.attr.principal_kind`, and the api refuses
  every other caller before it asks (`secretsRefusal` in
  `apps/api/src/services/secrets.ts`). No edit here lets in a token but one: a
  person's own `mb` holding `secrets:read`, for `open` and `list` and never `hint`.
- **The resource has no name.** A question to Cerbos carries the resource's id
  and attributes, and Cerbos can be set to log it whole (see "Cerbos keeps no
  decision log"). The id is the secret's position, such as `secret-17`, and the
  attributes are its `area`, `origin` and `containers`. A grant for one pipeline's
  secrets alone is therefore not possible.
- **`secret.yaml` names `admin` beside each derived role.** A project can take
  `admin` out of a level in `secret_readers.yaml` to add a condition for another
  role, and admins keep theirs.
- **An upgraded project gets the files once.** `mb upgrade` adds them, and lists
  them, only to a project that has never had them. It adds nothing when git
  history shows that the project has had `secret.yaml` or `secret_readers.yaml`,
  when `access/` has a file of any of their names, or when a policy file of any
  name declares the resource `secret` or the derived roles `secret_readers`. If
  the project is then left without either, it says so and names
  `mb access policies sync`, which adds them.
- **Deleting the two policies closes the section to everyone**, and an upgrade
  leaves it closed. A shallow clone can lack the commits that show the deletion,
  so an upgrade in one adds nothing and says so. `mb access policies sync` writes
  every shipped file that is missing, these two included. To keep the section
  closed for good, keep `secret.yaml`, make its effects `EFFECT_DENY` and expect
  the same for an admin in `access/tests/secret_test.yaml`.

Stops being right when a project needs a grant for one secret. Then Cerbos must
see something that stands for the name, and its log with it.

## A person's assistant is asked about twice

Decided 23 December 2026 (`docs/specs/2026-12-23-what-an-assistant-may-do.md`, step M1). A
person who connects an assistant gives it all they may see. A project can want less for it,
such as margin for people and not for their assistants. So for an assistant Cerbos is asked
two questions: the one about the thing itself, unchanged, and one of the resource
`assistant`. Both must say yes, so a rule about assistants can only take away.

- **The authorizer asks it, never a route** (`apps/api/src/access/authorize.ts`). Every way
  of asking goes through it: `authorize`, `decide`, `ask`, `plan`, `hasAdminPermission` and
  the sync lane. Both halves travel in one request to Cerbos, up to its 50 resources. An
  error, or an answer that lacks either half, refuses as an unavailable Cerbos does.
- **One function says who is an assistant**: `assistantOf` in `action-question.ts`, from the
  stored connection behind the request and never from a token's words. A person in their own
  browser session is not one, viewing as somebody included. A connector, `mb`, any other
  OAuth client and a declared app are, the last unless `access/apps.yml` says
  `used_directly`. Service accounts and guests are not. Where the api asks about somebody
  who is not calling, such as for an alert that is due, it marks the question
  (`nobody_calls`). A caller without a connection and without the mark is taken for one.
  One marked caller is reading as the question is asked: the person whose own browser has an
  app's page open, read through the app's server (`statedPerson`). That server holds their
  token for 60 seconds, and a replay of it by the server is not under the ceiling.
- **A CSV link, an export and a stored result keep it.** A link and an export store the
  connection they were made through. A result is decided again for whoever reads it.
- **A question put because of an action names it beside the thing.** Its run, its submit, the
  app permission behind an operation and the record type it writes each keep the thing's own
  `kind` and `name`, and carry the action's name as `action`, which is `""` elsewhere. So a
  rule on a record type or a permission holds where an action asks, and a rule on
  `R.attr.action` holds on every question of that action. `app` is the thing's own, else the
  action's. A record's hide is `delete` and a write that may replace is `update`. Only a look
  at a record's button has `does: ""`. A submit this ceiling alone refuses says that
  assistants may not do this here, not that the action's policy said no.
- **A deny says `roles: ["*"]`** and names a role in its condition. Cerbos decides each
  role by itself and takes the first that allows, so `mb check` refuses any other deny.
- **A withheld value makes no alert.** An assistant creates and edits none on a metric whose
  value the ceiling takes from it, and its inbox, lists, counts, `GET /alerts` and the alert
  test leave those alerts out whole, since that one fired says what the value is. The
  follow-ups they opened are left out too, and marking read leaves them unread. Only what the
  ceiling takes is left out: the api asks the same question once more as the person alone, and
  what they may not see either is told to the assistant as to them. It asks the datasets and
  the tags first, so where the ceiling takes neither, no metric is compiled.
  `GET /me/views` likewise leaves out saved views of a page the ceiling withholds.
- **Denying `ask` does not make an assistant read only.** Questions, personal alerts,
  metric follows, saved views and pins never ask it. That stays in this step.
- **A question carries the level its file gives**, as `level`: `assistants:` of the action,
  or of the app's read when an assistant calls it as a tool. It is `""` where the file says
  nothing and for everything that has no such key.
- **`look` reads, `ask` changes something.** `LEVELS` in `assistant-ceiling.ts` says which,
  by kind and action. A new kind does not compile until it stands there, and an action
  nobody judged is `ask`.
- **Every attribute is always there**, empty where it does not apply, because Cerbos
  evaluates strictly and a rule on `app` would fail for a dataset.
- **A client has a name only if the project declared it.** Anything else, `mb` too, is `""`:
  a public client can say it is anybody.
- **Kept answers cannot cross.** Each half is kept under its own exact question, and the
  columns masked after both answers are part of the key of every kept result.
- **A plan is not joined with a condition.** For a list Cerbos answers with a filter. A
  ceiling that says yes leaves it as it is, and anything else, a condition included, lists
  nothing. A project that meets this writes its rule on what the question holds.
- **A project without the policy is refused** by `mb check`, and `mb upgrade` adds it, also
  where somebody deleted it. To close, a project writes `EFFECT_DENY`.

Scoped policies of Cerbos were considered: an action a scope does not mention falls back to
its parent, and here forgetting must mean no. This stops being right if Cerbos gets a way to
intersect two principals, or if a plan ever needs a condition of the ceiling.

## What a person lets their assistant do hangs on their consent

Decided 24 December 2026 (`docs/specs/2026-12-23-what-an-assistant-may-do.md`, step M2). For
each connected client a person chooses, app by app, Off, Look, or Look and ask. `assistant_choice`
holds one row for an app, an outside service or our own records (`@records`). No row is Off.

- **It hangs on the consent** (`oauth_consent`), which is one person and one client. Whatever
  deletes a consent deletes the choices in the same transaction: a disconnect, an administrator's
  revoke, sign out everywhere, access that ends, a client or a person that is deleted. No code has
  to remember it, and a client that connects again starts from Off.
- **It ends with the app.** At start the api deletes the choices for an app or a service that the
  project no longer has (`forgetGoneApps`), before the first request, so one of that name later
  starts from Off, and logs how many by name. Two apps of one name that follow each other within one
  deployment, or a service and an app, cannot be told apart. Nor is a choice deleted that a person
  makes with the old api in the moment both run, until the next start. This stops being enough when an app gets an identity besides its name.
- **Only the person's own browser session writes it**: the consent page, and Settings, My
  connected apps. A connector, `mb`, a key and a declared app are refused, since an assistant that
  could write it would raise its own level. Viewing as somebody else refuses every change.
- **A new answer replaces the old one whole.** The consent page opens with what is stored, so
  nothing wider is kept unseen, and what is pressed counts.
- **It is read from the database at every call** and never from the token. The token carries only
  `apps:use`, which says that the connection may have choices at all.
- **It is in no backup.** A restore ends every connection.

This stops being right if one client ever holds more than one connection of a person at a time,
each with choices of its own.

## An assistant's tool is a press or a read

Decided 24 December 2026 (the same spec, step M2). An action or a read of an app whose file says
`assistants: look` is one named tool of the connector (`services/assistant-calls.ts`).

- **One question for the list and the call.** Both ask the same function, at every request: the
  person, then the file, then the ceiling, then what the person chose. So the list never holds
  more than a call allows.
- **A tool that is withheld is one that is not there:** the same words, and about the same time,
  since a name nobody declared is answered for another tool that is off. `audit_event` says which
  of the four said no, and holds a digest of a name that is no tool.
- **It goes through the action service or the app read service,** with their own checks, limits,
  masks and rows. Nothing is decided twice in two places. The row `use_assistant_tool` comes
  beside theirs.
- **What comes back is under the name of the app or service,** and is said to be data.
- **A call waits for the sender, at most 25 seconds,** since clients give up after a minute. What
  the person switched off meanwhile is not answered.
- **At most 40 tools of a project in one list** (`MB_ASSISTANT_TOOLS`), whole apps only, and a tool
  that says which app is left out.

This stops being right when a client can be told that its list changed while it is connected.

## An assistant asks, and the person presses

Decided 24 December 2026 (the same spec, step M3). A change that any sign-in which counts as an
assistant sends is never made. The action service itself keeps it in `assistant_request` and
answers `waiting` with a link (`services/assistant-requests.ts`), so there is no route or tool
around it. A person's own browser session, a service account and a guest press as before.

- **The whole press is kept, and nothing of it is read twice.** `body` is what was sent, checked as
  a dry run of the assistant's and then of the person's. So every kind of action can be asked for:
  on a row, a record, several targets at once. Texts lose control characters and direction marks
  as they are kept, so what the page shows is what goes.
- **The page is a press that is undone.** `GET /requests/{id}` runs the press as the person, dry, and
  shows what it was decided on: the row's name and values, the units, what the record holds now.
  Its `digest` names all of it, with the action's definition and what it goes to, keyed with the
  server's secret.
- **What the digest holds stands on the page in words, and the other way round.** The record is read
  through its history as the person, so row rules and masks hold: its key, its fields, the metric,
  the period and what narrows it. A field the change leaves out is shown as emptied, since a new
  version replaces all of them. A handler that may delete is shown as deleting. Where the record
  cannot be read there is no Approve, and an assistant that asks for one gets
  `assistants.record_unreadable`.
- **An approval names that digest, and is held to the values themselves.** The page is worked out
  again. The press then gets the same facts as it is decided, and throws where one of them is not
  what was shown. The request is marked in the transaction that queues the send or saves the
  record (`assistant_request_answer`), with its row locked, so two presses, or a press and a
  decline, count once. Before that row it locks the consent and the choices, and refuses where the
  assistant's level was lowered meanwhile. Whoever writes these tables keeps to that order: person,
  consent, choices, request.
- **Only the person's own browser session answers it,** not impersonated, from our own pages. The
  assistant that asked reads the outcome with `get_request`: the state and how far a send came.
  For everybody else there is no such request, in the same words.
- **The four are asked when it is asked for, shown, listed, answered and released.** A person who
  may no longer do it, or see its row, reads one sentence with no name in it. `audit_event` says
  which of the four said no.
- **Approved, it is a send of the person's,** `via` the browser and `asked_via` the assistant, which
  policies read as `via: assistant`. It always waits for a release, whatever its action needs, so
  the four are asked once more before it leaves.
- **A connection that ends takes its open requests with it.** They become `gone`, by a trigger on the
  consent and on every revocation, whoever ended it. Connecting again starts with none. They are
  in no backup, for the same reason.
- **`mb` asks for any action its person may run,** also one whose file names no level: it is no list
  of tools, and nobody loses a command. A connector needs `assistants: ask`.
- **A development stack may let it happen at once,** `MB_ASSISTANT_WRITES=run`. The api refuses to
  start with it unless `NODE_ENV` is development or test and the address is loopback.
- **No elicitation.** The connector keeps no session, so it does not know at a call whether the client
  can open a link by itself, and the answer that asks a client to do so makes it call the tool
  again, which would ask twice. The link is in every answer.

This stops being right when an assistant may change something by itself (M4), or when the connector
keeps sessions.

## Cerbos keeps no decision log

Cerbos logs a decision with the whole question it was asked. Since an action may
have a policy of its own, that question can hold what a person typed, columns of
a row and their email address. So the shipped config sets
`decisionLogsEnabled: false`, and `mb check` holds a project's config to it.
`audit_event` is the record of every decision: for `submit` it names the
policy, the fields and the row's columns, never a value or an address. The
access log stays on, which records each call to Cerbos without its content.

This stops being right if Cerbos can leave the attributes out of its decision
log, or if a decision is ever made that `audit_event` does not record.

## An assigned value may be a number

What a person or a service account is given under a name is a list of text, such as
`markets: [DK, SE]`, or one number, such as `refund_limit: 1000`. So one rule serves
everyone: `R.attr.fields.amount <= P.attr.refund_limit`, beside `min: 0` on the field
`amount`. Without the `min`, any negative amount passes the rule.

- **One finite number, at most 9007199254740991 either way**, which is what a double
  holds exactly. Postgres, the api and Cerbos then read the same whole number. There
  is no list of numbers. `access_valid_attributes` holds people's values to this, and
  the schema of `access/service_accounts.yml` holds a service account's.
- **Several assignments give the largest number**, as lists give their union: one
  more of the same kind adds to what somebody may do. So **an assigned
  number is always a ceiling: the most a person may**. As a minimum it would ask for
  more with each assignment, so a minimum is written in the policy. `mb check` warns
  where the condition of a rule in an action's own policy compares a typed value or a
  column with an assigned number that way round (`actions.assigned_minimum`). It reads
  plain comparisons, alone or joined by `&&` and `||`, and says nothing of a form it
  cannot read, such as a variable, a derived role or arithmetic.
- **Nobody is without a limit by accident.** Somebody with no number is refused by the
  rule that needs it, since Cerbos evaluates strictly. Access and
  `mb access people explain` show the number that holds and the assignment that gives
  it. They cannot know which numbers a policy needs, so one nobody gave is not listed,
  and both say that it refuses.
- **A name that is a number in one matching assignment and a list in another has no
  value.** Neither can be the meant one, and a rule about a missing value refuses. So
  here one more assignment does take away. A restriction behind a guard then goes the
  other way: `!has(P.attr.refund_limit) || R.attr.fields.amount <= P.attr.refund_limit`,
  or one on `type(P.attr.refund_limit)`, no longer holds the person to anything. So a
  policy never guards an assigned value, and never lets its absence allow.
- **What reads texts finds none in a number**: row rules, a field's `within`, page
  exports and the token of an app (`assignedTexts` in
  `apps/api/src/access/principal.ts`). A row rule on one gives no rows, and no number
  leaves for an app. Only Cerbos compares it.
- **A send that waits ends when its number is another one** at the moment it is
  taken (`action_send_take`), a higher one too, as for any other assigned value. The
  person presses again.
- **Going back below migration 0161 takes the numbers off the assignments**, and a
  notice names each assignment and what it loses. It refuses while a name is a number
  in one live assignment and a list in another, because the list would count again for
  whoever has both. It also refuses while an active assignment with a number has an
  address its person no longer signs in with, since no change of that one is accepted.

This stops being right when a right needs several numbers under one name, such as a
limit for each currency. Until then each has a name of its own.

## A project's own roles

People's provider-bound assignments live in Postgres and change through
Access or `mb access`. `access/assignments.yml` is refused, not a seed file.
Service-account declarations remain in `access/service_accounts.yml`.
The required `access_admin_guard` check reserves `admin/manage_access` for
exactly `admin`, so the database's counted last admin can still administer
access. It rejects conditional, wildcard and policy-overlay alternatives
it cannot prove safe. Other admin actions may be delegated explicitly.

Cerbos allows one resource policy per kind and version: a second
`resource: dataset` file fails to compile ("duplicate definition of
resource.dataset.vdefault"). A project adds a role by adding a rule to its
copy of these files, or a derived role they import, with a test beside the
others. They are not among the files mb manages (`managed_files` in
`metrics_book/init`), so a later change to the defaults reaches an existing
project only when someone applies it there, with `mb access policies sync`
and its `--dry-run` diff.
