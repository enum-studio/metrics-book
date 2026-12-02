# Team alerts: alerts a team shares, changed by its alert editors

Proposed 30 November 2026, from Martin: "For alerts then we want to setup
personal alerts or team alerts. Team alerts are visible for the team and other
people with edit permissions can go in and edit". The design reference is
version 33 of the prototype artifact, `#settings-alerts` and `#settings-teams`.

## What exists

- **Personal alerts** (`personal_alert_rule`, migration 0075): a rule bound to
  its creator, delivered only to that person. Making one through MCP needs the
  person's consent to `alerts:write`.
- **Project alerts** in `alerts/*.yml`, changed by pull request (rule 6). Their
  `notify` names the metric's owner, roles or people.
- **Teams** are existing access roles (`docs/decisions/team_curation.md`).
  Admins curate them through the screen or `mb`, with `access:write` and
  transactional audit.

## Decisions

### T1. An alert is personal or a team's

- A **personal alert** stays as it is: only its creator sees it and gets it.
- A **team alert** belongs to one team. Every member of the team sees it on
  Alert rules and gets it through their own delivery settings.
- Project alerts stay in git and read only on the screen, with "Propose a
  change", which asks an agent to draft the pull request.

### T2. Who changes a team alert

- Each team has **alert editors**, chosen by an admin on the team's row in
  Settings, Teams, or with `mb curation alert-editors set finance --people ...`.
  This is a curation write: the admin's own sign-in, `access:write` for the
  CLI, and an audit row in the same transaction.
- Admins are not alert editors by default. An admin who wants to edit adds
  themselves, and the audit shows it.
- An alert editor who is a member of the team can create, change, pause for
  everyone and delete that team's alerts. Cerbos decides it on a `team_alert`
  resource with the team as an attribute.
- Any member can **mute** a team alert for themselves. A mute changes nothing
  for the rest of the team.
- A team alert keeps its **history**: who made it, and each change with who,
  when, and the old and new condition. The row shows the latest change, such
  as "Jonas Berg changed the threshold from 8% to 5%, 2 days ago".
- Leaving the team stops delivery. An alert editor who leaves the team stops
  being one. The alert stays with the team.

### T3. The screen

- **Alert rules** groups alerts by where they come from:
  - Yours: only you get these.
  - One group per team you are in, headed with who can change them. Rows show
    how many people get it, a "Notify me" switch, and Edit for an alert
    editor or "View only" for anyone else.
  - From the project: the file, read only.
- **New alert** asks "Who gets it": Only me, or a team where you are an alert
  editor. Choosing a team says how many people get it and who can change it.
- Editing a team alert says the team sees the change in its history. Delete
  names the team: "Deleted Gross margin under 38% for everyone in Finance".
- **Teams** gains two columns: alert editors and the number of team alerts.
- The bell's list marks a fired team alert with its team.

### T4. Agents

- `mb alerts list --json` returns each alert with `scope` (`personal`, a
  team, or `project`), whether the caller can edit it, and whether they muted
  it.
- `mb alerts set --team finance` creates or changes a team alert, all or none,
  with `--dry-run`. A caller who is not an alert editor is refused with
  `alerts.not_team_editor`, the team, and a suggestion naming who can.
- MCP keeps its personal alert tools. A team alert through MCP needs the
  person's consent to `alerts:write` and the same Cerbos decision.

### T5. Not in this version

- Alerts owned by several teams at once. Make one per team.
- Editors per alert. Editing is per team.

## Waves

| Wave | Area | Work |
|---|---|---|
| A | apps/api | `team_alert_rule`, its history and mutes; alert editors per team; Cerbos `team_alert` policy; audit; alert checks deliver to team members; security tests |
| B | apps/cli | `mb alerts` scope, `mb curation alert-editors` |
| C | apps/web | T3 against A |

Wave A changes access and alert delivery, so it gets a security review and
updates `docs/security/threat_model.md`.
