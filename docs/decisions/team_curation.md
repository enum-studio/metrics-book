# Team curation belongs in Postgres

Use a home per team the project declares, each an existing access role, curated by an admin through the UI
or `mb`. Martin asked on 7 November 2026 for a custom team experience at sign-in
and said it should live in the UI and CLI rather than a git file.
Martin approved this design on 7 November 2026: teams are existing roles,
admins alone curate, and MCP is unchanged. The
[dated spec](../specs/2026-11-07-team-curation.md) records the approved design.
This issue changes docs only; implementation follows the access implementation.

## Approved design

Reuse the access design's database assignments, live role resolution, person credential
gate, scoped CLI write grant, Cerbos actions and transactional audit. Its
landed [design](../specs/2026-11-07-people-access.md) and
[decision](people_access.md) on `build/phase-8` are the prerequisite. Roles
come from `access_assignment.roles text[]`; attributes are `jsonb` on that
assignment. No second membership system or access-management flow.

- A team is a role the project names in `teams:` of a `shell.yml` group, and the
  teams stand in that order (amended 15 December 2026: every role somebody held
  used to count, so Admin and Viewer were listed as teams). Someone in two teams
  sees both sections, each retaining its own order. Saving a home, appointing an
  alert editor or adding a team alert for another role is refused. What was saved
  for one before stays until an admin removes it. A role that is no team gets a
  new alert editor only while it has alerts, since only an editor removes one.
- Store only an optional short heading and up to 50 ordered references to
  areas, qualified metric names, page paths and report paths in two app tables. Resolve
  every leaf against current governed definitions for the reader.
- A team's metrics lead its members' home as key numbers (18 December 2026,
  the owner). On 30 November a team home showed pages only, because the team's
  dashboard held the same numbers. No one page holds a team's numbers, and these
  replace the project's row instead of adding one. `/api/v1/me/home` gives each
  declared team's `key_numbers`: its curated metrics less the ones this reader
  may not see, the first 8. The web picks the team the switcher shows, since
  that choice is the browser's, and a person's own pins lead before it. The
  home's warm-up reads each held team's list too. Curating a number grants no
  access to it. Stops being right if teams curate metrics only as shortcuts and
  want the project's numbers on top.
- A team's default key numbers are declared in git, as `home.teams` in
  `shell.yml` (22 December 2026, the owner): nobody curated a team's list, so
  every team saw the project's sales numbers. The home leads with a person's
  pins, then the team's curated list, then its `shell.yml` list, then
  `home.metrics`. The git list is a definition, reviewed in a pull request
  like `home.metrics`; curation stays the admin's override without a deploy.
  `/api/v1/shell` gives each list for the teams of the groups the reader
  sees, less the numbers they may not see, with `member` so the home can take
  a person's first team when none is picked. A team's page cards still come
  from its groups. Stops being right if teams want git to override what an
  admin curated.
- Keep per-person Cerbos checks for metadata, reports, previews and queries.
  Curation grants no permission. Hidden and missing targets are omitted from
  home and shown identically as unavailable slots to an authorized editor.
- A label change follows the definition. A stable-name rename/removal needs
  an admin to replace or remove the slot; no guessed remapping or stale values.
  A person with no visible curated items sees the project's pages for their
  team on the home instead (amended by the home spec, 1 December 2026).
- Start with admin-only editing through existing `read_access` and
  `manage_access` actions. Require the person's own sign-in, refuse service
  accounts, API keys, MCP credentials and impersonated writes. Commit each
  mutation and its audit row together through the access design's helpers.
  CLI writes require its explicit `access:write` grant, at most one hour with
  no refresh; reads keep `metrics:read`. A missing write scope refuses with
  `access.scope_required` and the origin-bound write-login suggestion.
- Run narrow functions as the same dedicated `access_owner` NOLOGIN role,
  with state-first locking and only needed grants. `migrator` owns tables and
  installs functions. Curation events use the reserved `access_` namespace;
  `audit_writer` and `api_rw` cannot insert or forge them. Use the existing
  reserved-event guard and access-owner audit functions, including refusals.
- Match the access CLI's direct apply, JSON, no prompts, local dry-run,
  explicit revisions and refusal fields. Clear repeats safely; after a lost
  reply inspect current state and audit. Agents may read using an
  authorized person's read-only sign-in. Keep MCP offerings and ranking unchanged.
- Back up and restore curation, revisions and audit with access state. Clear
  sessions, refresh tokens, device codes and impersonation contexts before
  reopening traffic. Require sign-in again, then resolve current definitions.

## Why rule 6 still holds

Rule 6 keeps metric, term, report, policy and pipeline definitions in git.
Curation defines none of those. It stores selections and order, with a plain
heading, and never a formula, value, filter, permission or report body.
Changing a home changes presentation only. Every number still comes through
the governed data service. No UI, CLI, API or MCP operation gains a definition
write. There is no new project-format file or migration of project definitions.
The invariant is references only: a change carries a role and a revision. A
change that replaces a home also carries an optional heading of 1 to 80
characters and items. Each item is the UUID of an item already on that team's
home, or a kind (`area`, `metric`, `page`, `report`) with a `target_name`. `curationChange` in
`apps/api/src/services/team-curation.ts` is a strict schema, and the
`team_home` and `team_home_item` checks in `0033_team_curation.sql` pin the
shape. A new item that does not resolve to something the editor may read is
refused with `curation.target_unavailable`.

## Consequences and review

An access role also determines presentation, so changing an assignment may
change the home immediately. This is the smallest membership model and adds
no team directory. Read responses and audit diffs must be redacted even
for an editor whose policy does not permit a referenced dataset.

Rule 14 keeps "No agent holds a production credential that can write."
Its access and curation exception is changes made by a person through Access,
the curation screen or `mb`, with their own sign-in and transactional audit.
CLI changes need explicit `access:write`, at most one hour with no refresh;
a read login cannot change access or curation. Agents run access-changing or
curation-changing commands only when a person tells them to. An agent allowed
to use that person's write grant can change access or curation; audit records
it. Martin approved this curation exception on 7 November 2026. The managed
instruction governs conduct, not processes sharing a write grant. Definitions
and deployments still require reviewed git.

The spec orders four implementation follow-ups after access, with files,
verification and a total budget of 3,050 changed lines, down 250 from 3,300
(7.6%). The UI session owns the screens. Implementers review B1/B2/B9/B10
and retain security tests.

Revisit if teams must differ from roles, people need a personal primary team,
admins need delegated curators, or users ask for MCP recommendations from
curation. Each adds behavior beyond the requested home and needs a new decision.
