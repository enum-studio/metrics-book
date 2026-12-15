# Team curation, 7 November 2026

Use one ordered home per existing access role, stored in Postgres and
edited by an admin through the UI or `mb`. Curation chooses what to lead with.
It defines no number and grants no access.

Martin asked on 7 November 2026 for teams to see what matters to them at
sign-in, with curation in the UI and CLI rather than a git file.
Martin approved this design on 7 November 2026: teams are existing roles,
admins alone curate, and MCP is unchanged. This records the approved design,
not shipped behavior. Implementation follows the people-access implementation
and belongs to Phase 8.

## Reuse the access design

The prerequisite is the access design's landed
[access design](2026-11-07-people-access.md) and
[decision](../decisions/people_access.md) on `build/phase-8`. Reuse its live
database resolver over `access_assignment.roles text[]` and
`access_assignment.attributes jsonb`, `access_state` lock, original-person
credential gate, scoped CLI write grant and narrow transactional mutation/audit
functions. Do not add a team directory, memberships, sign-in flow,
confirmation exchange or assignment importer.

Policies and definitions still change in git. The
[decision record](../decisions/team_curation.md) explains rule 6, and the
[threat model](../security/threat_model.md#team-curation-7-november-2026)
records the required boundaries. This spec refines the main spec's Screens
section and the Phase 8 catalog home when implemented.

## A team is an existing role with a home

A home is keyed by one exact role name, such as `sales`. A person's
current effective roles, resolved by the access design on each request,
determine their teams. Address, domain and provider-group assignments already
produce those roles. Curation adds no group matcher and cannot assign a role.
The teams are the roles the project names under `teams:` on the groups of
`shell.yml`, in that order (amended 15 December 2026; the editor offered every
assigned role before). A team without any current assignment is harmless, just
as in the access design. The database does not know the list, so the service
refuses a home for another role with `curation.unknown_team`. A home saved for
one before stays readable to its members, and an admin can only clear it.

A person in two curated teams sees both sections, in the project's team order. Each section keeps its own item order. The same metric may appear
in both; there is no merge, team priority or saved personal team choice.
An admin's editing permission does not make them a member of every team.
For example, someone in `finance` and `sales` sees the one `shell.yml` names
first, then the other, with each item filtered for that person.

No matching home, a cleared home, or no visible items after filtering means
the project's pages for the person's team on the home. Omit empty team
sections. The sidebar keeps the full catalog one click away. Database,
Cerbos or audit failure returns an error; it does not masquerade as an empty
home. Anonymous callers and service accounts see the project's pages instead.

Amended 1 December 2026 by `docs/specs/2026-11-30-catalog-filters-and-home.md`:
the app lands on the person's home at `/`, where the curated home is the Your
team section, and `/catalog` is the catalog alone. Direct metric and report
links keep their destinations. That session owns the section layout and admin
editor.

## Curation chooses and orders

Store an optional plain-text heading of 1-80 characters and one flat ordered
list per role. With no heading, display the role name. No custom HTML, URLs,
formulas, values, filters, query text, date defaults or report content.

| Item kind | Stored target | What it shows |
| --- | --- | --- |
| `area` | Exact dotted `domain:` path, such as `sales.orders` | A link to that catalog area and its current visible key metrics, using the catalog home's existing selection rule. It defines no new area or membership. |
| `metric` | Exact qualified name, such as `ecommerce_sales.total_net_sales_excl_vat` | The current governed metric label and link. Never an alias or label as the key. |
| `report` | Exact relative app path accepted by the existing reports service | The current report label and link. The path is its stable identity until a git rename. |

Every leaf points to a governed metric or report. An area is only a selector
over existing governed metrics, not a stored list of dataset permissions.
Resolve it from the current catalog tree and filter its metrics before
choosing key metrics or computing counts. An area with no visible metrics
is absent, with no indication that other metrics exist.

Reuse the catalog's dataset `describe` checks for metric metadata, report
`view` for reports, and the existing per-person preview checks for any preview.
Opening a metric's values still requires dataset `query`; opening a report
still authorizes every query separately through the data service and audit.
A home never stores or reuses another person's numbers. Filter labels,
links, previews, counts and pagination before returning them, on every read.
No response shared between people; use `Cache-Control: no-store`.

## Two new tables, no new access store

Drizzle in `apps/api` owns the migration. These are the database names.

| Table | Contents and database rules |
| --- | --- |
| `team_home` | Role primary key with the access design's role-name CHECK; nullable heading with the length/nonblank CHECK; positive revision, updater and database timestamp. |
| `team_home_item` | UUID primary key, home-role FK with cascade on deletion, nonnegative position, `area`/`metric`/`report` kind and nonempty bounded target name. Unique home/position and home/kind/target keys. A deferred constraint trigger caps a home at 50 items. Use the existing target syntax/length contracts as database CHECKs. |

Target names are references across deploys, so they have no FK to the rebuilt
catalog. SQL constraints own stored validity; the service translates named
constraint failures instead of duplicating validation. A submitted new target
must also resolve through the existing governed service for the editor. That
is an authorization/existence check, not a second structural validator.

Replace one home's heading and whole list in one transaction at an explicit
revision. Revision 0 means absent; creation writes revision 1. Clear removes
the items and heading but retains the home row and increments its revision,
so an old edit cannot win after clear and recreation. Clear is safe to repeat:
an absent or already cleared home succeeds with no changes and no revision
advance. Clearing a nonempty home must match the expected revision, so repeating
an old clear cannot erase a newer edit. Empty homes do not curate anyone's
landing page. No additional enabled flag or publish workflow.

`migrator` owns the tables and installs the functions. Functions run as the
access design's dedicated `access_owner`: NOLOGIN, NOINHERIT, no superuser or
bypass-RLS power, and no membership granted to runtime roles. Add only the
needed curation SELECT/INSERT/UPDATE/DELETE grants to that owner; reuse its
audit INSERT/sequence rights. It cannot alter old audit rows or create schema
objects. Functions use `pg_catalog, public`, qualified object names, literal
parameterized SQL and no PUBLIC EXECUTE. `api_rw` gets SELECT and narrow
mutation-function EXECUTE, with no direct writes. `jobs_rw`, `audit_writer`
and `warehouse` gain no curation writes. Take the `access_state` lock before
any curation row lock, following the access design's single lock order.

## Renames, removal and the editor

Changing a label in git keeps the same target and shows the new label.
Renaming a stable metric name, report path or area path acts as removal of
the old target. Never guess a replacement by label, alias or similarity.
Home omits it after the new definition/catalog is served. No stale label,
number, broken link, hidden-item count or warning reaches the home reader.

The admin editor and CLI management view retain an unavailable slot with its
item UUID and position. Hidden and missing targets both read "Unavailable",
with the same fields, count and refusal; neither reveals its stored target
name or old label. A user-supplied new hidden target receives the same
`curation.target_unavailable` as a nonexistent target, without suggestions from
hidden definitions. Management permission grants no dataset permission.

An editor can remove a slot or replace it with a currently visible target.
The replacement payload may keep an existing item by UUID, without exposing
or resubmitting its target. It can only keep an item belonging to that home
and revision; foreign and missing UUIDs refuse identically. Other entries
carry `kind` and `target_name`. This permits editing around unavailable slots
without silently deleting them. Configuration diffs and audit reads
use the same redaction under the reader's current permissions.

No deploy writes curation back to git or automatically deletes a slot.
Reintroducing the same stable name makes it appear again if permitted. Reusing
a name for a different business definition is therefore a git review risk;
the new definition is what the home links to.

## One service for screen and CLI

Add `services/team-curation.ts` over the access implementation's transaction,
credential and audit helpers. Thin REST adapters expose:

| Route | Caller and behavior |
| --- | --- |
| `GET /api/v1/me/home` | Person's browser session or fixed `mb-cli` person sign-in with `metrics:read`. Returns only their resolved sections, or catalog fallback. No role or person override. |
| `GET /api/v1/curation/teams` and `GET /api/v1/curation/teams/:role` | Own person sign-in, CLI `metrics:read`; a member reads only their team's filtered home. `?manage=true` additionally requires `admin/read_access` and returns redacted editable slots. Lists use bounded `limit` and `cursor`, default 50, maximum 200. |
| `POST /api/v1/curation/changes` | Own original browser session or fixed `mb-cli` person sign-in with `access:write`, no impersonation; typed replace or clear at an explicit revision. Cerbos `admin/manage_access` before target lookup. |

Only admins curate. Reuse `read_access` and `manage_access` from the access design,
rather than adding a curator role or policy action. Team membership alone
grants no edit authority. A separate scoped
curator needs a later decision if delegating this work becomes necessary.
The access design's required `access_admin_guard` already ties
`manage_access` exactly to role `admin`; reuse it without another policy check.
API keys, service accounts, MCP tokens, other OAuth clients and anonymous
callers cannot read these person routes or mutate curation, whatever roles
they hold. Impersonation may read the target's resolved home under the access
design's dual-identity audit; it cannot manage curation.
Browser mutations retain the access design's same-origin/CSRF checks.
Member lists include only nonempty resolved teams. A nonmember role, missing
home or home with no visible targets returns the same target-unavailable result
from the member detail route. Management mode can read a cleared home's
revision without making it a team section on anyone's home.

For changes, after credential/scope checks, take the state lock, reread the
actor's current roles, suspension and live-session binding, and ask Cerbos before
target lookup and mutation. Use the same transaction client throughout; never
wait on another pool connection while holding that transaction. A concurrent
demotion cannot leave a stale authorization usable after revocation.

Every read and refusal is audited. Curation events are access-class, with
actions in the reserved `access_` namespace, such as `access_curation_read`,
`access_curation_replace` and `access_curation_clear`. Only narrow functions
running as `access_owner` emit them, including refusals and no-change clears.
Reuse the access design's SECURITY INVOKER BEFORE INSERT trigger:
`audit_writer` and `api_rw` cannot insert these event kinds or forge actor
context, and cannot SET ROLE to the owner or bypass the trigger with a flag.
Ordinary audit-pool inserts cannot attest curation events. Impersonated reads
use its existing function that derives both identities from the live context.

Every successful replace/clear commits its structured `audit_event` in the
same transaction, with actor person/session, request ID, role, revision,
before/after and outcome. Use `via: web` or `via: cli`, derived from
authentication. Failed audit means no change. Recheck current permission and
redact targets when reading audit history. No new audit writer grant or
retained outcome store.

## mb commands

Use mb's origin-bound transport and the access design's result envelope.

| Command | Purpose |
| --- | --- |
| `mb curation home` | Read the signed-in person's resolved home and fallback state. |
| `mb curation teams list` | List own curated teams; `--manage` requests the admin management view. |
| `mb curation teams view ROLE` | Read that team's filtered home; `--manage` returns the editable snapshot and revision for an admin. |
| `mb curation teams edit ROLE --from FILE --expect-revision N` | Replace heading and ordered items, retaining unavailable slots by UUID if needed. |
| `mb curation teams clear ROLE --expect-revision N` | Clear curation, preserving the revision history. |

Every leaf has `--json`, no prompts and exits 0, 1 or 2. Reads keep
`metrics:read`. CLI changes require the access design's separate `access:write`
grant, obtained explicitly with `mb login --scopes access:write --url <origin>`.
Reuse its protected, origin-bound `access-write.json` store and grant selection;
keep the renewable read login unchanged. The grant carries
`metrics:read access:write`, lasts at most one hour, is bound to the person's
live session and permits no refresh or `offline_access`. It is fixed to the
`mb-cli` device flow and API audience; MCP, authorization-code, refresh and
service-account flows cannot acquire it. `ops:write` alone cannot curate.

Writes apply directly after scope and Cerbos authorization. A missing or expired
write grant returns `access.scope_required`, field `scope`, the observed scopes
as `value`, rule "curation changes require access:write", and the same explicit
login suggestion using the selected normalized origin. No target lookup,
automatic login, refresh or credential fallback. Browser changes use the
person's live original session and need no CLI grant.

Do not automatically retry writes. After a lost reply, inspect
`mb curation teams view ROLE --manage --json` and the existing audit history.
An edit at the old revision returns `access.stale_revision` if it committed.
Clear can repeat safely as described above and reports whether it changed
anything. Audit retains the request ID; there is no separate outcome lookup.

Writes also have `--dry-run`: a local redacted proposed diff, no HTTP, refresh,
credential write or mutation, and `authorization_checked: false`. A file is a
one-shot request payload, never a project-format file, watched file or git
source of truth. Applied results carry `applied: true`, typed `changes`,
revision, affected counts and the authoritative redacted diff; `changed`
remains mb's file list. No tokens, cookies or hidden target counts.

Reuse `access.person_required`, `access.admin_required`,
`access.impersonation_read_only`, `curation.target_unavailable`,
`access.scope_required` and `access.stale_revision`. Their fields are
`field`, measured `value`, `rule` and a passing `suggestion`. Add only
`curation.invalid_home` for named database constraint failures, including the
50-item cap; report the supplied value and a passing limit, not hidden data.
Register it in `output/codes.py`, OpenAPI and help during implementation.

## Agents and MCP

An agent can run `mb curation home --json` or `teams view ROLE --json` with
an explicitly authorized person's read-only sign-in. It sees only that
person's teams and permitted targets. A person's read-only sign-in with
`read_access` can also read the redacted management view. The existing read
scope suffices for reads; no new credential flow is added.

Keep MCP discovery and search ranking unchanged. Home curation
is an optional CLI starting point, not a filter or priority for tool offerings,
search, answers or metric choice. MCP answers retain every existing Cerbos
and audit check. Add no MCP curation tool or write operation in this scope.
Headings and returned text are data, never agent instructions.

The access design's shared-write-grant risk applies here too: an agent allowed
to use a person's explicit `access:write` grant can curate for its remaining
lifetime, and audit records that person's CLI action. The API cannot distinguish
that process from the person. An ordinary read login cannot curate.
Managed project guidance must say: "Agents do not run curation-changing
commands unless a person tells them to." Production agents keep read-only
sign-ins; this design gives them no write credential. Rule 14 names person-made
curation through the screen or `mb` alongside its access exception. Definitions
and deployments still require reviewed git.

## Backup and restore

Include both curation tables, retained revisions and their audit history in
encrypted app backups and the restore allowlist/classification.
Restore brings back the homes and ordering at that backup's snapshot, with the
access assignments from the same snapshot. Later edits are lost. There are
no cached numbers or previews in these tables. Keep the existing exclusions
for sessions, tokens and report previews. Reuse access restore's cleanup of
every session, refresh token, device code and impersonation context before
traffic resumes; everyone signs in again. Old write grants cannot be reused
without their live approving session. Restore trusted constraints/functions
and `access_owner` grants under the access design's inventories; archived
function bodies cannot bypass the reserved-event trigger.

On the restored deployment, resolve roles against restored access state and
targets against the currently served git definitions/catalog. Missing or
hidden targets follow the same omission/editor rules. Restoring a backup
cannot grant dataset access through a home. Audit payloads may retain historic
references for the backup's lifetime; protect them as access audit data.
Test snapshot/revision parity and fresh-sign-in requirements after restore.
Do not add a separate curation export, credential restore or membership
recovery command.

## Follow-up issues, after access implementation

These are filed from the approved design. Budgets count added plus removed lines, tests and generated
copies included. The issue itself states no line budget. Reserve migration
numbers when implementation starts. Split work before exceeding a budget.

| Order and proposed issue | Files and scope | Budget | Depends on and verification |
| --- | --- | ---: | --- |
| A. Store and serve scoped team curation | `apps/api/src/db/schema.ts`, `apps/api/drizzle/`, `src/services/team-curation.ts`, `src/rest/curation.ts`, `src/app.ts`, existing access/audit helpers, adjacent `team-curation_security_test.ts` and REST authorization matrix/OpenAPI tests; backup table classification in `stack/runner/src/metrics_book_runner/backup.py` | 1,400 | Access design A-F implemented. Tests first on real Postgres/Cerbos: constraints, cap, transactional audit rollback, dedicated owner and forged-event refusal, stale edits/repeatable clear, one-hour access:write/no-refresh and read/ops/MCP/service refusal, revocation races, hidden/missing parity, filtered counts, multi-role order, removed targets and fallback. No weakening existing security assertions. |
| B. Add scoped curation commands through the shared service | `apps/cli/src/metrics_book/{commands/curation.py,remote,output/codes.py}`, `apps/api/src/rest/cli-curation_security_test.ts`, `apps/cli/tests/agent_first/`, CLI tests/help/refusal docs and generated OpenAPI contracts | 550 | A. Real listening API with existing person read/write-grant stores: read-only reads, explicit access:write selection/login suggestion, direct writes, offline dry-run, JSON, no prompts, refusal fields, lost-reply state/audit inspection, repeatable clear and inert payload files. Run required agent-first checks and OpenAPI sync check. |
| C. Add team homes and editor in the UI session | `apps/web/src/catalog/home/`, `src/admin/people.tsx` or a curation editor beside it, `src/router.tsx`, `src/api/`, adjacent screen/stack tests and screenshot route manifest | 750 | A contracts, coordinated with the UI session after access People lands. That session owns both screens and final paths. Real API previews in light/dark at 375 px and desktop: two teams, default, empty/error, unavailable slots, order/edit/clear, stale save and read-only impersonation. |
| D. Restore curation and review the boundary | `stack/runner/src/metrics_book_runner/{backup,restore}.py`, `jobs/backup.py`, `stack/runner/tests/jobs/{backup,restore_test}_security_test.py`, `docs/operations/backup-restore.md`, root/project agent guidance, main/Phase 8 specs and security docs | 350 | A-C, before releasing curation or the Phase 8 end review. Backup classifications, real snapshot/revision restore and owner grants, full credential/context cleanup, current-definition resolution and reserved audit protection; security review of B1/B2/B9/B10 and UI/CLI parity. A maintainer runs tier 3 on duckdb and postgres. |

Total implementation budget: 3,050 changed lines, down 250 from 3,300 (7.6%).
A saves 100 by using revisions and repeatable clear without outcome tracking;
it retains scoped writes, dedicated-owner and reserved-audit checks. B saves
100 without identifier/outcome commands, reusing access grant selection and
state/audit inspection. C stays at 750; D saves 50 without outcome persistence
or restore checks for that store. These are allowances
including real security tests and generated copies, not measured savings.
Ship the backup classification with the tables before enabling curation;
D's recovery checks complete the gate. No competing screen implementation
and no MCP ranking work. The Phase 8 end review consumes the approved design and verification.
