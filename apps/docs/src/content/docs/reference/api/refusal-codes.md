---
title: API refusal codes
description: Service refusal codes shared by REST and the MCP connector, and what to do next.
---

Match on the stable code, then follow the suggestion. REST service refusals
carry `error`, `message`, `field`, `value`, `rule` and `suggestion`. MCP returns
`isError: true`, a text explanation and structured `code`, `field`, `value`,
`rule` and `suggestion`. Fields without a value are null. MCP service refusals always
use HTTP 200. A single call returns the `isError` tool result above; a dropped batch
returns a JSON-RPC response array with an error for each id and the same fields in
`error.data`. For `answer_budget_full`, both carry `retry_after_seconds` in the
structured body and a `Retry-After` header. REST keeps HTTP 503 for
`answer_budget_full` and HTTP 400 for `answer_over_share`.

This table lists every code in `apps/api/src/services/codes.ts`. Hidden and
missing catalog details have the same status and fixed refusal bytes.
An ambiguous name lists only visible candidates.

| Code | REST HTTP status | Next step |
|---|---|---|
| `access.admin_required` | 403 | Ask an admin to sign in and make the curation change. |
| `access.assignment_exists` | 409 | Read the live assignment for this provider and identity, then update it instead of adding one. |
| `access.impersonation_read_only` | 403 | Impersonation reads only. End it and sign in as yourself to change anything. |
| `access.last_admin` | 409 | Grant another verified person admin before removing the last active direct admin. |
| `access.owner_cannot_query` | 403 | Choose an owner who may query the metric, or invite the person with the dataset roles first. |
| `access.password_no_assignment` | 409 | Invite the address first with `mb access invitations create --email ADDRESS --provider password --role viewer`. |
| `access.password_other_provider` | 409 | Let the person sign in with their own provider, or ask a maintainer to move them to password sign-in. |
| `access.password_sign_in_off` | 409 | Add `password` to `sign_in.providers` in `stack.yml`, then review, build and deploy. |
| `access.pause_not_found` | 404 | Name an app or a connection of the project; `mb access pauses` lists both. |
| `access.person_required` | 403 | Budgets are set by a person's own sign-in: run `mb login` with your own account. |
| `access.scope_required` | 403 | Sign in again with the `access:write` scope, as `suggestion` shows (`mb login --scopes access:write --url ...`). |
| `access.self_suspend` | 409 | Ask another admin to suspend this person. |
| `access.sensitive_self` | 409 | The change gives you a sensitive permission of an app. Ask one of the administrators named in `value` to make it. |
| `access.stale_revision` | 409 | Read the alert editors again and send their current revision. |
| `access.target_unavailable` | 404 | Uses `field: "person"` and a null value. Read the access assignments or people available to you. |
| `action_not_found` | 404 | List the actions with `mb actions list`, then run one of them. |
| `actions.app_changed` | 409 | Nothing was sent. Read the shell again, show the person what it says of the app, and send its `version` as `app_version`. |
| `actions.batch_duplicate` | 400 | Remove one of the two indexed items, or choose a different period or split value. |
| `actions.batch_size` | 400 | Send between 1 and 400 items; split larger inputs into separate batches. |
| `actions.choice_not_fetched` | 409 | Nothing was sent. Open the form again and pick from its list. A choice counts for 24 hours after this person was given it. |
| `actions.connection_not_yet` | 501 | Run an action that writes records until connections are sent. |
| `actions.field_required` | 400 | Send a value for every field the action requires. |
| `actions.field_unknown` | 400 | Send only the fields the action declares. When a nearest field exists: `Send "<field>", the nearest field.` |
| `actions.guest_day` | 429 | A guest of an open demo sent 5 in 24 hours. Come back tomorrow. |
| `actions.guest_waiting` | 429 | Read the status of the guest's last send, and send again when it is done. |
| `actions.key_held` | 403 | Nothing was sent. The column of the row's key, or of a key picked in the named field, has a policy tag that `unmask` does not name, or that this person sees masked. Act in the app instead, or ask someone who may see it. |
| `actions.not_continued` | 409 | Nothing was sent. `value` says why the send cannot be continued: look at what it did, under Sent, and start again with what is missing. |
| `actions.outcome_unknown` | 500 | The record write may have been saved. Look at the row and its history before you send it again. |
| `actions.outside_within` | 403 | Send one of your own values, which `rule` lists. When you have none, ask whoever manages access for one. |
| `actions.paused` | 409 | Nothing was sent. Ask whoever manages access when the app or the connection in `value` is resumed, then press again. |
| `actions.press_id_required` | 400 | Send `press_id`, a new UUID for each press, and the same one when you repeat it. |
| `actions.press_reused` | 409 | Look at the send of the first press, then use a new `press_id` for another. |
| `actions.refused` | 403 | Send other values, or ask someone who may run it with these. The message is the policy's own sentence where it has one. |
| `actions.row_changed` | 409 | Nothing was sent. The row is called something else, holds other values, or has come into the data or gone from it, since the person was shown it. Show them the name and the values under `row`, and send its `digest` as `row_digest` when they say yes. |
| `actions.row_held` | 403 | Nothing was sent. A column the action sends of its row has a policy tag that `unmask` does not name, or this person sees it masked. `columns` gives its name and label. Ask someone who sees it in the clear. |
| `actions.row_too_large` | 409 | Nothing was sent. The columns under `from_row` hold over 30,000 bytes for this row. List fewer or shorter ones in the action's file. |
| `actions.row_unconfirmed` | 409 | Nothing was sent. Show the person the row's name, or that it is not in our data yet (`row.name.not_in_data`), and every value under `row`, and send its `digest` as `row_digest` when they say that it is the one they mean and that these may leave. |
| `actions.row_unknown` | 403 | Nothing was sent. Pick a row from the list the form searches. A row this person may not see is refused as one that does not exist. |
| `actions.row_unsendable` | 409 | Nothing was sent. A value under `from_row` holds a NUL character, which cannot be sent. `value` names the column: correct it where it comes from, or leave it out of the action's file. |
| `actions.unconfirmed` | 409 | Read what the message says would be deleted, then send `confirm` with the value the answer gives. |
| `alert_editors.not_member` | 400 | Name only existing members of the team as editors. |
| `alert_editors.unknown_team` | 400 | Use a team `shell.yml` declares that has active members; `suggestion` lists them. |
| `alerts.being_checked` | 409 | Wait a few seconds for the alert's own check to end, then reset it. |
| `alerts.being_sent` | 409 | Wait a minute for the message on its way to end, then reset the alert. |
| `alerts.invalid_period` | 400 | Name the first day of a complete period on the alert's grain, as `suggestion` shows. |
| `alerts.no_change` | 400 | Send at least one changed field. |
| `alerts.not_team_editor` | 403 | Ask one of the team's alert editors, which `suggestion` names when there are any. |
| `alerts.paused` | 409 | Resume the alert; it is checked at once. A paused alert has nothing to reset. |
| `alerts.project_alert` | 409 | Send the id of a personal or team alert. A project alert changes in git. |
| `alerts.reset_recently` | 409 | Wait until the time `suggestion` names; an alert is reset at most once in 10 minutes. |
| `alerts.stale_revision` | 409 | Read the alert and send its current revision. A reset sends none: try it again. |
| `alerts.team_limit` | 409 | Delete a team alert before creating another; a team keeps at most 32. |
| `ambiguous_name` | 409 | Retry with one of the visible ids in the suggestion. |
| `answer_budget_full` | 503 | Wait for `Retry-After`, or lower `limit`. |
| `answer_over_share` | 400 | Use the measured `limit` in the suggestion; MCP batches can also be split. |
| `answer_too_large` | 400 | Lower `limit`, select fewer columns or aggregate. |
| `api_key_not_allowed` | 400 | Declare `api_key` in the account's `credential_kinds` in git and deploy. |
| `api_key_not_found` | 404 | Use the API key id returned when it was created. |
| `app_changed` | 409 | Read `GET /api/v1/shell` again, then open the app from it: the person or the origin is no longer the one the page was drawn for. |
| `app_not_found` | 404 | Read the shell for the apps you can open, then use one of them. |
| `app_part_not_found` | 404 | Use a name under `provides` in `apps/<name>.yml`, as `mb apps show` lists them. |
| `app_read_not_found` | 404 | Use a name under `reads` in `apps/<name>.yml`, as `mb apps show` lists them. |
| `app_token_refused` | 403 | An app's token lasts 60 seconds and names one app. Read with the one the page just sent with its call. |
| `app_work_limit` | 409 | End what no longer waits with `DELETE` on its address, or ask the operator to raise `MB_APP_OPEN_WORK`. |
| `apps.paused` | 409 | Somebody who manages access paused the app. Wait until it is resumed. |
| `ask_in_search.admin_required` | 403 | Ask an administrator to change the limit, or sign in as one. |
| `ask_in_search.forbidden` | 403 | Sign in to the app in your own browser; an administrator writes the policy that lets you use Ask AI. |
| `ask_in_search.not_a_block` | 400 | Ask the question again and read the answer it gives. |
| `ask_in_search.person_unknown` | 400 | Use the email of a person who has signed in; `mb ask limits show` and Access list them. |
| `ask_question_not_found` | 404 | Use the id of an answer you got from Ask AI. |
| `assistants.answer_late` | 503 | The service has not answered an assistant's `look` yet. It only reads, so try again in a minute. |
| `assistants.choice_refused` | 400 | Read what the connection may be given with `GET /api/v1/me/connections`, and send one of those levels for one of those apps. |
| `assistants.press_required` | 403 | Only the person continues a send, in their own browser. Ask them to open Sent. |
| `assistants.record_unreadable` | 403 | The person cannot read the record, so they could not judge a change to it. Ask an administrator for the right to read it. |
| `assistants.request_answered` | 409 | The request does not wait any more. Read it with `GET /api/v1/requests/{id}`. |
| `assistants.request_changed` | 409 | What it does is not what the page showed, so nothing was sent. Read it again and show the person what it says. |
| `assistants.requests_open` | 429 | Too many requests wait for this person. Ask them to answer some under Alerts, then ask again. |
| `busy` | 409 | Retry after the concurrent key operation finishes. |
| `chain_limit` | 409 | The day's runs by hand are used up. Wait until 00:00 UTC, or raise the setting `field` names in `stack.yml`. |
| `chain_limit_unset` | 409 | The build worker has not written the day's limit. Check that it runs the current release. |
| `compiled_plan_changed` | 503 | Retry after `Retry-After`: the definitions or published data changed while the query ran. |
| `confirmation_required` | 409 | Starting a run replaces a planned one or publishes over a rollback. Read `GET /api/v1/ops/chain`, decide, then send the `confirm` the `suggestion` shows. |
| `connection_not_found` | 404 | List admin connections and use a returned id. |
| `curation.invalid_home` | 400 | Fix the field named in `field` (`heading`, `role` or `items`), which the database refused. |
| `curation.item_replaced` | 409 | Read the team home again and add the item by name. |
| `curation.target_unavailable` | 404 | Use a team role, dataset.metric, an area name or a report path available to you. |
| `curation.unknown_team` | 400 | Use a team `shell.yml` declares; `suggestion` lists them. A home of another role can only be cleared. |
| `dataset_not_found` | 404 | Search for datasets you can use, then use a returned name. |
| `demo_auth_limited` | 429 | Wait for `Retry-After`; stop sending failed credentials from this address. |
| `demo_busy` | 429 or 503 | Wait for `Retry-After`, then retry when demo capacity recovers. |
| `demo_disk_low` | 503 | Ask the operator to expand the VM disk and filesystem above the free-space guard. |
| `demo_rate_limited` | 429 | Wait for `Retry-After` before more anonymous requests. |
| `demo_result_too_large` | 400 | Narrow the date range, select fewer columns or aggregate the query. |
| `engine_out_of_memory` | 503 | The query engine had no memory left for this query, usually on a second try too. Retry in a few seconds. If it fails again, narrow the period or select fewer columns. |
| `engine_query_failed` | 400 | The AQL was accepted but the warehouse could not run it. Check the warehouse and the dataset's models with `mb ops doctor --json` and `mb ops run --json`, then retry. |
| `engine_unavailable` | 502 | Retry after the query engine recovers. |
| `expiry_too_long` | 400 | Shorten `expires_in_days` to the stated limit. |
| `forbidden` | 403 | Ask a person with the required permission to perform the action. |
| `goals.direction_without_sort` | 400 | Add `sort` (`name`, `so_far`, `target`, `progress` or `landing`), or leave `direction` out: it only reverses a sort. |
| `goals.invalid_period` | 400 | Use a period in the plan's year (`YYYY`, `YYYY-Qn` or `YYYY-MM`), as `suggestion` shows. |
| `goals.plan_unavailable` | 404 | Choose one of the plans or years the `suggestion` lists. |
| `goals.split_not_offered` | 400 | Use one of the splits the `suggestion` lists for the budget. |
| `goals.too_many_queries` | 400 | Omit some splits or choose a plan with fewer goals: one goals read runs a capped number of queries. |
| `invalid_body` | 400 | Send the documented JSON object. |
| `invalid_cursor` | 400 | Use the previous audit page's `next_cursor` unchanged, once. |
| `invalid_dataset` | 400 | Supply the audit `dataset` filter only once. |
| `invalid_decision` | 400 | Supply the audit `decision` filter once, as `allow` or `deny`. |
| `invalid_depth` | 400 | Use a lineage depth from 1 to 10. |
| `invalid_direction` | 400 | Use `up`, `down` or `both`. |
| `invalid_expiry` | 400 | Use a positive whole number of days within the stated limit. |
| `invalid_from` | 400 | Supply one valid audit start time with its time zone. |
| `invalid_key` | 400 | Send a valid public JWK of the accepted type. |
| `invalid_labels` | 400 | Send 1 to 20 label names as `labels.yml` declares them; list them with `GET /api/v1/labels`. The MCP tool also refuses a label the project does not have. |
| `invalid_level` | 400 | Use `table` or `column`. |
| `invalid_limit` | 400 | Use a whole number within this operation's documented limit. |
| `invalid_principal` | 400 | Supply the audit `principal` filter only once. |
| `invalid_query` | 400 | Correct the AQL or search text using the refusal's rule. |
| `invalid_sort` | 400 | Sort by columns of the stored result with `asc` or `desc`, as `suggestion` shows. |
| `invalid_status` | 400 | Supply the audit `status` filter only once. |
| `invalid_to` | 400 | Supply one valid audit end time with its time zone. |
| `invalid_via` | 400 | Use `browser`, `mcp`, `api`, `cli`, `download_link`, `web`, `alert_check` or `alert_test` for the audit `via` filter. |
| `key_exists` | 409 | Make a new key pair with a new `kid`; ids are never reused. |
| `key_not_found` | 404 | Use the uploaded key's `kid` or public-key thumbprint. |
| `key_pair_not_allowed` | 400 | Declare `key_pair` in the account's `credential_kinds` in git and deploy. |
| `key_set_refused` | 400 | Send one public JWK at the top level, not a key set. |
| `label_not_found` | 404 | List the labels with `GET /api/v1/labels`, then use a returned name. |
| `map_tile_not_found` | 404 | Read `GET /api/v1/map-tiles` again, then ask for a tile of that version inside its areas. |
| `masked_field_denied` | 403 | Leave the field out: its policy tag (`value`) blocks it, and `rule` carries the tag's description. |
| `masked_field_filter` | 403 | Remove the filter on the masked field. Select it as a plain column, or use an aggregate its tag allows, as `suggestion` says; under `aggregates: deny` no aggregate passes. A record write narrowed by a masked key: leave `narrow.<key>` out, or ask for the tag. |
| `masked_field_passthrough` | 403 | Rewrite the AQL or query input without `sql_*`, `agg_*` or `ai_*` passthrough functions: `field` names where the call sits and `value` the function. Use AQL functions instead. |
| `masked_field_use` | 403 | Select the masked field as a plain column, or use an aggregate its tag allows, as `suggestion` says. |
| `measure_counts_two_ways` | 400 | Ask for the metrics the measure is built from, each in a query of its own, and combine them. |
| `measures_not_together` | 400 | One query would answer some of these measures wrong, and `rule` says why. Send the queries `suggestion` lists, with the same filters and breakdowns, and join their rows yourself. |
| `metric_not_found` | 404 | Search for metrics, then use a returned name or id. |
| `metric_rows.invalid` | 400 | Read `rule` and `suggestion` on the refusal, and ask for a field and value the metric's rows offer. |
| `metric_tree.no_positive_term` | 400 | Ask for a metric whose sum in `semantic/metric_tree.yml` adds at least one term. |
| `metric_tree.no_product_edge` | 400 | Ask for a metric that is the parent of a product edge in `semantic/metric_tree.yml`. |
| `metric_tree.no_sum_edge` | 400 | Ask for a metric that is the parent of a sum edge in `semantic/metric_tree.yml`. |
| `metric_values.not_offered` | 400 | Add the dataset's `date` in `semantic/metric_values.yml` to draw a trend, then deploy. |
| `model_material_busy` | 503 | Retry after `Retry-After`: the warehouse is updating. |
| `model_preview_not_found` | 404 | Use the model documentation and lineage available to you. |
| `model_profile_busy` | 409 | Wait for the current profile to finish, then ask again. |
| `model_profile_not_found` | 404 | Use a model with approved preview fields and dataset access. |
| `node_not_found` | 404 | Search, then trace a returned node id. |
| `not_found` | 404 | Run a query and use the result_id it returns. |
| `not_ready` | 503 | Retry after the api finishes setting up the account. |
| `ops.monitoring_not_configured` | 503 | Run the monitoring stack, or read usage by door from `GET /api/v1/usage`. |
| `ops_budget_exceeded` | 409 | Reserved: no api route raises it today. Read the refusal's `suggestion`. |
| `ops_busy` | 409 or 429 | 409: the same job, or a run of the whole chain, is pending or running; `value` is its request id. 429: wait for an existing read request to finish, since at most 20 read jobs run at once and 5 per principal. |
| `ops_invalid_input` | 400 | Remove the input `field` names: the operation takes none. |
| `ops_no_evidence` | 409 | The disk request has no bounded recorded result. Run `mb ops disk` again. |
| `ops_not_found` | 404 | Use the request id returned by an authorized mb ops command. |
| `ops_pending` | 409 | The disk request is still running. Watch it with `mb ops request <id>`. |
| `ops_request_failed` | 409 | The disk request did not pass. Run `mb ops disk` again. |
| `ops_scope_required` | 403 | Sign in again with `ops:write`, as `suggestion` shows (`mb login --scope 'metrics:read ops:write'`). |
| `ops_stale_plan` | 409 | Run `mbr run catalog` in the runner for this image, then retry. |
| `ops_unsupported` | 409 | Reserved: no api route raises it today. Read the refusal's `suggestion`. |
| `ops_write_uncertain` | 503 | The request may be queued. Inspect it with `mb ops request <id> --watch --json`, or `mb ops refresh-status` for a run of the whole chain, and never submit it again. |
| `page.too_many_queries` | 400 | Move the blocks the suggestion names to a sub page: a page read runs at most 40 queries. |
| `page_not_found` | 404 | Read the shell for the pages you may open, then use a returned path. |
| `pages.choice_not_offered` | 400 | A picture names how a reader has its block in `filters`, by the block's kind and place, such as `trend.0.1.metric`. Send a value `suggestion` lists, or leave the key out for the block as the page opens it. |
| `pages.export_block_left_out` | 403 | That block cannot be drawn as a picture: its `exports`, or else the page's, leave out `png`, or it reads data you may not query. Choose a place `suggestion` lists, or export the page as a PDF. |
| `pages.export_block_needed` | 400 | Send `block` with `format: png`, the block's place as `<section>.<block>` counted from 0, such as `0.1`. |
| `pages.export_block_unknown` | 400 | The page you may open has no block at that place. Choose one of the places `suggestion` lists. |
| `pages.export_block_unused` | 400 | Only `format: png` takes `block`. Leave `block` out for the whole page. |
| `pages.export_not_yet` | 409 | Reserved: no api route raises it today. Read the refusal's `suggestion`. |
| `pages.export_off` | 403 | Choose a format in the page's `exports`, which `suggestion` lists. |
| `pages.export_theme_needed` | 400 | Send `theme` (`light` or `dark`) with `format: png`: the picture is drawn in the theme you read the page in. |
| `pages.export_too_many` | 429 | Wait for one of your queued downloads to finish (`retry_after` says how long), then ask again: one person may have 3 queued or running. |
| `pages.export_width_invalid` | 400 | Send the field as a whole number of pixels: `width` from 160 to 2000, `window_width` from 320 to 4000. |
| `pages.export_width_needed` | 400 | Send `width` with `format: png`: the block's width on your screen in pixels, from 160 to 2000. |
| `pages.export_width_unused` | 400 | Only `format: png` takes `width` and `window_width`. Leave it out for a PDF, PowerPoint or Markdown. |
| `pages.filter_needed` | 400 | Choose a value for the filter in `field` and send it in `filters`; `suggestion` says how to list the values. |
| `pages.filter_not_offered` | 400 | Send only filters the page has, by the names `rule` lists. The list of pages and the pages of the Metrics Book take none. |
| `pages.filter_takes_one` | 400 | Send one value of the filter in `field`, or an empty list for all where the page does not need it. |
| `pages.filter_value_unknown` | 400 | Send a value the filter in `field` takes, as `suggestion` writes it: a period or comparison by its name, such as `last_month`, never dates, and a dimension's value as it is stored. |
| `pages.filters_too_long` | 400 | Choose fewer filter values or open fewer rows, as `suggestion` says, or export Markdown, which has no such limit. |
| `pages.grain_not_offered` | 400 | Send one of the steps `suggestion` lists for the trend in `field`, or leave the key out to read the step the page opens on. |
| `pages.open_not_offered` | 400 | Use one of the keys `suggestion` lists, which name the tables of the page whose rows open, or leave the key out to read every row closed. |
| `pages.parameter_unused` | 400 | Leave `parameter` out: only a page about one entity, such as `products/[product]`, takes it. |
| `pages.split_not_offered` | 400 | Send one of the dimensions `suggestion` lists for the table in `field`, or leave the key out to read the split the page opens on. |
| `passthrough_not_allowed` | 403 | A `sql_*` or `agg_*` passthrough names a native function that may read more than its arguments, such as `query_to_xml` or `read_csv`, or no plain quoted name; every `ai_*` call is refused. `field` names where the call sits and `value` the function. Use AQL's typed functions, or a passthrough to a function that reads only its arguments, such as `sql_text('lower', field)`. |
| `pins.limit` | 409 | Remove a pin with `DELETE /api/v1/me/pins` before adding another; you keep at most 50. |
| `pins.order_invalid` | 400 | List each of your pins once, as `GET /api/v1/me/pins` shows them. |
| `pins.revision_conflict` | 409 | Read `GET /api/v1/me/pins` again and send its `revision`. |
| `policy_tag_not_found` | 404 | List the policy tags with `GET /api/v1/catalog/policy-tags`, then use a returned name. |
| `policy_tags.lineage_untagged` | 403 | Run the `suggestion`, usually `mb tags apply <tag> <upstream column> --downstream`, in the project and deploy. The column in `field` derives from a column carrying the tag `value` and declares neither the tag nor a declassify, so the catalog sync flagged it and every caller, admins included, is refused it. The message, `field` and `suggestion` name a column only when the caller may see it; otherwise `field` is `aql` and the suggestion says who can find the name. A stored answer or page export file read after the flag is refused on `result_id` or `id`. A sync over it is refused with the same code. |
| `preview_not_found` | 404 | Use a report and audience role available to you, with a rendered preview. |
| `private_key_refused` | 400 | Keep private material local; send only a new pair's public JWK. |
| `query_sql_too_large` | 400 | Select fewer measures or simplify the AQL: compiled SQL is at most 256 KiB. |
| `question_not_found` | 404 | List the questions you can see with GET /api/v1/questions and use an id it returns. |
| `questions.already_verified` | 409 | Another answer was verified first. Read the question with `GET /api/v1/questions/{id}`. |
| `questions.docs_state` | 409 | Ask for the answer in the docs before closing the gap, and read `GET /api/v1/questions/docs` before asking twice. |
| `questions.forbidden` | 403 | Ask the assignee named in `routed_to`, or an admin. |
| `questions.not_verified` | 409 | Verify one answer with `POST /api/v1/answers/{id}/verify` first. |
| `questions.person_required` | 403 | Sign in as a person or use a service account to read questions. |
| `questions.rate_limited` | 429 | Wait for `Retry-After`: the hourly limit for asking, answering or verifying is reached. |
| `questions.scope_required` | 403 | Reconnect the connector and allow `questions:write`, or ask in the browser. |
| `questions.self_verify` | 403 | Ask the assignee, the asker or an admin to verify your answer. |
| `rate_limited` | 429 | Wait for the retry interval in the refusal message. |
| `recents.rate_limited` | 429 | Wait for `Retry-After`; record a visit only when a resource page settles. |
| `record_type_not_found` | 404 | Read the page that shows the records, then ask for them. |
| `records.choice_count` | 400 | Send as many choices as the field takes; `rule` says how few and how many. |
| `records.choice_repeated` | 400 | Send each choice once. |
| `records.choice_unknown` | 400 | Send one of the field's options; the suggestion names the nearest. |
| `records.cursor_invalid` | 400 | Send `next_cursor` unchanged, with the same filters and `page_size`, as the same caller; or start again without a cursor. |
| `records.days_incomplete` | 409 | Set a target for every day of the month, from the first missing day it names. |
| `records.edit_none` | 403 | Records of this type never change after they are written. Write a new record. |
| `records.edit_own` | 403 | Only the record's author changes it. Ask the author. |
| `records.field_out_of_range` | 400 | Send a number within the declared range. Budget text has at most 38 digits across the integer and fraction. |
| `records.field_required` | 400 | Send a value for every required field. |
| `records.field_scale` | 400 | Send a number with no more decimals than the field declares. |
| `records.field_too_long` | 400 | Shorten the text to the field's `max` characters. |
| `records.field_type` | 400 | Send the value as the field's declared type. |
| `records.field_unknown` | 400 | Send only the fields the record type declares. |
| `records.filter_form` | 400 | An entity type is filtered by `key`, an attach type by `metric`, `from` and `to`. Drop the filter of the other kind. |
| `records.filter_not_choice` | 400 | Filter only by the type's `choice` fields, as `where.<field>=<option>`; the suggestion names them. |
| `records.filter_value` | 400 | Send one of the choice field's declared options; the suggestion lists them. |
| `records.find_needs_metric` | 400 | Send `metric`, the bare metric name: too many metrics hold this type to list across them. |
| `records.find_period_type` | 400 | A type whose records are targets is not listed. Read targets through the budget routes, or by metric and period with `GET /api/v1/records/{type}`. |
| `records.follow_up_action_required` | 403 | Open the follow-up in Inbox and submit an explanation. |
| `records.metric_qualified` | 400 | Records attach to a metric's bare name. Send the name in the suggestion, without its dataset. |
| `records.period_closed` | 409 | Fill a closed period that has no target with `backfill: true` (`mb budgets set --backfill`). A closed target that exists changes only in a pull request that names the metric in `expected_changes`. |
| `records.period_closed_has_target` | 409 | Leave that closed period out: a closed target does not change. Its record id is `value`. |
| `records.period_overlaps` | 409 | Use the grain of the record that holds the overlapping period (its id is `value`), or hide that record first. |
| `records.period_taken` | 409 | Edit the record that holds this period (its id is `value`) instead of adding one. |
| `records.person_unknown` | 400 | Send the id of a person who can sign in. |
| `records.record_unknown` | 404 | List the type's records and use a returned id of a shown record. |
| `records.replace_uncovered` | 409 | Send every part of the target you replace, or split it into shorter periods first. |
| `records.split_and_total` | 409 | Hide the existing total or split records before changing the budget level. |
| `records.split_binding_conflict` | 409 | The catalog binds the split key in `value` to more than one field across the metric's datasets, so a row-limited reader's split budgets cannot be mapped. Bind the breakdown to the same model field in every dataset that holds the metric, deploy, then read again. |
| `records.split_conflict` | 409 | Use the existing split dimension, or hide its records before changing dimension. |
| `records.split_value_case` | 409 | Use the spelling of the existing split value. |
| `records.target_invalid` | 400 | Attach the record as its type declares: an entity key, or a metric and a date. |
| `records.too_many_keys` | 400 | Ask for at most 200 keys, then ask again for the rest. |
| `records.type_retired` | 409 | The project no longer declares this type. Write to a type it declares. |
| `records.type_unknown` | 404 | Write to a record type the project declares. |
| `report_not_found` | 404 | List reports, then use a returned path including `.html`. |
| `request_not_found` | 404 | Use the id a tool or `mb actions run` gave. The person answers it in their own browser. |
| `reserved_source_check` | 400 | Rename the field, metric or alias in `field` so it does not contain `mb_source_` in any case, which the core keeps for its alert source check. |
| `result_pending` | 503 | The answer arrived and its stored result is still being published. Retry the CSV link or the next page after the `Retry-After` interval. |
| `result_publication_failed` | 409 | Storing the answer failed after its first page was sent. Run the query again for a new CSV link. |
| `rollback_pending` | 409 | Wait for the rollback to finish, then decide again whether to start a run. |
| `row_scoped_expression` | 403 | Row rules limit the rows you may read on this dataset: the AQL or query input holds something that can fail on a stored value (arithmetic, a cast, a comment, a number with more than six decimal places or 19 digits, or a function off the list), which the warehouse may run on rows outside your rules. `field` names where it sits and `value` the construct. Filter with plain comparisons on fields, or use a governed metric or dimension that computes the value. |
| `row_scoped_passthrough` | 403 | Row rules limit the rows you may read on this dataset: rewrite the AQL or query input without `sql_*`, `agg_*` or `ai_*` passthrough functions. `field` names where the call sits and `value` the function. Use AQL's typed functions instead. |
| `saved.cycle` | 409 | Pick a parent folder outside the folder being moved. |
| `saved.depth` | 409 | Folders nest three deep at most: pick a parent nearer the top. |
| `saved.folder_limit` | 409 | Delete a folder with `DELETE /api/v1/me/saved/folders/{id}`; you keep at most 100. |
| `saved.folder_unavailable` | 404 | Read your saved folders, then use an id they list. |
| `saved.item_limit` | 409 | Remove an item with `DELETE /api/v1/me/saved/items`; you keep at most 500. |
| `saved.name_taken` | 409 | Choose another folder name or put the folder somewhere else. |
| `saved.person_required` | 403 | Sign in with your own account in the browser or the CLI to pin or save. |
| `saved.restore_conflict` | 409 | Read your saved folders and file the items again by hand. |
| `saved.target_unavailable` | 404 | Read your pins or saved items, then use a kind and target they list. |
| `secrets.scope_required` | 403 | Sign in again with the `secrets:read` scope, as `suggestion` shows (`mb login --scopes secrets:read --url ...`). |
| `service_account_disabled` | 409 | Review the account declaration in git and deploy before adding keys. |
| `service_account_not_found` | 404 | Declare the account in `access/service_accounts.yml` and deploy. |
| `stored_result_masking_changed` | 403 | Run the query again, or export the page again when `field` is `id`. The stored answer or rendered file shows the policy tag `value` unmasked, which is masked for you now, and stored values are never masked again. |
| `sync.busy` | 503 | Inspect the sync with `mb sync status` before asking for an explicit resume or discard. |
| `sync.invalid` | 400 or 503 | Send only the documented sync request fields. A 503 comes from the sync grant database: inspect the sync with `mb sync status`. |
| `sync.preview_local_only` | 400 | Send `preview_rows` as 0: a remote preview carries no row values. |
| `sync.quota_exceeded` | 503 | Inspect the sync with `mb sync status` before asking again. |
| `sync.review_unverified` | 503 | Verify the deployment review, then restart the API. |
| `sync.snapshot_unavailable` | 409 | Choose one published generation, then inspect it with `mb sync status`. |
| `sync.unavailable` | 503 | Inspect the sync with `mb sync status` before asking for an explicit resume or discard. |
| `sync.uncertain` | 503 | The outcome is not known. Inspect the sync with `mb sync status` before asking again. |
| `term_not_found` | 404 | Search for terms, then use a returned name or id. |
| `too_many_live_keys` | 409 | Revoke one of the two live keys before adding another. |
| `unavailable` | 503 | Retry after authorization, database or audit service recovery. |
| `unknown_field` | 400 | Remove the unrecognized body field. |
| `unknown_filter` | 400 | Use only the documented audit filters. |
| `unrelated_dimensions` | 400 | Query the unrelated facts separately. |
| `unsupported_key` | 400 | Use a public EC P-256 or Ed25519 JWK. |
| `values_unavailable` | 409 | Choose a metric that has a calendar date; a metric without one cannot be monitored. |
| `views.limit_reached` | 409 | Delete a saved view with `DELETE /api/v1/me/views/{id}`; you keep at most 100. |
| `views.name_exists` | 409 | Choose another name, or delete the old view on that page first. |
| `views.person_required` | 403 | Sign in with your own account in the browser or the CLI to save views. |
| `warehouse_resources.admin_required` | 403 | Ask an administrator to sign in and manage warehouse resources. |
| `warehouse_resources.changed` | 409 | Reload Warehouse resources, review the changes and save again. |

