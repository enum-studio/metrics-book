# People and access, 7 November 2026

Admins manage people's access in Postgres through People or `mb`. Cerbos
policies remain in git. Martin chose that ownership on 7 November 2026,
then confirmed that a person must have the same access controls in the
CLI. On 7 November 2026 he approved the design at `31c3b34f` with three cuts:
"Yes, cut them". CLI changes apply directly, the unreleased project format
changes in place, and impersonation is browser only. The design below records
that approval. A-E now have implementations. The
[threat model](../security/threat_model.md#approved-access-boundary-7-november-2026)
records current behavior, verification and differences from this dated design. In particular,
the global identity-lock requirement below is broader than the implemented
admission and protected-identity locks. Do not read this historical requirement
as evidence that every credential write takes the singleton lock.

The security revision after `44b243bb` adds an explicit one-hour CLI write
scope, protected columns and audit event kinds, a single lock order and a
policy invariant for the last-admin guard. It also takes all six requested
cuts. No browser confirmation flow, project-version change or CLI impersonation
is added.

## Start from what ships

`apps/api/src/access/project-access.ts` reads `access/assignments.yml` once
at startup. It unions every matching rule's roles and attribute values.
`auth/auth.ts` checks admission before creating a user and session.
`auth/authenticate.ts` rechecks the live session, credential binding and last
sign-in facts on each request against those loaded rules. Google, Microsoft
and generic OIDC are the production sign-in methods. Password sign-in is off;
passkeys and an email sender do not ship. Dev sign-in has two existing locks.
`auth/oauth.ts` gives ordinary CLI logins `metrics:read` and an idle-day refresh
window that can renew with daily use. That read login must never change access.

`services/admin-people.ts` already powers people, address-only access tests
and service-account reads. `rest/admin-people.ts` is its thin adapter. Keep
those reads and their privacy controls. Extend them rather than introduce
another people directory. Existing reads use Cerbos `admin/read_audit`.

Read against the installed `better-auth@1.7.12`, especially
`dist/plugins/admin/{admin,routes,schema,has-permission}.mjs` and
`dist/plugins/organization/{types.d.mts,routes/crud-invites.mjs}`:

| Upstream facility | Recommendation |
| --- | --- |
| Admin `setRole` stores comma-separated `user.role` and uses plugin permissions | Do not use it as the assignment store. It cannot represent domain/group rules or pre-sign-in addresses. No public set-role endpoint. |
| Admin impersonation uses `internalAdapter.createSession` with `impersonatedBy` and an expiry, plus signed original-session cookies | Call the internal adapter after Cerbos allows the actor. Set a 900-second hard expiry and reuse Better Auth's cookie helpers. Do not call the plugin's role-based endpoint. |
| Admin ban fields and session revocation | Keep `banned` and `ban_reason` semantics. Audited functions suspend/unsuspend; the existing admission step checks suspension. No timed ban or automatic unban. Unsuspend restores eligibility, not old sessions. |
| Organization invitations have expiry, cancellation, acceptance, membership and an optional mail callback | Do not install organization for a single deployment's address assignment. It requires an organization/member model and a separate acceptance step. No standalone invitation primitive fits this admission model. |

The versioned [admin source](https://github.com/better-auth/better-auth/blob/v1.7.12/packages/better-auth/src/plugins/admin/routes.ts)
and [invitation source](https://github.com/better-auth/better-auth/blob/v1.7.12/packages/better-auth/src/plugins/organization/routes/crud-invites.ts)
support these choices. Organization email delivery is an application callback,
not a sender supplied by Better Auth. Its verified-email gate must be set
explicitly if organization invitations are ever adopted.

Keep `auth/routes.ts`'s exact method/path allowlist and every
`/api/auth/admin/*` endpoint closed. The service uses the internal session
adapter, not the admin plugin's permission resolver. No `user.role` projection
or plugin role bypass is needed. Register only the suspension and impersonation
fields required by those primitives. Check suspension in the existing admission
step and on every credential use. No create-user, password, delete-user or raw
role-management endpoint is added.

## Store assignments in the app database

Drizzle in `apps/api` owns the tables, constraints, triggers and grants.
Names below are the database contract. All writes use literal SQL
with parameters. Translate named constraint failures into stable refusals;
do not repeat their validation in TypeScript or Python.

| Table | Contents and database rules |
| --- | --- |
| `access_assignment` | UUID, exactly one of `email`, `domain`, `idp_group`; required provider text, `roles text[]`, `attributes jsonb`, state, revision, creator, creation/acceptance/revocation times, accepted user FK and optional template provenance. CHECKs preserve matcher syntax, public-mail-domain refusal and ASCII-only address folding. A unique live matcher/provider key refuses duplicate creates. State is `pending`, `active` or `revoked`; only an address can be pending, with `expires_at` at most seven days after creation. Pending claims grant nothing until accepted. A protected claim kind distinguishes ordinary invites from local bootstrap/recovery; only local functions can set the latter. |
| `access_state` | One deployment row, revision and initialized marker. Every identity/access write takes this row's lock first, including Better Auth sign-in. Recovery never clears initialized. |
| `access_impersonation` | UUID, actor and target user/session IDs, start and hard expiry, end time/reason, unique impersonated session. CHECKs refuse equal actor/target and lifetimes above 900 seconds. No token values. |

CHECKs require a nonempty, one-dimensional role array of non-null snake_case
names, and a JSON object whose attribute values are arrays of strings.
Named immutable SQL helpers enforce the element shapes inside CHECKs.
Empty attribute arrays survive; `__proto__` remains a data key. There are no
role/attribute child tables. Unknown role names grant nothing in Cerbos.
Provider IDs are ordinary nonempty text matched to the configured sign-in
provider. No provider registry or sync is needed. An unconfigured provider
cannot prove a sign-in; its assignments grant no new admission. Provider
availability is outside the last-admin database guarantee.

SQL functions centralize normalization and matching. Provider facts keep
their existing proof rules and 24-hour freshness limit: verified
address at that sign-in, verified organizational domain, provider-bound groups,
256-group cap, no Unicode folding onto another person's address.

Resolve assignments and attributes from Postgres on every sign-in and every
authenticated request, including browser, CLI, MCP, result pages and CSV links.
Do not cache a role in a JWT or session for data decisions.
Database failure refuses with 503. Removing one rule leaves other matching
grants; People and the CLI show that union before a change. Suspending the
person overrides every matching assignment and ends all sessions/connections.
Pending, expired and revoked address assignments grant no role except during the
atomic admission described below. Accepted invitations leave lasting address
assignments until revoked. Domain/group rules apply immediately to proved facts.

The database refuses a transition that leaves no active direct admin after
initialization. Count distinct, unbanned users with a verified sign-in and an
active address grant containing `admin`, matching that user's verified provider.
Pending invites, service accounts and domain/group grants do not count as
the recovery anchor.
A deferred constraint trigger checks the final transaction state while holding
`access_state`'s lock. Concurrent demotions, suspensions, address renames and
assignment revocations cannot each remove a different last admin. The service
does not race a separate count query. Swapping admins is one transaction.
IdP availability is outside this guarantee; local recovery handles lockout.

### Functions and column grants

`migrator` owns the tables and installs the migration. Access functions run
as a dedicated `access_owner` role with NOLOGIN, NOINHERIT, no superuser or
bypass-RLS power and no membership granted to runtime roles. Their fixed search
path is `pg_catalog, public`; object names are qualified, SQL is literal and
parameterized, and PUBLIC has no EXECUTE. The owner has only the needed SELECT,
assignment/state/context writes, suspension-column updates, session/token/code
revocation and audit INSERT/sequence rights. It cannot alter old audit rows,
create schema objects or change unrelated app data. Local recovery is executable
only by the trusted local operator connection, never `api_rw` or `jobs_rw`.

Revoke the table-wide INSERT/UPDATE on `"user"` granted by
`0003_better_auth_tables.sql`. Grant columns explicitly for Better Auth's
identity/profile facts and preferences: name, email, email_verified, image,
updated_at, email_verified_at_sign_in, domain_verified, groups, provider and
theme; INSERT also permits id and created_at. Neither grant includes `role`,
`banned`, `ban_reason` or any `banned*` field. Only audited functions change
suspension. Do not add or use `ban_expires`; no automatic unban handler runs.
If a generated compatibility column exists, leave it ungranted and constrain
it to NULL. The internal adapter must not include protected fields in its
ordinary user writes. Register suspension fields as non-client input.

`api_rw` reads access state and executes narrow functions; it has no direct
assignment or suspension write grant and no generic audit INSERT. `jobs_rw`
cannot change access. User email/fact updates share the last-admin guard.
The API remains trusted to authenticate the person and obtain Cerbos's decision;
database structure cannot prove HTTP authentication happened.

### One lock order, including Better Auth

Every path takes the `access_state` row lock before any user, assignment,
account, session, token or device-code row lock, then appends audit last.
This includes admin writes, invite admission, bootstrap/recovery, sign-out,
token issuance/revocation and Better Auth's own user insert/update. All such
writers serialize behind that first lock, so no path can hold an identity row
while waiting for it. Reads do not take row locks and use the existing deadlines.

Keep `auth.ts`'s adapter transactions enabled. The transaction-bound adapter
acquires the state lock at transaction entry, before the first user INSERT,
and passes the same client through admission hooks and invite activation.
A BEFORE STATEMENT trigger on writes to the listed identity/access tables
enforces state-first ordering for direct SQL and standalone adapter writes,
before PostgreSQL takes tuple/unique-key locks. Acquiring it only in a user
row trigger or after Better Auth inserted the user is too late.

Admission never opens another pool connection while holding that transaction.
Nested adapter transactions reuse it, with savepoints if needed; they must not
start a second transaction that waits on the first. The singleton lock also
serializes later row locks, so sign-in and admin writes cannot invert their
orders. Test a first-time Better Auth user INSERT against concurrent invite
acceptance, revocation and suspension on real Postgres, with bounded completion.

## Invite without introducing another sign-in method

Recommend no invitation email in Phase 8. There is no configured sender today.
People and `mb` return the deployment's normal `/sign-in` URL, provider, expiry
and `email_sent: false`, `delivery: manual`. The admin shares that information.
No sender means the same explicit result, not a pretend delivery or a failure.
Adding mail later needs a separately configured sender and guarded delivery;
it is not part of this change. No new password, magic link or invitation token.

An invite creates a pending address assignment with a 7-day expiry, using the
admin's chosen provider and roles. At that address's first verified sign-in
through that provider, admission takes the state lock first and atomically
creates or updates the user and activates the assignment, recording acceptance.
This happens before the usual no-assignment refusal; do not create users first
and hope to authorize them later. The provider's signed facts prove ownership.
The expiry check uses the database clock, even before cleanup runs.
Creating an address assignment for someone with no user row follows this
invitation path too. A database constraint trigger refuses an active new
address grant without the matching person or pending invitation.

Revoking a pending assignment makes the invitation unusable immediately.
Re-inviting an expired address revokes the expired row and creates a new
pending assignment atomically, under the unique live-matcher key. Re-inviting
a revoked address creates a new assignment and audit history.
Revoking an accepted invitation revokes that same address assignment;
the preview says if other rules still grant access. To block all access, use
suspend. An address with an existing user is managed as an assignment change,
not a pending invite. A person already admitted by a domain/group rule can
accept a matching pending invite at their next sign-in. Acceptance and
revocation serialize on the same lock; a revoked invite cannot win the race.

## One service for People and mb

Extend `services/admin-people.ts` for reads and add
`services/access-management.ts` for changes. Browser REST and CLI REST
adapters call this same service with the authenticated principal, expected
revision for edits and request ID. Cerbos gets the current database roles. Add explicit
`admin` actions `read_access`, `manage_access` and `impersonate`; only the
`admin` role receives them in the default policies. Keep policies and their
tests in the project's git repository. Existing `read_audit` is unchanged.

The last-admin guard counts the literal role `admin`; Cerbos must agree that
this role, and only this role, permits `admin/manage_access` for an eligible
person. Add a policy suite testing admin allow, non-admin/custom-role deny,
multiple roles and differing attributes. Add required `mb check` rule
`access_admin_guard`, which cannot be disabled. It requires a single unscoped
default admin resource policy with one unconditional `manage_access` allow
for exactly `[admin]`. Reject any other rule, wildcard action, derived-role
reference, principalPolicy, rolePolicy or scope overlay that could alter that
decision, including a conditional denial of admin. Reject policy forms the
check cannot prove safe. The ordinary Cerbos compile/tests still run.
Other explicit admin actions may be delegated in git. `mb build` runs this
check; the deployed policies are the reviewed, tested files, with no live reload.

Keep `GET /api/v1/admin/people` and `POST /api/v1/admin/access-test`.
Add reads under `/api/v1/admin/access/{assignments,invitations}` and
one `POST /api/v1/admin/access/changes` that applies a typed change directly.
Browser impersonation has cookie-only start/stop endpoints; stop only ends the
caller's context. OpenAPI lists each credential and refusal explicitly.

Before looking up a target, every change requires a real person, a live
original sign-in session, no impersonation, and Cerbos permission for that
action. API keys, service accounts (even with `admin`), MCP tokens, anonymous
callers and OAuth clients other than the fixed `mb-cli` cannot change access.
A route without access returns the same result, count and error for a hidden
target and a missing target. Audit the refusal without
disclosing target existence. Browser mutations retain same-origin/CSRF checks.
Access responses are `no-store`.
After credential/scope checks, the service takes the state lock in its
transaction, rereads the actor's roles, suspension and live-session binding,
and asks Cerbos before applying the change. The same client reaches the
mutation and audit functions, so a concurrent demotion cannot leave a stale
allow usable after revocation.

### Separate CLI read and write grants

Read commands keep `metrics:read`. A CLI access mutation additionally requires
`access:write`, explicitly requested with
`mb login --scopes access:write --url <origin>`. Follow the existing `ops:write`
device-flow shape: fixed `mb-cli`, API audience only, at most one hour, bound
to the approving person's live session, no refresh token and no offline_access.
The issued grant carries `metrics:read access:write`, without changing the
separate renewable read login.
Reject this scope on refresh, authorization-code, client-credentials and MCP
flows; an ordinary read refresh cannot add it. Scope is checked on every write
beside current database roles, suspension, session and Cerbos authorization.

Keep the ordinary read login. Store the separate grant in the existing
origin-bound protected credential-store pattern as `access-write.json`;
`mb access` writes select it without upgrading or refreshing the read login.
An `ops:write` grant alone cannot change access. Do not require per-change
approval or spend the grant after one command: it lasts until its expiry or
revocation, within the one-hour ceiling.

Without the scope, exit 1 with `access.scope_required`, field `scope`, the
observed scopes as `value`, rule "access changes require access:write", and
suggestion `mb login --scopes access:write --url <origin>`, using the selected
normalized origin. The server returns the same refusal to a valid read token
without looking up the target. The command neither starts login nor falls back
to another credential. An expired write grant gets the same login suggestion.

### Apply changes as the signed-in person

People applies a change when the admin submits it. An `mb access` change
applies at once with the admin's own live `access:write` grant, through the
same service, Cerbos decision and transaction. The committed audit row
names the person and records `via: web` for People or `via: cli` for mb.
These access events add `web` to the existing audit vocabulary; unrelated
browser events retain their current `browser` value. Derive the access event's
`via` from the verified browser session or fixed mb-cli token, not request data.

Rule 14 keeps "No agent holds a production credential that can write."
The one access exception is a person changing access through People or `mb`
with their own sign-in, never an agent credential. CLI changes require the
explicit, short-lived write grant; browser changes use the person's own session.
Definitions and deployments still reach production through reviewed git.
The project's managed `AGENTS.md` block must say: "Agents do not run
access-changing commands unless a person tells them to." Read commands need
the caller's usual permission. Service accounts, API keys and MCP credentials
never gain access-write authority, even when they carry the admin role.

Accepted risk, approved by Martin on 7 November 2026: an agent a person lets
run `mb` with their explicit `access:write` grant can change access for that
grant's remaining lifetime, and the audit shows it as that person's CLI action.
The ordinary read login cannot do this. The API cannot distinguish a process
using the person's write grant from that person.
The managed agent instruction is a conduct rule, not a credential boundary.

### CLI shape and result contract

Copy gh's noun/subcommand shape and explicit flags, as in
[`gh org list`](https://cli.github.com/manual/gh_org_list) and
[`gh api`](https://cli.github.com/manual/gh_api). gh exposes team/invitation
operations through API resources; do not invent a `gh team` precedent.
Use mb's existing result and origin-bound transport rather than gh's exit codes.

| Command family | Operations |
| --- | --- |
| `mb access people` | `list`, `view ID`, `suspend ID --reason TEXT`, `unsuspend ID` |
| `mb access assignments` | `list`, `view ID`, `create --email ADDRESS\|--domain DOMAIN\|--idp-group GROUP --provider ID --role ROLE`, `edit ID`, `revoke ID` |
| `mb access invitations` | `list`, `view ID`, `create --email ADDRESS --provider ID --role ROLE`, `revoke ID` |
| `mb access test --email ADDRESS` | Read-only conditional match report; preserves the current address tester's privacy. |

Repeat `--role`; accept attributes as a JSON file using the existing wire
shape. `edit` replaces the displayed rule at an explicit revision, rather than
quietly stacking another grant. Lists use `--limit` and `--cursor`. Every leaf
has `--json`, no prompts and mb's 0/1/2 exit rule. A successful mutation exits
0 with `applied: true` after commit. Impersonation is available only in People;
the CLI manages people, assignments and invitations.

Writes have `--dry-run`: a local redacted proposed diff, no request, refresh
or mutation, and `authorization_checked: false`. The applied result gives the
authoritative before/after diff. Include stable IDs, revisions,
affected counts, expiry and the actor in results; never tokens or cookies.
Changed database objects have typed IDs in a dedicated `changes` field;
`changed` remains mb's file list. Register refusal codes in `output/codes.py`
and the docs: `access.person_required`, `access.admin_required`,
`access.scope_required`, `access.stale_revision`, `access.assignment_exists`,
`access.last_admin`, `access.self_suspend`, `access.invitation_expired`,
`access.target_unavailable`,
`access.impersonation_read_only` and `access.recovery_local_only`.
Each has `field`, measured `value`, `rule` and a passing `suggestion`.
`access.target_unavailable` uses `field: "person"` and a null value for both
hidden and missing people or assignments.
Do not automatically retry writes. After a lost reply, read the assignment or
person and its audit history. The unique live-matcher key refuses duplicate
create with `access.assignment_exists`; an edit must match its expected revision
or returns `access.stale_revision`. Revoke and suspend are safe to repeat and
report whether they changed anything; a repeated suspension does not extend a
timer. Unsuspend is likewise a repeatable explicit action. There is no separate
operation identifier or outcome store. Audit retains the existing request ID.

Agents use an explicitly authorized person's `mb` login
to run `mb access people list --json`, `assignments list`, `invitations list`
and `test`. They run access-changing commands only when a person tells them to.
No service-account or MCP access to people's addresses is added.
One service account does get names: the one an app's file names, which reads the id, name
and permissions of the people who hold a permission in that app
([D10 of the apps spec](2026-12-23-apps-and-their-contracts.md)). It never gets an address,
also not where a sign-in stored one as the name.
An agent without that permission gets a refusal; it cannot infer counts.

## Bootstrap and recovery on the server

Recommend `mb init --admin-email ADDRESS --admin-provider ID` record nonsecret
bootstrap metadata in the project's ignored `.metrics_book/state/` only.
It must not write an assignment into git or bake it into a reusable image.
The generated instructions tell the operator to run
`mb access bootstrap --email ADDRESS --provider ID --json` locally on the VM.
It stages one pending first-admin address grant using the migration-installed
local database function. No network bootstrap route, open-first-user window,
bootstrap password or browser choosing the first admin.

The local command uses the server's existing trusted launch mechanism to
deliver the local operator connection's credential as environment variables.
The called functions still run as `access_owner`, not as the connecting role.
It never reads a secret file, accepts a database password flag or prints a
credential. It has no `--url` or remote transport. A deployment ID and OS
operator identity are recorded. Only the uninitialized state permits bootstrap;
two starts serialize, and a live claim makes another call refuse. The operator
can replace an expired bootstrap claim under the same lock. First start stays closed
until bootstrap is staged and that address proves ownership through the
chosen provider. The first accepted admin initializes the last-admin guard.
Bootstrap expires in seven days; the local first-admin command can replace an
expired claim before initialization.

`mb access recover-admin --email ADDRESS --provider ID --reason TEXT --json`
is the explicit local escape when no admin can sign in. It requires initialized
state and adds a pending direct admin claim there, with the operator, reason,
provider and expiry. Preserve every existing admin and assignment. It never
returns the deployment to uninitialized state or exempts the transaction from
the last-admin guard. Pending claims do not count as active admins.

After verified sign-in through that provider, the claim becomes an active admin
grant in the same transaction. If the matched person is suspended, only this
operator-authorized claim permits the audited admission function to unsuspend
them. It neither creates an unverified user nor issues a session in the local
command. Recovery ends existing browser impersonations through the same audited
functions. It does not run on startup or failed login, and does not repair an
IdP. A known-good initialized database already retains a counted anchor even
when its person cannot sign in. If corruption removed every counted anchor,
refuse recovery and restore valid state; do not turn off the guard to repair it.

These local commands have `--dry-run`, `--json` and no prompts. An agent must
not receive the operator credential or run them on production. Read-only
verification can report whether initialization is pending, without addresses.
Recovery is a B10 operator power, not an admin or agent API feature.

## Impersonate for reading only

Impersonation is browser only. Start and stop require a signed browser
session; CLI, API-key, service-account and MCP credentials cannot use them.
Refuse self-impersonation, nesting and anyone Cerbos permits any action on
the `admin` resource, not just someone with a role named `admin`. Check every
declared admin action, including manage_credentials, revoke_connection,
read_audit, read_access, manage_access and impersonate, using the target's
current roles and attributes. Recheck this on every impersonated data request;
a later admin grant ends impersonation. Refuse suspended, unassigned or missing
targets identically. The actor must be a current admin allowed by Cerbos
`impersonate`; the target's last provider facts are used, never invented.
After the actor's Cerbos decision, create the target session through Better
Auth's internal adapter with `impersonatedBy` and an explicit expiry; use its
cookie helpers for the signed original-session cookie and Exit. No projected
plugin role or call to the role-based impersonation endpoint is needed. A
15-minute hard limit also ends when the original session expires or is revoked,
the actor loses admin, the target loses admission or either person is suspended.
Check both people and sessions on every request, without sliding the deadline.

While impersonating, Cerbos sees only the target's roles, attributes and ID.
The actor's identity is audit context, never a union of privileges. Data and
authenticated session-context requests, including denials, audit both people.
Data requests retain their existing per-resource Cerbos checks. Static code
requests need no extra policy or data audit. The authenticated shell context
enforces expiry and supplies the banner before any data screen loads:
"Impersonating ADDRESS. Read only." and Exit, with actor,
target and remaining time from the server. Every screen and frame must show
the context. No CLI credential or response carries an impersonation context.

Use an explicit operation allowlist, not HTTP verbs: query POST is a read.
No preferences, connections, credentials, jobs, OAuth/device approvals,
invitations, role changes or other product mutations while impersonating.
Block fresh token issuance and bearer CSV-link creation. Authenticated result
pages and CSV downloads recheck the impersonation and audit both people;
no downloadable capability outlives it. HTTP paths directly into Better Auth
must enforce these restrictions too. Refused writes record the attempted
operation. Ending impersonation and signing out are the only control exits.
Specifically block `GET /api/auth/list-sessions`, `POST /api/auth/revoke-session`,
`POST /api/auth/revoke-sessions` and `POST /api/auth/revoke-other-sessions`.
They would expose or revoke the target's real sessions; they are not control
exits. The rule applies before the request reaches Better Auth's served routes.

Stop ends only the caller's browser impersonation, so an expired or demoted
actor can always exit. Exit uses Better Auth's cookie helpers when the original
session is still valid; otherwise clear impersonation cookies and go to sign-in.
An expired target cookie must not trap Return behind target admission.
Impersonation ends at its hard expiry on the next authenticated request.
Entry middleware resolves the signed context before ordinary session admission,
records the end once under the state lock and refuses further target reads.
There is no end-reconciliation task. If the browser never returns, the recorded
start and expiry show the limit; no end event is invented for an unseen request.

## Record every change and both people

Extend `audit_event` with nullable `actor_person_id`, `actor_session_id`,
`impersonation_id` and structured before/after metadata. The
existing principal fields remain the effective person, and existing rows
remain readable. Changes record the admin as actor and principal; a target
is the resource. Impersonation reads record target principal plus actor.
Access mutations record `via: web` or `via: cli`. Keep client ID, request ID,
current roles, decision and outcome. Never record session tokens, cookies,
invitation secrets or headers.

Audit access changes and refusals, invite creation/acceptance/expiry/revocation,
role/attribute changes, suspend/unsuspend, bootstrap/recovery, and impersonation
start/end. End reasons include return, sign-out, timeout and access revocation.
Record an observed end once, including expiry or a lost permission on the next
authenticated request. Denials and service failures are recorded too.

For a mutation, commit its audit row in the same Postgres transaction as the
change. The existing audit pool writes independently and cannot provide that
atomicity. Use `access_owner`'s narrow mutation functions that append the
structured audit row with a fixed search path and cannot alter old audit rows.
Do not grant `api_rw` generic INSERT/UPDATE/DELETE on `audit_event`.
Keep `audit_writer` insert-only for ordinary data events. A SECURITY INVOKER
BEFORE INSERT trigger rejects rows whose action is in the reserved `access_`
or `impersonation_` namespaces, or which carry actor/impersonation context,
unless `current_user` is the dedicated access-function owner. Only those
functions emit the reserved events, including refusals, bootstrap/recovery and
impersonated reads. The latter function derives both identities from the live
context; it does not accept arbitrary actor fields. Neither `audit_writer` nor
`api_rw` can SET ROLE to that owner or bypass the trigger with a session flag.
Do not use a SECURITY DEFINER audit trigger that makes every caller look like
its owner. Test forged rows directly as both runtime roles.
Every event attesting access changes uses those reserved names; audit readers
must not treat an unreserved lookalike action as access-change evidence.

Session creation and suspension changes use the same transaction-bound adapter
and client as their audit functions. A separate audit pool insert after commit
is not sufficient. No cookie is published before commit. After an uncertain
reply, inspect current state; duplicate creates refuse, revision-checked edits
cannot apply twice, and revoke/suspend can repeat safely.
Impersonated session hooks use the dual-person audit path, not an ordinary
sign-in event that omits the actor.

## Change the project before the first release

No core version has been released and no outside project uses
`access/assignments.yml`. Change the current project format in place and keep
its format number. Rule 16 protects existing projects; there is no released
core or outside project to migrate here. Do not build an upgrade path for this
unreleased file. App tables still have their normal Drizzle migrations.

The template and `examples/ecommerce` drop `access/assignments.yml`. Remove
init's bundled assignment asset and update project schemas/checks, generated
AGENTS guidance, build/Dockerfile COPY lists and asset sync together.
`mb check` refuses a leftover file with stable code `project.assignments_retired`,
field `access/assignments.yml`, and suggestion: "Delete access/assignments.yml
and use mb access to manage people's access." Startup refuses it too. Neither
command reads it as live access state. These are implementation changes; this
documentation issue leaves the files and tests untouched.

The dev harness creates its fixed `dev@metrics-book.test` admin through the
local first-admin command. Preserve both existing locks: `NODE_ENV` must be
`development` or `test`, and `ALLOW_DEV_SIGN_IN=1`. Never seed the dev admin
on production startup. Monitoring and preview bootstrap use that database grant.
Backups include assignments, bans and the initialized state. Before reopening
traffic, restore drops all sessions, refresh tokens and device codes, and
clears impersonation contexts. No restored pending login can mint a fresh token.
Every person signs in again; session-bound issued tokens fail without their
session. This restore-only credential cleanup does not disable the admin guard.
Update restore's explicit table/function/constraint inventories and rebuild
trusted guards before traffic opens. Preserve its isolation and refusal of
archived function bodies; do not broaden restore-role privileges to the live
database or let a restored function bypass the reserved-event trigger.

The ecommerce access policy/test examples and any installed assignment rows
carry template provenance. Normal template install/remove does not connect
to production or change database access. Template removal removes labelled
files, leaves the deployment's people intact, and still passes `mb check --all`
without a template, assignment file or live database. A live role that no
remaining policy grants is harmless and visible in People.

## Rules, tests and approval

Update the main spec's tenancy row, source-of-truth and schema sections,
sign-in/admission, Cerbos action table, security attacker table, CLI reference,
`manage_access` skill output, project tree, development workflow and delivery
order. Replace the old retirement of all invites with retirement of legacy
workspace invitations. Keep one organization and no open sign-up.

Before this issue, root `AGENTS.md` had no literal `assignments.yml` reference.
Its files-as-interface principle and rule 14 need the explicit human-admin
exception. Generated project guidance in `apps/cli/src/metrics_book/init/agents.py`
and `examples/ecommerce/AGENTS.md` must replace file-editing advice and say that
agents do not run access-changing commands unless a person tells them to. Update
`docs/decisions/access.md`'s assignment example, `auth.md`'s loaded-rule claims,
`cli.md`'s remote command guidance, `docs/security/agents.md` and threat model
B1/B2/B9/B10. Keep policies in git and refuse agent/service credentials for
access changes; record the accepted use of a person's CLI sign-in plainly.

No security assertion changes in this documentation issue. Implementation must
name the following subject changes for Martin's explicit yes under rule 13:

| Existing security tests | Assertion subject and required disposition |
| --- | --- |
| `apps/api/src/access/project-access-files_security_test.ts`, `apps/cli/tests/project/access_files_security_test.py` | Replace the required assignments file with leftover-file refusal. Move applicable hostile matcher/role/attribute cases to real database constraints; preserve YAML defenses for remaining project files. Removing the required-file assertion and retiring assignment-only YAML parsing assertions need Martin's yes, named individually. |
| `apps/api/src/access/project-access_security_test.ts`, `access-test_security_test.ts` | Keep matcher/proof/union tests; add database resolver parity and immediate revocation. Move input fixtures, not allow assertions. |
| `apps/api/src/auth/{auth,sign-in,authenticate,oauth,device,dev-sign-in}_security_test.ts` | Replace loaded-file fixtures with database grants, retain rejected identity and token cases. Add read-token write refusal, explicit access:write issue/expiry/no-refresh/no-escalation, suspension admission, and concurrent first-user insert/invite acceptance. The no-user-before-admission rule gains atomic pending-invite acceptance. Any assertion formerly denying that admission needs Martin's yes. |
| `apps/api/src/rest/{admin-people,admin-people-review,authorization-matrix}_security_test.ts` | Assignment indexes become stable IDs/revisions with historical snapshots. Widening current response-shape assertions needs Martin's yes. Keep hidden/missing equivalence, redaction, refused-address retention and non-person credential refusals. Person-admin CLI writes require access:write and audit as cli; any former assertion denying those scoped writes needs Martin's yes. |
| `apps/api/src/audit/audit-log_security_test.ts`, `apps/api/src/db/grants_security_test.ts` | Add dual identity, transactional mutation audit, protected user columns, dedicated owner limits and refusal of forged reserved events by audit_writer/api_rw. Access events use web/cli; changing a browser-only vocabulary assertion needs Martin's yes. Replacing the broad user-update grant assertion with named column grants needs his yes. Preserve generic audit-update and unauthorized-insert refusals; any new narrow EXECUTE exception replacing a no-write assertion needs his yes. |
| `apps/api/src/http/public-paths_security_test.ts`, `apps/api/src/auth/anonymous_security_test.ts` and its snapshot | Keep admin plugin paths closed and anonymous admin refusal. New authenticated endpoints may change route snapshots; name every changed assertion for Martin. Add impersonated list-sessions and revoke-session(s)/revoke-other-sessions refusal. No new public admin path or static-resource Cerbos action. |
| `apps/cli/tests/dev/{monitoring_bootstrap,preview_bootstrap,developer_keys}_security_test.py`, `apps/cli/tests/checks/anonymous_access_security_test.py` | Replace git dev-admin setup with explicit local database bootstrap; retain both dev locks and anonymous-template checks. Removing the old file-presence guard needs Martin's yes with its database replacement. |
| `apps/cli/tests/remote/test_ops_write_security_test.py`, `apps/api/src/ops/cli-ops-jobs_security_test.ts` | Keep ops:write unchanged. Extend the credential matrix to prove ops:write alone cannot manage access and access:write alone cannot enqueue jobs. No existing write-scope refusal is relaxed. |
| `stack/runner/tests/jobs/restore_test_security_test.py`, `backup_security_test.py` | Preserve access state and audit in backups; restore must drop every session, refresh token and device code before traffic. Name any prior credential-preservation assertion for Martin's yes. |

Also update ordinary `apps/cli/tests/dev/test_shipped_files.py`, template/init
tests, generated OpenAPI and CLI contracts. Add new security files for access
mutations, concurrent last-admin removal, initialized-state recovery, duplicate create/stale
revisions, all credential kinds, plugin bypass, browser-only impersonation and
backup/restore. Add policy tests and CLI check tests proving that manage_access
belongs exactly to admin and targets with any admin permission cannot be
impersonated. Test against real Postgres and Cerbos, and the real internal adapter;
use real containers named after the worktree. Do not delete,
skip or loosen an existing security test to get green.

## Follow-up issues, in landing order

These are the follow-up issues filed from the approved design. Budgets
are changed lines including tests and generated copies, not time estimates. Split before
exceeding a budget. Every item lands on Phase 8 before the Phase 8 end review.

| Order and proposed issue | Files and scope | Budget | Depends on and verification |
| --- | --- | ---: | --- |
| A. Persist compact access with database and policy guards | `apps/api/src/db/{schema,auth-schema}.ts`, `apps/api/drizzle/`, `src/access/`, `src/auth/{auth,authenticate}.ts`, `stack/postgres/init/`, bundled copies, `apps/cli/src/metrics_book/checks/access.py`, default project admin policy/tests and example copies, matching security/check tests | 2,200 | First. Three access tables, array/JSON CHECKs, dedicated owner, column grants, state-first adapter/trigger locking, guarded recovery, reserved audit kinds and admin-policy invariant. Real Postgres concurrency includes Better Auth user INSERT. |
| B. Apply scoped person-admin access changes atomically | `apps/api/src/services/{admin-people,access-management}.ts`, `src/rest/admin-people.ts`, `src/auth/{oauth,authenticate,routes}.ts`, `src/audit/`, DB functions, OpenAPI and security tests | 1,700 | A. Explicit one-hour access:write with no refresh; read/ops/MCP/service credentials refuse. Direct writes, duplicate creates, revisions, repeatable revoke/suspend, forged-audit and audit-failure tests. |
| C. Add browser-only read-only impersonation | `apps/api/src/auth/`, `src/services/`, `src/access/principal.ts`, audit schema/writer, app/shell/report middleware, security tests | 1,400 | A and B. Internal adapter/cookie primitives, policy-based admin-target refusal, expiry on next request, both-person audit, session-route denial, no token/link escape. No static policy or end task. |
| D. Add scoped access CLI, local bootstrap and project cleanup | `apps/cli/src/metrics_book/{commands/access.py,commands/login.py,remote,output,project,schemas,init,checks,assets,dev}`, `apps/cli/scripts/sync_assets.py`, help/refusal docs, generated contracts, API CLI harness/security tests, project Dockerfiles, `templates/ecommerce`, `examples/ecommerce`, `stack/runner/src/metrics_book_runner/{backup,restore}.py` and tests | 2,100 | A and B. Separate write-grant storage and login suggestion, safe repeat behavior, no prompts, JSON/local dry-run, initialized-state recovery, both dev locks, leftover-file refusal, full credential clearing on restore and template removal on both warehouses. |
| E. Build People once in the UI session | `apps/web/src/` People route, shared shell banner, API client, screen tests/previews; coordinate exact paths with the UI session | 1,600 | B and C contracts first. UI session owns the screen; no competing implementation. Real API screenshot checks, direct invite/edit/revoke/suspend and browser return/timeout flows. |
| F. Reconcile rules and review Phase 8 | Main spec, root/project AGENTS, decision records, security docs, generated help/docs and Phase 8 acceptance evidence | 700 | A-E. Martin approves each named assertion replacement; security review of B1/B2/B9/B10, tier 3 on duckdb and postgres, then the Phase 8 end review. |

Total implementation budget: 9,700 changed lines, down 600 from 10,300 (5.8%).
A keeps its 2,200 allowance: the new owner, locking, column/audit guards and
policy check replace the provider sync, projection and child tables. B saves 100
after replacing operation tracking with scope checks and safe repeat behavior.
C saves 400 by dropping the static policy and end task. D saves 100 after
adding the explicit write login and restore checks but removing outcome lookup.
The UI and final review budgets stay at 1,600 and 700. These are implementation
allowances including real security tests and generated copies, not measured
savings. No security fix is dropped to force a smaller budget.

Land A-E together before the first release. Storage can land first on the
build branch; no partly converted access system is released.
Reserve migration numbers when work begins; do not reuse a shipped migration.
End review requires direct UI/CLI access-management parity and browser-only
impersonation. This issue verifies the dated design, this ordered list and
the decision record, plus the
repository's required agent-first CLI checks. It changes no runtime or test.
