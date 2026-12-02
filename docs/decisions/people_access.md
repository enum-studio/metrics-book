# People access belongs in Postgres

Martin decided on 7 November 2026 that admins invite people, assign roles and
impersonate users from People. He then confirmed that a person can also
manage access through `mb`. Cerbos policies remain in git. This reverses the
main spec's removal of invites and its use of `access/assignments.yml` as the
live record of people's roles.

On 7 November 2026 Martin approved the design at `31c3b34f` with three cuts:
"Yes, cut them". CLI changes apply directly as the signed-in person, the
unreleased project format changes in place, and impersonation is browser only.
The [dated design](../specs/2026-11-07-people-access.md) records the approved
system. A-E now have implementations; the
[threat model](../security/threat_model.md#approved-access-boundary-7-november-2026) records what their security review established and where
the build differs from the design.

The security revision after `44b243bb` keeps those decisions and takes the
requested storage and lifecycle cuts. Direct CLI changes require an explicit
one-hour `access:write` grant; a renewable read login never changes access.

## Approved design

- Move address, domain and provider-group assignments, including policy
  attributes, into migration-owned app tables. Resolve them on every request.
  Keep service-account declarations, anonymous configuration and all policy
  definitions in git. The database refuses invalid rows and concurrent removal
  of the last direct admin. Store roles as `text[]` and attributes as `jsonb`
  with CHECKs. A pending assignment with `expires_at` is the invite. Keep only
  assignment, singleton state and browser-impersonation tables.
- Treat an invite as a pending address assignment. Require the existing
  provider's verified sign-in, expire after seven days and allow revocation.
  Send no email in Phase 8 because there is no sender. Return the normal
  sign-in URL with explicit manual-delivery status.
- Reuse Better Auth 1.7.12's internal session adapter and cookie helpers for
  impersonation, and its suspension field meanings. Check suspension in the
  existing admission step. Cerbos is the authorization authority. Keep all raw
  admin plugin routes closed. No role projection or timed automatic unban.
  Organization membership invitations do not fit this single-organization
  admission model, so do not install organization merely to get invites.
- Give browser and CLI adapters one access service. A person's browser session
  or explicitly obtained `access:write` CLI grant applies changes directly.
  The grant follows `ops:write`: at most one hour, no refresh, API audience and
  fixed mb-cli device flow only. Reads keep `metrics:read`. A missing write
  scope refuses with `access.scope_required` and suggests
  `mb login --scopes access:write --url <origin>`. Refuse service accounts,
  API keys, MCP tokens, anonymous and impersonated callers regardless of roles.
  Each committed change has that person's identity and `via: web` or `via: cli`
  in the same audit transaction. Keep JSON, dry-run, stable refusals and no prompts.
- A unique live-matcher key refuses duplicate creates. Edits compare revisions;
  revoke and suspend repeat safely. After a lost reply, inspect the current
  person/assignment and audit. No operation-ID mechanism or provider registry.
- Bootstrap and recover only through explicit local server commands run by
  the operator. No public first-user window or assignment in git. Recovery
  records the operator and reason and still requires provider ownership proof.
  Recovery adds a pending claim to initialized state, keeps every existing
  anchor and never turns off the guard.
- Restrict impersonation to the browser, non-admin targets and reads for at
  most 15 minutes. Check both people on every request. Show a banner on every
  screen and a Return control. Audit both people, start and every end reason.
  Prevent mutation, token issuance and bearer-link escape through every route.
  Refuse targets holding any Cerbos admin action, regardless of role name.
  Block list-sessions and all revoke-session variants. Expiry ends on the next
  authenticated request; static requests need no extra policy and no end task runs.
- Make access mutations and their audit rows one transaction. Keep existing
  audit grants narrow. No change applies if its audit write fails.
  Access functions run as a dedicated NOLOGIN owner with only needed grants.
  Replace api_rw's broad user grants with column grants excluding role and
  all suspension fields; do not use ban_expires. A trigger refuses reserved
  access/impersonation events from audit_writer. Every identity/access writer,
  including Better Auth's first user insert and invite acceptance, locks the
  singleton state before other rows, through the same transaction-bound adapter.
- Tie `admin/manage_access` exactly to role `admin` with a policy test and a
  required `mb check` rule. Otherwise a policy could make the counted last
  admin unable to manage access. The guard remains a database constraint.
- Restore keeps assignments, suspension and initialized state, but drops every
  session, refresh token and device code before traffic resumes.
- Remove `access/assignments.yml` from the template and example before the first
  release. Refuse a leftover file with `project.assignments_retired`, suggesting
  deletion and `mb access`. Seed the dev admin through the local first-admin
  command, preserving the two dev sign-in locks.

## Why rule 16 needs no project migration

No core version has been released and no outside project uses the assignment
file. Rule 16 protects existing projects from a breaking core release; there
is no such consumer here. Change the current format in place before the first
release, keeping its format number. Update init, schemas, checks, bundled files,
templates and `examples/ecommerce` together. Normal Drizzle migrations still
own app-database changes. Future changes to a released project format remain
subject to rule 16.

## Consequences and accepted risk

People's access becomes operational state in backups. Reviewing policies in
git no longer reviews every role holder. Audit, the last-admin constraint and
local recovery replace that part of git review.

Rule 14 keeps "No agent holds a production credential that can write."
Its one access exception is a person changing access through People or `mb` with
their own sign-in, not an agent credential. The managed project `AGENTS.md`
block says agents do not run access-changing commands unless a person tells
them to. Definitions and deployments still reach production through reviewed git.

Martin accepted this risk on 7 November 2026: an agent a person lets run `mb`
with their explicit access:write grant can change access for its remaining
lifetime, and the audit shows it. The API cannot tell that process from the
person. The managed instruction is a conduct rule, not a separation of
processes sharing a write grant. A read login, service credential or MCP token
cannot manage access.

The design names the security assertions whose subjects change. Martin must
approve each replacement under rule 13. Commit `ab36b020` records his approval
on 8 November of the exact parser-to-retired-file refusal patch. Commit
`d1f9a60c` records his approval on 9 November of the session fixture changes.
Retained KEEP controls still need separate approval before removal. This
reconciliation changes only the two expected refusal codes in
`apps/api/src/services/access-management_security_test.ts` (lines 97 and 116),
as renames with no loosening.

The implemented lock order is narrower than the approved design's blanket
identity-writer requirement above. Admission takes state first; statement
triggers cover access tables and protected identity changes. Unproved user
creation, profile-only updates and ordinary credential bookkeeping remain
independent. Issuance and revocation share a person-row barrier. The threat
model describes this order. Real Postgres tests prove that the writers the
[threat model](../security/threat_model.md#approved-access-boundary-7-november-2026)
lists wait.
Function start refuses after committed suspension removes its target session. Local
claims refuse committed anchor bans (`access_last_admin_check`) or competing pending
claims (`access_bootstrap_pending_check`); recovery tests cover acceptance.
Implementation issues A-F include files, line budgets and verification. Their
total is 9,700 changed lines, down 600 from 10,300 (5.8%). They land on
Phase 8 before the Phase 8 end review. The UI session owns People and builds it
once the shared API exists.

Revisit when deployments gain workspaces, a mail sender or another sign-in
method; Better Auth changes its plugin/session contracts; or the accepted
shared-person-sign-in risk no longer fits. Such a change needs a new decision.
