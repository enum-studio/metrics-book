# Alerts for business users

Approved 16 December 2026 (the look, from pictures). The owner wants business
people to set up their own alerts without a developer: filtered, checked per
breakdown value, sent to themselves, a team or a Slack channel, in the app, by
email or in Slack.

This adds to [team alerts](2026-11-30-team-alerts.md). Its access rules hold.

## What a person does

- **The list** shows each alert as a row: name, what it watches in words, its
  trend against the limit, the current number, who it reaches and how, and an
  on/off switch. Rows are grouped by who owns the alert: you, each team, the
  company (the project's files). Nothing on the screen names a file or a
  command.
- **A side panel** creates and edits one alert. Settings on the left: name,
  metric, filters, total or each value of one breakdown, condition, limit,
  period, who, how. A live preview on the right: what is over the limit now,
  how often it would have alerted in the last six periods, and the message.
- **A fired alert** lists each value over the limit, who is responsible for it,
  and whether it is handled.

## Decisions

### A rule gains filters and one breakdown

Personal and team rules store two new fields, in the shapes the project's own
files already use:

- `filters`: at most 5 entries of `{field, values}`, 1 to 20 values each, "is
  one of". The same shape as a page figure's `where`, written into the query
  with the same literal escaper (`aqlLiteral`). No other operator.
- `by`: at most one dimension. A value that is empty is left out, as
  `skip_empty` does.

Fields must be dimensions the metric can be broken down by. The database
checks the shape; the api checks the fields against the catalog.

### Filters and breakdowns are read under each recipient's own rights

- Creating or editing a rule needs query rights on every filter and breakdown
  field, unmasked. Otherwise it is refused like a metric the person may not see.
- Each recipient is evaluated with their own query. A recipient refused or
  masked on a filter field gets no notice. Otherwise a masked person could set
  filters and read a hidden value from whether a notice arrives.
- A team member who may not see a filter field's values gets the rule
  `withheld`, with no metric, condition or filter values: a filter value can be
  personal data.
- A masked breakdown field shows its mask, as today.

### One alert, one message

A breakdown alert keeps one notification row per value, so each can be read and
handled on its own. The inbox, email and Slack show them as one message per
rule and period that lists the values.

### Preview and trends are data requests

The preview and the row trends run the rule's own query over past periods, as
the person looking, decided by Cerbos and audited like any evaluation. Rows
load one by one, so the list shows before its numbers. A draft that is not
saved can be previewed.

### A Slack channel has no rights of its own

An admin links a channel to one team, once. A message to that channel holds
only what the team's role itself may see. A metric the role is refused or
masked on, or one in a dataset with a row rule, is not posted there at all: a
notice without numbers would still say that the limit was crossed. Anyone in
the channel can read it, and the screen says so where the channel is chosen.
Only the team's alert editors send a team alert to it. In full:
[notification delivery](2026-12-18-notification-delivery.md), D1.

### Responsible person per value

A rule may name a column that holds a person's email. Each such person who may
see the metric gets their own values only. "Handled" is a record on that value
for that period.

## Order

Each step is one reviewed pull request.

1. The list: the new rows, no file or command text, no file download. Web only.
2. `filters` and `by` on personal and team rules: database, api, `mb alerts`,
   MCP's existing create tool. Security review.
3. Preview and trend: api and `mb alerts preview`. Security review.
4. The side panel, row trends and the guide.
5. One message per rule and period: inbox and outbound.
6. Slack channels. Security review and threat model.
7. Responsible person and handled. Security review.

Project alerts stay in `alerts/*.yml`. No screen writes them.

## Stops being right when

People need "or" between filters, more than one breakdown, or an operator other
than "is one of". Those are a query builder, not an alert form.