REST and MCP validate arguments before calling services. These adapter
refusals use `invalid_input` (400 in REST), with an input echo capped at 120
characters. MCP unexpected failures use `internal` with a request id.
Authentication and HTTP guards have their own codes, such as `origin_refused`
and `body_too_large`; they are outside the service-code table.

To add, rename or remove a service code, update this page with `codes.ts`
in the same change: `openapi-contract.test.ts` fails when a code is in one and not the other. Announce a rename or removal as an interface change.

Rollback discovery uses `GET /api/v1/ops/rollback/current`, operation
`ops_rollback_current`, with API credentials, ops/read permission and audit.
It returns nullable `run_id`. `POST /api/v1/ops/jobs/rollback` requires a non-null,
non-nil UUID in `expected_run_id`; malformed or missing bodies get
`ops_invalid_input` (400). A queued job whose expectation differs from the
warehouse baseline fails with `rollback_run_changed` and switches nothing. A saved
intent only detects a landed switch between distinct runs: its original run
becomes the baseline for confirmation. Otherwise the baseline is the served run
and a fresh warehouse target and intent are chosen. A null baseline refuses with
value null and a suggestion to publish. The worker never reads the stamp; missing
recorded steps do not block physically published runs. Malformed intent refuses
with `rollback_intent` until a recorded live publish clears it.
The refusal's `value` is the run to pass with `--expect` after inspection.
A forged or stale stamp affects discovery only and cannot authorize a switch.
The CLI discovers without queuing when `--expect` is absent, returning
`ops.expected_run_required` and the exact command to name the observed run.

Accepted residual: a forged passed live rollback row closes a landed intent.
A request explicitly naming the served run can then undo that run.
