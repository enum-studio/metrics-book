# Saved things, questions and usage counts live in Postgres

Pins, saved folders and items, questions and answers are person-owned rows in
the app database. Usage counts are derived from `audit_event` by one security
definer function, `usage_rollup()`, which the runner calls; the runner's role
never reads the audit log. Searches that found nothing are counted per day
without a person. The design is
[the dated spec](../specs/2026-11-30-saved-usage-questions-adoption.md), with
pins from H2 of [the home spec](../specs/2026-11-30-catalog-filters-and-home.md).
Migration `0104_saved_usage_questions` holds the tables, triggers and grants.

This stops being right when a team shares folders, when a count must name a
reader, or when usage must outlive 400 days. Each needs its own design.

## Tables and the names the services map

The database is the validator. A guard trigger raises SQLSTATE `23514` with the
named constraint; a CHECK raises `23514` with its name; a unique raises `23505`.
A service turns the constraint name into a refusal code and never re-checks the
rule itself.

| Table | Key | Constraint names a service maps |
|---|---|---|
| `pin` | `pin_pkey` (user_id, kind, target) | none for `pin_pkey` (adding an existing pin answers unchanged, so it is never raised), `pin_position_key` (deferred, checked at commit), `pin_limit` (50), `pin_view_owner`, `pin_kind_check`, `pin_target_check`, `pin_view_check`, `pin_position_check` |
| `saved_folder` | `id` | `saved_folder_name_key` (unique within parent, top level included), `saved_folder_name_check`, `saved_folder_limit` (100), `saved_folder_depth` (3), `saved_folder_cycle`, `saved_folder_parent_owner`, `saved_folder_parent_id_saved_folder_id_fk` |
| `saved_item` | `saved_item_pkey` (user_id, kind, target) | `saved_item_pkey` (already saved), `saved_item_limit` (500), `saved_item_folder_owner`, `saved_item_kind_check`, `saved_item_target_check`, `saved_item_folder_id_saved_folder_id_fk` |
| `question` | `id` | `question_rate` (50 per asker in 24 hours), `question_title_check`, `question_body_check`, `question_resource_key_check`, `question_asked_client_check`, `question_assignee_check`, `question_docs_closed_by_check` |
| `answer` | `id` | `answer_verified_uidx` (one verified answer), `answer_body_check`, `answer_verified_check` |
| `usage_read` | day, kind, key, principal kind, principal id, door | written only by `usage_rollup()` |
| `usage_day` | day, kind, key, door | written only by `usage_rollup()` |
| `usage_rollup_state` | one row | the rollup's watermark, written only by it |
| `search_miss` | day, query, door | `search_miss_query_check` (normalized, 1 to 80 characters) |

Both folder foreign keys are `ON DELETE RESTRICT`. Deleting a folder that still
holds a sub-folder or an item raises SQLSTATE `23001` (`restrict_violation`)
naming the foreign key. The service moves the children to the parent in the
same transaction first. Deleting a person cascades through all of their
folders and items; the test proves it with nested folders.

A target is the bare name, without the catalog's `kind:` prefix, and one CHECK
covers every table that holds one:

- `metric`: `dataset.metric`, the pattern `team_home_item` uses;
- `page`: a page path of plain segments;
- `report`: a report path ending `.html`;
- `dataset`, `model` (a dbt model), `term`, `source`: a catalog name of letters,
  digits, `_`, `.` and `-`, at most 128 characters; `source` is a pin and
  saved item kind too, since Save sits on source headers;
- `view`: the saved view's id, which `saved_view_id` repeats and
  `pin_view_check` ties.

`question.status` belongs to the `answer_status` trigger: verified when a
verified answer exists, answered when any answer exists, open otherwise. Each
insert, delete and change of `verified_at` recomputes it and bumps
`updated_at`. `api_rw` holds no INSERT or UPDATE on `status`. `asked_client`
is set only when `asked_via` is `mcp`. `docs_closed_by` is set exactly when
`docs_state` is `closed`: a user id, or `commit:<sha>`.

## Grants

| Role | Grant |
|---|---|
| `api_rw` | SELECT and DELETE on the five person-owned tables; INSERT and UPDATE on named columns only (no `user_id`, `question_id` or `status` update) |
| `api_rw` | SELECT on `usage_read` and `usage_day`; SELECT on `usage_rollup_state.rolled_at` only, for `computed_through`, never the watermark |
| `api_rw` | SELECT, INSERT and UPDATE (`count`) on `search_miss`; only the admin usage report service reads it |
| `jobs_rw` | EXECUTE on `usage_rollup(interval)`, and nothing else here; no SELECT on `audit_event` |
| `backup_reader` | SELECT on all nine tables |

Services never return `usage_read.principal_id`, on any route or tool. It
exists for distinct counts only and is kept 90 days.

## What a page view is

