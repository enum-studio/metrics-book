# The three designs behind the access model

Moved from the root `AGENTS.md`. Read it before you touch access, curation, policy tags or masking.

- People's access: `docs/specs/2026-11-07-people-access.md` and
  `docs/decisions/people_access.md`. Role assignments are database state,
  changed through Access or `mb` with a person's own sign-in, decided by
  Cerbos and written to a transactional audit. CLI writes need an explicit
  one-hour `access:write` grant with no refresh; a read login cannot change
  access. Impersonation is browser only, read only, and ends at 15 minutes.
- Team curation: `docs/specs/2026-11-07-team-curation.md` and
  `docs/decisions/team_curation.md`. Teams are existing roles, admins alone
  curate through the screen or `mb`, with the same grant and audit, and MCP
  stays unchanged.
- Column policy tags and masking:
  `docs/specs/2026-11-28-column-policy-tags-and-masking.md`. Every tag, `pii`
  included, is a project's own, declared in `access/policy_tags.yml` with
  guidance for agents. Cerbos decides who unmasks, and the API masks every
  data exit, proved on the compiled SQL like row rules.
