# Team alerts belong to the team

Approved 30 November 2026. See the [spec](../specs/2026-11-30-team-alerts.md).

Every current team member sees a team's alerts and receives evaluations under
that member's own metric permissions and masking. Members can mute themselves.
An admin appoints alert editors through curation, using their own session and
an explicit editor-set revision. CLI curation requires the one-hour
`access:write` grant. Admins are not editors automatically: an admin who wants
to change alerts appoints themselves, leaving the same audit evidence as any
other appointment.

Cerbos decides `team_alert` view and mute for members, and create, update,
pause, resume and delete for members who are editors. The database rechecks the live
session, membership, editor set and expected rule revision under locks. The
API role has SELECT only on the five team alert tables. Narrow definer
functions write the rule, its history and audit together. Failed audit
rolls back the change. Assignment and identity changes remove departed or banned editors and
record a system actor for that removal. Regaining membership never restores
editorship. A stale editor row never grants authority.

A limit on messages (`max_messages`) is a field of the rule like the others. An
edit of it makes a new revision and is in the history and the audit. It counts
for each member alone ([one message per alert and period](notification_delivery.md)).

A reset makes a team's alert start over for its current period, for everyone
who gets it. Cerbos decides it as `update`: whoever may change when an alert
tells the team may make it tell them again, so a role of its own would add
nothing. The audit's reason says `reset`. The editor needs the metric and every
field of the alert in the clear, as for an edit. The history has no entry for
it, because it lists changes of the definition. `alert_rule_reset` checks the
live session, membership and editor set again, under the locks and in the order
`team_alert_apply` uses. A project alert has no reset: it changes in git.

Notification creation and release recheck enabled state, revision, current
membership and the recipient's mute. Pausing, changing or deleting a rule,
muting it or leaving its team stops pending delivery. Each recipient's query
and masked values are their own. A member refused or masked on the metric gets
no notice at all, as with personal alerts. A withheld notice would let an
editor who sees the metric masked lower the threshold one edit at a time and
read, from whether the withheld notice arrives, a value they may not see.

A team has at most 32 rules and 20 editors. Rule creators and historical actors
have no foreign keys, so deleting a person preserves history. Deleting a rule
keeps its history; its mutes and pending checks cascade. Dry runs execute the
same database constraints and roll back, retaining only the permission decision.

This stops being right when an alert must belong to several teams or editors
must differ per alert. Those need a new access model, rather than broadening
admin permission or sharing a personal alert. Until then, make one alert per
team. Project alert definitions remain in git and MCP adds no tools.

Editors must be authorized for the metric on every create or edit, including
pause and resume. Otherwise repeated threshold edits could use withheld notices
to probe a refused value. Such writes return hidden `metric_not_found` and
create no check. A member refused dataset `describe` receives null label,
metric and condition with `withheld: true`, including historical snapshots.

The database derives each edit's action from the six stored fields. Only an
enabled-state flip is pause or resume. Any other difference is update; no
difference returns `alerts.no_change`. Cerbos receives that derived action.
Rule deletion takes the expected UUID revision in the query string. History
remains readable to current team members, and all response times are UTC `Z`.
Per-rule channel settings include team rules, retaining their withheld metadata.