A page opened in the app counts one read for each visit. The app records a
visit, `POST /api/v1/me/recents`, once each time it shows a page, and
`usage_rollup()` counts those rows (`record_visit` in `audit_event`).

Until 0.5.11 it counted every allowed `view` of a page. A browser writes one
for the page's definition and one for its data, and another on each filter
change, so one visit counted about twice. It also writes none when the tab
still holds the answers, so a return within the fresh window did not count at
all. Counting only the definition would have kept that second fault.

- **The same people.** Anyone with a `view` row still counts as a person that
  day. If the app never recorded their visit, as when they leave before the
  page has drawn, `usage_read.reads` is 0 and `usage_day` counts one read. A
  return to a page after midnight UTC, drawn from the tab's own answers, now
  adds that person to the new day.
- **The page they were let into.** A visit counts only for a page its person
  has an allowed `view` of, from a day before the visit to five minutes after
  it: the page at that very address, else the entity page it belongs to, under
  its own path, `customers/[id]`. Without one it counts nothing, so a made-up
  visit adds no page its person was refused and nobody but that person. In one
  batch, a page read both before and after that time can count too; its person
  did read it.
- **One step with nested loops off.** The rollup runs on rows nothing has
  analyzed yet. On a low estimate Postgres paired every visit with every page
  anyone read, and a day of 5,000 people did not finish in a minute. The match
  is a statement of its own with `enable_nestloop` off, put back after it. Off
  for the whole function, it would make the sync lookup read all of
  `audit_event`.
- **Other doors.** The API, the CLI and MCP record no visits, and each of
  their page reads counts as before.
