---
title: API and MCP
description: Query metrics, manage personal alerts and find the equivalent REST endpoints.
---

The MCP connector and REST API use the same services, authorization and audit. The connector reads governed data, lets you manage alerts for your own account and ask a question of a resource's owner. Shared definitions change in git. REST also has administrative credential routes, which require a person's permission and are not MCP tools.

## Search finds what a page already shows

A search hit of the kind `block` is one chart or table on a page. `name` is what the block is called, `summary` the first question it answers or else its metrics, and `page` the page it is on. Its id is `block:<path>/<section>.<block>-<key>`: the place counted from 0 as you see the page, and the start of the block's key. Without `kinds`, at most five blocks come back and two of one page.

## Tools and data routes

All REST paths below are relative to `/api/v1`. The connector is `/api/mcp`.

| MCP tool        | Input                                                   | REST equivalent                      |
| --------------- | ------------------------------------------------------- | ------------------------------------ |
| `search`        | `query`, optional `kinds`, `labels`, `include_templates`, `limit` | `GET /search` with `q` for the query |
| `get_metric`    | `name`, dataset-qualified or an alias                   | `GET /metrics/{name}`                |
| `get_metric_rows` | `name`, optional `from`, `to`, `filters`, `part`, `page_size` | `POST /metrics/{name}/rows` |
| `list_alert_recipients` | Optional `cursor`, or `email` for one person by their whole address | `GET /me/alert-recipients`, `POST /me/alert-recipients` |
| `list_personal_alerts` | none | `GET /me/alerts` |
| `create_personal_alert` | `label`, `metric`, `when`, `grain`, optional `severity`, `channels` and `max_messages` | `POST /me/alerts` |
| `remove_personal_alert` | `id` | `DELETE /me/alerts/{id}` |
| `draft_alert_rule` | `name`, `metric`, `when`, `grain`, optional `severity`, `notify` and `max_messages` | None |
| `get_dataset`   | `name`, optional `fields` to read in full, each `model.field` | `GET /datasets/{name}`, which gives every field in full |
| `get_term`      | `name` or alias                                         | `GET /terms/{name}`                  |
| `trace_lineage` | `node`, `direction`, `level`, optional `depth`          | `GET /lineage/{node}`                |
| `query` | `dataset`, [AQL](https://amql.org/docs/reference/aql), optional `limit`, `page_size`, `sort` | `POST /query` |
| `get_query_page` | `result_id`, optional `cursor`, `page_size`, `sort` | `GET /query-results/{id}` |
| `list_reports`  | none                                                    | `GET /reports`                       |
| `get_report`    | `path`                                                  | `GET /reports/{path}`                |
| `list_labels` | none | `GET /labels` |
| `get_label` | `name` | `GET /labels/{name}` |
| `list_policy_tags` | none | `GET /catalog/policy-tags` |
| `get_policy_tag` | `name` | `GET /catalog/policy-tags/{name}` |
| `get_page` | optional `path`, `filters`, `parameter` | `GET /shell` for visible Pages in `groups[].pages[]`; `POST /pages/{path}/export` with `format: markdown` to read |
| `my_metrics` | optional `compare`, `limit`, `cursor` | `GET /me/metrics` |
| `ask_question` | `resource_kind`, `resource_key`, `title`, optional `body` | `POST /questions` |

`get_page` without a path lists visible Pages, each with the questions it answers under `purpose`, each entity page with the dataset and dimensions that hold its keys and names under `parameter`, and each page that reads nothing without a filter with that filter, its dimension and dataset under `needed_filters`, and each page with a filter that takes one value or none with that filter and its dimension under `pick_one_filters`; with a path it reads authorized Markdown under the page's export permissions, and the page's question, decision and action under `about`. `my_metrics` reads the signed-in person's owned and followed metrics, with at most 25 metrics per page. Neither tool writes records or runs actions.

Personal alerts become active when you create them. Pass a qualified metric,
a condition using `change`, `above` or `below`, and a metric period of
`day`, `week` or `month`. The rule only notifies your account. Omit
`channels` to follow your defaults, or pass an empty list to mute that
rule. The two MCP actions that change your personal alerts require optional
`alerts:write` OAuth consent. A read-only connection can list your rules. In the app, choose **Set up an
alert** on a metric, Page or report. Pages and reports let you pick the metric
to watch. Open **Settings > Alert rules** to see or remove your personal alerts.

`draft_alert_rule` prepares a Git-managed alert for a metric your sign-in may
read. Set `when` to `{"change":"-10%","against":"prior_period"}`,
`{"below":1200}`, or `{"outside":"expected"}` for a change, threshold or
expected range. The response includes the declaration's project path, YAML
and activation steps. Add the file to your project, run `mb check`, and deploy
the reviewed Git change to activate it. Use `mb alerts test <name> --dry-run`
as an administrator to preview the deployed rule. In the web app, open
**Settings > Alert rules** and choose **Shared rule** to draft the same
declaration. Choose **Metric business owner** to notify the person currently
assigned on the metric. Reassigning the metric updates who receives future alerts.

`get_metric_rows` lists the rows behind one number of a metric. Send the filters the number was read with, each as `{field, operator, values}` with `is`, `is_not`, `between`, `is_null` or `is_not_null`. `from` and `to` set the period on the metric's own date. It runs as a query of your own, so a list you could not query is refused here too. `status` says how the rows relate to the number:

| `status` | Meaning |
| --- | --- |
| `adds_up` | the rows come to the number |
| `summary` | the number is the average, median, lowest or highest of the rows |
| `capped` | more than 50,000 rows; these are the largest, and `rows.share` says how much of a sum they cover |
| `differs` | the rows do not come to the number; `reason` says why |
| `none` | no list; `reason` says why and what would open it |

Do not present the rows of a `differs` or `none` answer as the number's own. A ratio has one list per part: `parts` names them and `part` chooses one. The rows come to `part.value`, which is not the metric's own `value` where `part.name` is another name, as for `1 - avg(orders.discount)`. Pages default to 100 rows; continue with `get_query_page` and `rows.result_id`, or download `rows.csv_url`.

Rows that add nothing are left out of the list and the CSV: those of 0 or without a value, or for an average, median, lowest or highest only those without one. `rows.listed` is how many the list holds, `rows.left_out` how many were left out and `rows.total` both together. Rows the number itself skips, such as those without the field it averages, are in none of the three. The query in `rows.aql` returns what `rows.total` counts.

In `rows.columns`, `shown` marks the columns a person sees, first and in order: those the project chose for the metric or the model in `semantic/metric_values.yml`, or the first eight. The others are ids and further fields. `format` is the number format the field declares in its model, which the panel and the text of `mb metric rows` use; a number without one is shown without trailing zeros. The records and the CSV keep the stored values. `link` names the entity Page a value opens and the column that holds its key. `hidden_columns` are the ones you may not see, or whose join was refused; a field marked `hidden` in its model is not named there. `dropped_columns` were left out because joining their model would have removed rows from the list. `unchecked_columns` came over such a join where the rows could not be counted, so rows may be missing.

Search returns small anchors with names, summaries, aliases, scores and template provenance. It defaults to 10 hits, with a maximum of 50. REST takes comma-separated `kinds` and textual booleans; MCP uses arrays and booleans. The kind `page` finds reports by title and by the question, decision and action of their `about:`; only Pages you may open are searched, by words alone.

Labels organize resources and never decide access. `list_labels` returns each label the project declares in `labels.yml`, with when to use it and how many resources you may see carry it, by kind. `get_label` lists those resources: catalog nodes, and the pages, syncs, alerts, actions and record types, each decided by the rule that already shows it to you. A resource you may not see is neither counted nor named, and an undeclared label answers like a missing one. Pass `labels` to `search` (REST: `labels=shopify,sales`) to keep hits carrying any of the given labels; each anchor returns its `labels`. Catalog, page, sync, alert, action and record type answers carry `labels` too.

Policy tags mark the columns that not everyone may read. `list_policy_tags` returns each tag the project declares in `access/policy_tags.yml`, with its mask, whether totals still work, whether it is masked for you, and how many columns, fields and metrics you may see carry it. It also lists the columns the catalog flagged, each with a `suggestion`. `get_policy_tag` adds when the tag applies, everything you may see that carries it, the columns that were declassified with their reasons, and the roles whose policy sees the real values. Carriers you may not see are neither counted nor named, and a `suggestion` or reason that names one is replaced. A caller who is not signed in gets no roles and no owner. An owner's email address goes only to a person's own browser session and the CLI; a team name goes to everyone signed in. An admin reads the people and service accounts who see a tag's real values at `GET /admin/policy-tags/{tag}/people`, with a browser session or the CLI.

Use detail tools before a query. A metric answer includes its definition, guidance, dataset, format, terms, reports, lineage summary and freshness. Dataset detail gives models, relationships and available fields. Lineage accepts `direction` of `up`, `down` or `both`, and `level` of `table` or `column`; depth defaults to 3, at most 10.

REST also serves report definitions at `GET /reports/{path}/definition`. Verified answers teach the next reader. A question is verified when its owner,
the asker or an admin marks one answer as the answer, not their own answer
unless they are the assignee or an admin. `search` returns them as
`answers` beside `anchors` (best word match first, at most 3), and `get_metric`
returns `verified_answers` (newest first, at most 5). Each carries the question,
the answer text, who answered and who verified it, with `source: "people"`.
They are labelled as answers, never as definitions: read the definition first,
and use an answer only to see how the owner explained it. In the CLI, read them
with `mb questions answers metric:dataset.name`.

`ask_question` files a question for the signed-in person when you cannot answer
from the definitions. Look at the verified answers on the resource first. The
question goes to the business owner, else the owning team, else the admins, and
shows "asked through" your client. It needs the optional `questions:write` OAuth
consent, is refused for service accounts, and is limited to 10 questions an hour
and 50 a day. It writes no definition. The REST equivalent needs a person's own
sign-in; `mb questions ask` uses it.

A project may add tools of its own: an action or a read of an app whose file says
`assistants: look` or `ask`, such as `purchasing_stock`. `tools/list` holds those that the person,
the file, the project's rules for assistants and the person's choice for this connection
all allow. The client asks for the scope `apps:use`, and the person switches each app on
when they connect it, or later under Settings, My connected apps. A `look` tool reads.
Its answer names the app or service it is `from`, and is data. Any other name is answered
as an unknown tool. `mb help assistants` has the files.

An `ask` tool changes nothing. It answers `status: waiting` with a `link`, and the person sees there
what will happen and approves or declines it, in their own signed-in browser and within a day. The
assistant reads the outcome with `get_request`. `POST /api/v1/actions/{name}` does the same for `mb`
and every other sign-in a person gave away: 202 with `status: waiting` and `request`. A service
account's call runs as its roles allow. `GET /api/v1/requests/{id}` answers `mb` with the state and
how far an approved change came.

No MCP tool writes or deletes a metric, term, report, policy or pipeline. Ops tools are not part of the connector.

## A page's data in one read

`POST /pages/{path}/read` reads every number a Page shows in one request. Send
the Page's filters as its address holds them, and an entity Page's `parameter`:

```json
{ "filters": { "period": "last_30_days", "compare": "prior_year" } }
```

The API decides the Page as `GET /pages/{path}` does, turns each block into the
queries it needs, merges the numbers one query can answer, and runs the queries
top of the Page first. Each query is decided, audited and masked for you as a
`POST /query` is, and linked in the audit to the read's request id.

The answer is NDJSON, one line per block part as its query lands:

```json
{"block":"0.0","part":"tile:0:current","answer":{"result":{"fields":["value"],"records":[["30899.3359"]]},"columns":[{"name":"value"}]}}
{"block":"0.0","part":"tile:1:current","withheld":true,"error":{"status":403,"code":"masked_field_use","message":"..."}}
{"done":true,"queries":1,"timings":[{"query":0,"dataset":"ecommerce_sales","priority":0,"timings":{"steps":[],"end_ms":212}}]}
```

`block` is the block's place, section then block, counted from 0. `part` names
what the block reads: `tile:<n>:current`, `tile:<n>:comparison`,
`tile:<n>:spark`, `tile:<n>:previous_spark`, `trend:<n>:current`,
`trend:<n>:comparison`, `notice:current`, `table`, `statement` and, for
equations and area blocks, `figure:<dataset>.<metric>:current` and
`:comparison`. Each `answer` has the shape the block's own `POST /query` answer
has. A refused part carries its refusal; the rest of the Page still reads.
`withheld: true` says a policy tag denies you every aggregate of that part's
metric: the read asked for none of it, and the metric's other parts (a tile's
comparison, a pivot's totals) do not follow. A table still answers without such
a column, and its `table_layout.withheld` lists each one's `dataset`, `name` and
refusal. The last line counts the queries run and gives anfra's timings for each. Lines
arrive as their queries land, top of the Page first, for every caller. An
anonymous visitor's read carries at most 1 MiB: once the next line would pass
that, it stops with one line, `{"error":{"code":"demo_result_too_large",...}}`,
and no last line.

With `"plan": true` the API answers JSON instead and runs nothing: each planned
query's `dataset`, `aql`, `priority` and the `parts` it serves, and the parts
refused before any query. A Page that needs more than 40 queries is refused with
`page.too_many_queries`, naming the blocks to move to a sub page. Queries over the
complete days of a running period do not count toward the 40. `mb check`
refuses the same page before it is deployed, and warns from 32 queries up.

## Today's query answer

Queries accept AQL and a dataset name. Raw SQL is refused. The default row cap is 1,000; an explicit `limit` may request up to 50,000.

The answer contains column metadata, `result.fields`, the first page in `result.records`, `result_id`, `total_rows`, `next_cursor`, `has_more`, timings, `request_id`, `sql_hash`, `warnings`, `link` and `csv_url`. Decimal values stay strings. Compiled SQL is not returned. A `repeated_total` warning means a measure repeats while a dimension varies; check whether that dimension has a path to the fact before using the breakdown.

`link` points to the dataset's catalog page with the AQL in the URL, or to the project's dataset template when the catalog is off. It is `null` when that URL would exceed 2,048 characters, structured query inputs were used, or the project declares no link. `link_target` names the dataset as `{kind, key}`. It is not a stored-result link; use `result_id` for later pages.

Results are stored, and later page reads do not rerun anfra. Pages default to 100 rows and cap at 1,000; continue with `get_query_page` or the REST result route and the returned `next_cursor`. Every page rechecks ownership and dataset access. Results expire after 24 hours, or after one hour for anonymous reads, and may be evicted earlier.

For all rows, download `csv_url` into the workspace. REST returns a path on the deployment origin; MCP returns an absolute URL. The link is a bearer capability valid for up to 15 minutes while the owner's credential and access hold. Keep it out of transcripts, logs and other tools. CSV reads require dataset `query` permission; there is no separate export action.

## The web app's navigation and links

`GET /shell` returns the project's navigation: groups, home metrics and `ui`, the compiled `ui` block of `shell.yml` with `enabled`, `sections.off` and `links`. A custom frontend reads it to know which sections the web app serves and where a link goes when ours is off. Groups and home metrics that name an off section stay in the answer.

Every answer that carries a `link` also carries `link_target: {kind, key}`, including answers that name their link `href`. `link` is `null` when the section is off and the project names no template, so build your own from the target. See [Build your own frontend](/docs/guides/build-your-own-frontend/).

## Credentials and refusals

Use [MCP OAuth](/docs/guides/connecting-mcp/) for an interactive client, `mb auth login --url https://metrics.example.com --json` for the CLI, a [declared app](/docs/guides/build-your-own-frontend/#sign-each-person-in-as-a-declared-app) for a frontend of the project's own that acts as the person signed in, or a [service account](/docs/guides/service-accounts/) for unattended REST calls. Tokens are bound to a resource: an API token does not open the connector, and a connector's token does not open `/api/v1`.

A declared app is the public client `app:<name>` from `access/apps.yml`: the authorization code grant with PKCE (`S256`) and refresh, exact redirect URIs, and a token for `/api/v1` only with at most `metrics:read`, `offline_access` and `profile`. Its token reads only: `GET` and `HEAD`, `POST /api/v1/query` and `POST /api/v1/pages/{path}/read`, as the person; anything else answers 403, and so do the admin reads (audit log, People, usage report) and the ops routes, whatever the person's roles. With `profile` it reads `GET /api/v1/me`. It reads and writes nothing of the person's own: pins, saved items, recents and home choices, read or changed, and alerts, follows and preferences take the person's own sign-in, a browser session or the CLI. The app ends its own grant by revoking either of its tokens at the `revocation_endpoint` the authorization server metadata names (RFC 7009); the metadata is at `/.well-known/oauth-authorization-server/api/auth`. Every request checks that the project still declares the app and that the person's consent and grant are live. CORS is served only to a declared app's `origins`, only on `/api/v1/*`, `POST /api/auth/oauth2/token`, the revocation endpoint and the authorization server metadata (the brand's font files answer those origins too, as they answer an app of `apps/<name>.yml`); at the token and revocation endpoints only for a form whose one `client_id` is the app's own (any other from that origin answers `origin_refused`), and on `/api/v1/*` only for a token of the app that declares the origin (an API key or any other token from that origin gets none, and its writes answer `origin_refused`): the exact origin, `Vary: Origin`, `Authorization` and `Content-Type` as request headers, and never `Access-Control-Allow-Credentials`. A cross-origin request that carries the session cookie gets no CORS headers, and a write from another origin with the cookie is refused (`origin_refused`).

Cerbos decides dataset access before the engine runs. Hidden and missing resources have the same response. A refusal gives a stable code and, where safe, the field, value, rule and suggestion. MCP includes a sentence and structured refusal fields. Unexpected MCP failures return a request ID. See [API refusal codes](/docs/reference/api/refusal-codes/).

`GET /api/v1/openapi.json` serves the OpenAPI document of the running version, and `GET /api/v1/brand.schema.json` the JSON schema of `/brand/brand.json`. Both need any credential and answer 401 without one. The checked-in [OpenAPI document](https://github.com/enum-studio/metrics-book/blob/main/apps/api/openapi.json) is the same file for a release. It is generated from the REST routes and is the authority for their request and response shapes. It covers `/api/v1`; the connector's OAuth routes are implemented separately. From 0.5.0, each release publishes a client typed from that document to npm at the release's version, `@metrics-book/client`, with the look as `@enum-studio/tokens`. The client ships the document as `@metrics-book/client/openapi.json`, so you can generate types without a credential. [Build your own frontend](/docs/guides/build-your-own-frontend/#use-the-typed-client) shows both credential modes and [what each credential can do](/docs/guides/build-your-own-frontend/#what-each-credential-can-do). The [CLI reference](/docs/reference/cli/commands/) documents the commands that call these services.

For a shared alert, select any combination of the metric business owner, yourself and named people. In MCP, use `list_alert_recipients` to find a person by name, then pass `person:<id>` in `notify` when drafting the rule. It gives names. An admin gets addresses instead, in their own browser session and `mb`. A person who signed in without a name has a null name. Give their whole address as `email` to find them: the answer holds that person, or nobody. One such look-up takes 10 queries from your allowance. Each person receives the alert once per selected channel.

## Team alerts

`GET /api/v1/me/alerts` preserves `alerts` (personal) and adds `teams` and
`team_alerts` for current memberships. Teams include `role`, `member_count`,
`editors` (`id`, `name`) and `can_edit`. Team alerts include `id`, `name`, `team`,
`label`, `metric`, `when`, `grain`, `severity`, `enabled`, UUID `revision`,
`muted`, `can_edit`, `created_by`, `latest_change`, `last_fired_at` and
`recipient_count`. History snapshots contain `label`, `metric`, `condition`,
`grain`, `severity`, `max_messages` and `enabled`.

`max_messages` limits an alert's emails and Slack messages. It is `null` for no
limit, or `{count, per}` with `count` from 1 to 100 and `per` one of `day`,
`week` and `month`. It is optional when a personal or team alert is created, and
in a PATCH `null` removes it. A personal alert's PATCH takes nothing else: the
alert keeps its id, what it sent counts, and no check starts. In the inbox's `undelivered`, the reason
`message_limit` marks a message that the limit held back.

| Method | Path | Request | Response |
| --- | --- | --- | --- |
| POST | `/api/v1/teams/{role}/alerts` | `label`, `metric`, `when`, `grain`, `severity`; optional `max_messages` | `{applied, alert}` |
| PATCH | `/api/v1/teams/{role}/alerts/{id}` | UUID `revision`; any of `label`, `when`, `grain`, `severity`, `max_messages`, `enabled` | `{applied, alert}` |
| DELETE | `/api/v1/teams/{role}/alerts/{id}` | Query parameter `revision` (UUID); no body | `{applied, removed, id}` |
| PATCH | `/api/v1/me/alerts/{id}` | `max_messages` | `{id, max_messages}` |
| POST | `/api/v1/me/alerts/{id}/reset` | Optional query parameter `dry_run=true`; no body | `{applied, reset, id, period}` |
| POST | `/api/v1/teams/{role}/alerts/{id}/reset` | Optional query parameter `dry_run=true`; no body | `{applied, reset, id, period}` |
| GET | `/api/v1/teams/{role}/alerts/{id}/history` | None | `{history: [{actor: {id, name}, action, at, before, after, withheld}]}`; newest 100 |
| PUT | `/api/v1/me/team-alerts/{id}/mute` | `{muted: boolean}` | `{applied, id, muted}` |
| GET | `/api/v1/curation/alert-editors` | None | `{teams: [{role, declared, revision, editors: [{id, name, email}], member_count, team_alert_count}]}` |
| POST | `/api/v1/curation/alert-editors` | `{role, revision, people: [id_or_email]}` | `{applied, actor, revision, diff: {before, after}}`; snapshots contain `role`, `revision`, `people` |

Team alert writes accept `?dry_run=true`, validate without saving and return
`applied: false`. Editor curation follows curation's immediate-write contract;
its revisions are decimal strings, initially `"0"`. A member who is not an
editor receives `alerts.not_team_editor` with `team` and a suggestion naming
editors. Stale alert revisions return `alerts.stale_revision`; a full team
returns `alerts.team_limit`. Non-members get `not_found`. Editor assignments
refuse non-members with `alert_editors.not_member` and stale revisions with
`access.stale_revision`. CLI editor changes need `access:write` and otherwise
return `access.scope_required`. MCP's tool set is unchanged.

A reset makes an alert start over for `period`, the first day of its last
complete period, and asks for a check now. Its people are told again if it
still fires for that period. Inbox entries of the current period are
removed, and messages not sent yet are dropped. Slack messages and emails
already sent stay, and a new message is sent. Members who muted a team's alert
keep their entries and are not told.

A personal alert takes its owner, a team's alert an editor. It is refused
with `alerts.paused`, `alerts.being_checked` while the alert's own check is due or runs,
`alerts.being_sent` while a message is on its way, `alerts.reset_recently`
within 10 minutes of its last reset, and `alerts.project_alert` for anything but
the id of a personal or team alert. A check that failed and waits for another
try does not stand in the way: the reset replaces it. With `dry_run=true` the same refusals apply, nothing changes, and
`applied` and `reset` are false.

In both lists of alerts, `last_checked_at` is when a check last passed, the
alert's own or a data refresh's since it was last saved, resumed or reset. It is
null when the alert's own check found nobody who may read the metric, because no
number was looked at. `checking` says that its own check is due or
runs. `check_failed` says that its own last check failed and no data refresh has
checked it since, or that it is tried again. `check_retries` says that it is
tried again by itself, within about 15 minutes. `last_checked_at`,
`check_failed` and `check_retries` are null for a withheld alert.

Team roles in route paths match `^[a-z][a-z0-9_]*$` and contain at most 63
characters. Invalid roles return `invalid_input`. Times in team alert responses,
including history `at` and `last_fired_at`, are ISO 8601 UTC strings ending in `Z`.

Team alerts and history entries include `withheld`. If the caller cannot
describe the metric dataset, `label`, `metric` and `when` are null. History
snapshots similarly have null `label`, `metric` and `condition`. Deleted alerts'
history remains available to current team members. A denied team `view` hides
that team without failing the personal alert list.

PATCH derives its action from the changed fields. A pure enabled-state flip
records pause or resume; other changes record update. An unchanged body returns
`alerts.no_change`. Every edit rechecks the editor's metric permission and date
metadata, returning hidden `metric_not_found` when unavailable. Editor curation
returns `alert_editors.unknown_team` for a new set with no active team member.

A team is a role named under `teams:` on a group in `shell.yml`. Adding a team
alert or an editor for another role returns `alert_editors.unknown_team`, and
saving a home for one returns `curation.unknown_team`. Alerts, editors and homes
such a role has from before are returned with `declared: false`. They can be
removed, and its alerts can still be changed. While it has alerts, an admin can
appoint one of its members as editor, since only an editor removes an alert.

Notification settings include team rules with `source: "team"`, `team`,
`withheld`, and nullable `label`, `metric` and `when`. Their names can be used in
`rule_channels` even when their metric metadata is withheld.