- **The warm-up reads for nobody.** The api reads pages on its own so the next
  reader finds the answers ready (`docs/decisions/semantic.md`, "Answers
  warmed before readers ask"). It does so as service accounts named
  `answer_warm_up_...`, a name the project schemas refuse. Those reads counted
  as an agent's, which made a metric nobody opened look used. `usage_rollup()`
  now leaves them out of every count; their rows stay in the audit log. Any
  other service account counts as before.
- **The past.** Migration `0133_page_visit_once` changes no count already
  made. Page reads in the app are about half as many from the upgrade on, and
  metric, dataset and agent counts fall by what the warm-up had added.
  A comparison across it shows a drop that no reader caused. Warm-up reads
  already counted stay too, so a metric only the warm-up read can be missing
  from "not read in 90 days" for up to 90 days after the upgrade.

## What the counts claim

- `computed_through` is `usage_rollup_state.rolled_at`, when the rollup last
  ran, in both the usage reads and the Usage report.
- `history_since` is the earliest day the counts cover: the first day of
  `usage_day`, or the last rollup's day when none has a read yet. No count
  claims more history than that. `unused_days` is null when the kept history
  holds no read, so the chip reads "Not read since <history_since>", and the
  report's `not_read_90d.since` is 90 days back or `history_since`, whichever
  is later, with nothing listed before the first rollup.
- A page the browser read ahead on hover adds no page view, and the metrics
  and datasets it read count only once the person opens it
  (`docs/decisions/page_prefetch.md`).
- Teams fold into "Other" under three readers. Accepted (L1): `people_30d`
  minus the listed teams can show that a folded group holds one or two
  people. It is a count, never a name, so no reader is identified.
- `search_miss` counts only a signed-in reader's own search that found no
  anchor and no verified answer: never an anonymous visitor, an
  impersonation or the export renderer. A failed write is logged without the
  query text. The report describes the query as text readers typed and each
  fix as a suggestion.
- An admin viewing as someone sees the usage chips and the question reads
  that person would see; the Usage report, pins and saved stay refused.
- A saved folder's `count` is the visible items in it and every folder below.

## Routing and answers

A question is routed once, when it is asked, and the route is stored in
`assignee_kind` and `assignee`:

1. A metric with a business owner (`metric_owner`) whose person has signed
   in and is not banned goes to that person, by user id. An owner who never
   signed in cannot answer, so the question falls through.
2. Otherwise a resource with exactly one `owner:` tag naming a team the
   project declares in `shell.yml` goes to that team, if it has a home or
   somebody holds its role. The tag is a metric's or a dataset's catalog tag, or a
   report's. Every member of the role is an assignee. A tag naming
   no such team would reach nobody, and an access role is no team, so it falls
   through.
3. Otherwise, and always for pages, which carry no tags, it goes to the
   admins.

Re-routing after an owner changes is not done: the question stays with whoever
it went to, and an admin or the asker can still verify. The read returns
`routed_to` {kind, label} and a one-line `routing_reason` built from the stored
route, such as "Sent to Ana, the business owner of Net sales.".

Who may verify, unverify, request a docs gap and close it: the assignee, the
asker or an admin. Verifying an answer unverifies any other answer of the
question in the same transaction, so "the answer" moves instead of refusing.

An answer's author may verify it only as the assignee (or a member of the
assignee team) or an admin; the asker may still verify someone else's answer
(decided 30 November 2026, flagged for Martin's review). Otherwise an
asker could answer their own question and verify it, and a verified answer
would show in search and `get_metric` with no one else's check. The refusal
is `questions.self_verify`.

Editing an answer's body clears its verification in the same statement, and
editing a question's title or body clears its verified answer; the status
falls back to answered through the trigger and a requested docs gap returns
to none. A verified answer always reads as it did when it was verified, and
carries `edited_at`. Writes are audited before commit: the allow row goes
through the audit writer's own connection before the transaction commits.
A docs gap needs a verified question; a person closes it with their user id in
`docs_closed_by`, and a merged build closes it through
`question_docs_close_by_commit(ids, commit)` (migration `0105_questions_docs`),
which only `jobs_rw` may execute and which writes one audit row per closed
question.

MCP `ask_question` needs the `questions:write` OAuth scope, on the
`alerts:write` pattern: the person grants it on the consent screen, it is
never a default, the device flow refuses it and only the MCP resource may
carry it (security review, 30 November 2026). A token without it is refused
with `questions.scope_required` and a suggestion to reconnect with the scope.
It is refused for service accounts and limited to 10 an hour per person, on
top of `question_rate`'s 50 a day.

## Question notifications

The asker and the assignee hear about a question through the existing inbox
and delivery (spec S3, Notifications):

| Event | Who | Never |
|---|---|---|
| asked | the assignee: the person, every holder of the team's role, or every admin | the asker |
| answered | the asker and the assignee | the answer's author |
| verified | the asker and the answer's author | the verifier |

Verifying an answer that already is the answer changes nothing and notifies
nobody. A recipient gets an event only if they may see the question's resource
at that moment, decided with their own roles by one Cerbos check of that
dataset, report or page (a page through the page service's one unaudited
decision of `view` on that exact page, so a page recipient costs one Cerbos
decision and writes no audit row), made before the write opens its
transaction, for asking, answering and verifying alike. A refused verify has
decided nobody. The check carries `via` `api`,
the audit vocabulary's generic channel, not `alert_check`. A team or admin
route reaches at most 500 people: the service dedupes and cuts the list at
500, the asker first, so an answer never trips the database's own cap.
Posting answers is limited to 30 an hour and verifying or unverifying to 20
an hour per person (`question_answer` and `question_verify`, refused with
`questions.rate_limited`), because each can notify up to 500 people.

**A `question` kind on the `notification` table, not a sibling table.** The
inbox list, the unread count, mark-read (`notification_read`), the per-rule
channel choice, quiet hours, digests and the whole email and Slack lane
(`notification_queue`, `_take`, `_approve`, `_release`, `_finish`) all key on
`notification` and `notification_delivery`. A sibling table would need its own
delivery rows or a second foreign key on them, a merged inbox query, and its
own read and count functions. The kind costs four nullable columns and two
CHECKs instead:

- `kind` is `alert` (the default) or `question`. `notification_kind` requires
  every alert column an alert had as NOT NULL (`severity`, `metric`, `period`)
  and no question column for `alert`, so an alert is exactly as strict as
  before. A `question` row has `question_id`, `question_event`,
  `question_label` (the resource's label) and `question_routed_to`, rule
  `question:<event>`, and no severity, metric, period, value, change, group,
  follow-up, catalog proof, personal rule or policy tag.
- `notification_link` is the old metric link for `alert` and exactly
  `/questions/<question_id>` for `question`.
- `question_id` cascades on delete, so deleting a question removes its
  notifications and their deliveries.
- The rule name `question:<event>` has a colon, which no alert rule name has,
  so a person's `rule_channels` choice for it never collides with an alert's.
  Without a choice it follows the default channels, as an alert does. The
  settings API lists the three events under `questions`.

**Writes.** The questions service calls `notification_question(question,
event, recipients, actor, label, routed, channels, via, request)` in the
question, answer or verify transaction. The definer function skips the actor
and banned people, inserts one row each, queues it through
`notification_queue` and writes one `notify` audit row each, so a rolled-back
write notifies nobody. `api_rw` has no INSERT on `notification`.

**Reads and delivery.** The inbox reads the question's current title and
decides each question again for the reader (`visibleTo`): one they can no
longer see is withheld, with no title or label. The delivery review decides
question items the same way and writes one `notification_delivery_question`
audit row per question; the usage rollup counts none of them. The release
sends `{kind, event, title, resource, routed_to, link}` only for an approved
id at the same access revision, otherwise the link alone. The runner renders
"Asked about <label>: <title>", "Answered: <title>" or "Verified: <title>",
"Sent to <route>" and the link. A question's or answer's body is never
stored with a notification or sent; the link shows it under the reader's own
access. Without email or Slack configured, the inbox row still lands.

This stops being right when a question event must carry its body or an answer,
or when an event reaches people by something other than a route, such as
followers of a resource.

## Backups

All nine tables are backed up and restored. `audit_event`, from which the usage
tables derive, is already backed up with more detail than they hold, and
`usage_rollup_state` must travel with the usage tables: restoring it without
them would leave the next rollup unable to rebuild the lost days.

## The usage rollup

`usage_rollup(settle interval default '2 minutes')` returns
`{rows_read, usage_read_upserted, days_recomputed, purged: {usage_read,
usage_day, search_miss}, watermark}`. One run:

1. takes a transaction advisory lock and locks the watermark row, so two runs
   serialize and the second finds nothing new;
2. reads at most 200,000 audit rows after the watermark, stopping before the
   first row younger than `settle`, so an audit insert still in flight is not
   skipped (audit rows are single-statement inserts, so their id and commit
   are milliseconds apart);
3. maps the reads below, adds them to `usage_read`, and moves the watermark;
4. recomputes `usage_day` for the days it touched from `usage_read`;
5. purges `usage_read` and `search_miss` older than 90 days and `usage_day`
   older than 400.

The runner calls it from the core job `usage` (`jobs/usage.py`), scheduled
hourly at minute 0 beside `expire_query_results`, with no project input and no
secret beyond the runner's database URL. A run calls `usage_rollup()` again
while the last call read a full 200,000-row batch, at most 20 calls, so one
run never runs long and the next continues from the watermark. It records one
step, `usage`, whose `rows` is the audit rows read and whose `detail` holds the
summed results of the calls. The job never selects `audit_event`; `jobs_rw`
cannot (`stack/runner/tests/jobs/usage_security_test.py`). The job name needs
no migration: `ops_job_args_valid` accepts any other job name.

Days are UTC calendar days of `audit_event.at`. Audit rows older than 90 days
are passed over: their `usage_read` would be purged at once, and `usage_day`
could not be recomputed from it.

A read is an audit row with `decision = 'allow'`, a person or service account
principal, and no `impersonation_id` or `preview_actor_id`. An admin's
impersonated read is the admin seeing what someone else sees, not a use by
either; an alert preview is the alert author testing a rule. Both are left
out.

| Action | resource_kind | Further rule | Counts as |
|---|---|---|---|
| `query` | `dataset` | `status = 'ok'` (the result row, not the `decided` row) | the dataset, and `dataset.metric` for each name in `metrics` |
| `describe` | `dataset` | `status = 'ok'` | the dataset |
| `describe` | `catalog` | `status = 'ok'`; `resource_id` of `metric:`, `dataset:`, `dbt_model:` or `source:` | that metric, dataset, model or source |
| `view` | `page` | `resource_id` `page:<path>` (the page list `pages` is not a read) | the page |
| `view` | `report` | `resource_id` `report:<path>` (the report list is not a read) | the report |
| `view` | `model_sql`, `model_tests` | `resource_id` `dbt_model:<name>` | the model |
| `notification_delivery_query` | `dataset`, `metric` | `status = 'ok'` | the dataset, and `dataset.metric` for each name in `metrics`, or the metric, through door `report`. The delivery writes its allowed row for the alert metric's own dataset with `metrics` naming the metric |
| `sync_result` | `sync` | `status = 'ok'` | the dataset its grant's authorizing audit row names, through door `sync` |

Not reads: `download_query_result` and `read_query_result` (the query that
made the result was counted), `link_query`, `export` (the renderer's own reads
are counted), alert checks and previews (`via` `alert_check` or `alert_test`),
`download_link`, and every denied or `decided` row. A key that fails the
target CHECK, such as a name the audit log stored as a digest, is dropped.

The door comes from the action first, then `via`:

| Source | Door |
|---|---|
| `sync_result` | `sync` |
| `notification_delivery_query` | `report` |
| `via` `browser` or `web` | `web` |
| `via` `mcp` | `mcp` |
| `via` `api` or `cli` | `api` |
| `via` `download_link`, `alert_check`, `alert_test` | not a read |

The principal: a service account is an `agent` under its name. A person
reading through MCP is an `agent` under `mcp:<person id>`, so the person's own
reads and their agent's count apart. Any other person read is a `person` under
the user id.

The team is the reader's team at read time: of the roles in
`audit_event.roles`, the first by name (C collation) that has a `team_home`,
or null. Since 15 December 2026 a team is a role `shell.yml` declares
(`docs/decisions/team_curation.md`), and the usage figures name only those. The
rollup does not know that list yet: a read by someone who also holds an access
role with an old home can be stored under that role, and is then counted in no
team, and a declared team without a home has no readers of its own.
Within one day, resource, principal and door, the team of the latest rolled-up
read wins.
