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
| `access.target_unavailable` | 404 | Uses `field: "person"` and a null value. Read the access assignments or people available to you. |
| `action_not_found` | 404 | List the actions with `mb actions list`, then run one of them. |
| `actions.connection_not_yet` | 501 | Run an action that writes records until connections are sent. |
| `actions.batch_duplicate` | 400 | Remove one of the two indexed items, or choose a different period or split value. |
| `actions.batch_size` | 400 | Send between 1 and 400 items; split larger inputs into separate batches. |
| `actions.field_required` | 400 | Send a value for every field the action requires. |
| `actions.field_unknown` | 400 | Send only the fields the action declares. When a nearest field exists: `Send "<field>", the nearest field.` |
| `ambiguous_name` | 409 | Retry with one of the visible ids in the suggestion. |
| `answer_budget_full` | 503 | Wait for `Retry-After`, or lower `limit`. |
| `answer_over_share` | 400 | Use the measured `limit` in the suggestion; MCP batches can also be split. |
| `answer_too_large` | 400 | Lower `limit`, select fewer columns or aggregate. |
| `api_key_not_allowed` | 400 | Declare `api_key` in the account's `credential_kinds` in git and deploy. |
| `api_key_not_found` | 404 | Use the API key id returned when it was created. |
| `busy` | 409 | Retry after the concurrent key operation finishes. |
| `compiled_plan_changed` | 503 | Retry after `Retry-After`: the definitions or published data changed while the query ran. |
| `page.too_many_queries` | 400 | Move the blocks the suggestion names to a sub page: a page read runs at most 40 queries. |
| `connection_not_found` | 404 | List admin connections and use a returned id. |
| `dataset_not_found` | 404 | Search for datasets you can use, then use a returned name. |
| `demo_auth_limited` | 429 | Wait for `Retry-After`; stop sending failed credentials from this address. |
| `demo_busy` | 429 or 503 | Wait for `Retry-After`, then retry when demo capacity recovers. |
| `demo_disk_low` | 503 | Ask the operator to expand the VM disk and filesystem above the free-space guard. |
| `demo_rate_limited` | 429 | Wait for `Retry-After` before more anonymous requests. |
| `demo_result_too_large` | 400 | Narrow the date range, select fewer columns or aggregate the query. |
| `engine_query_failed` | 400 | The AQL was accepted but the warehouse could not run it. Check the warehouse and the dataset's models with `mb ops doctor --json` and `mb ops run --json`, then retry. |
| `engine_unavailable` | 502 | Retry after the query engine recovers. |
| `expiry_too_long` | 400 | Shorten `expires_in_days` to the stated limit. |
| `forbidden` | 403 | Ask a person with the required permission to perform the action. |
| `invalid_body` | 400 | Send the documented JSON object. |
| `invalid_cursor` | 400 | Use the previous audit page's `next_cursor` unchanged, once. |
| `invalid_dataset` | 400 | Supply the audit `dataset` filter only once. |
| `invalid_decision` | 400 | Supply the audit `decision` filter once, as `allow` or `deny`. |
| `invalid_depth` | 400 | Use a lineage depth from 1 to 10. |
| `invalid_direction` | 400 | Use `up`, `down` or `both`. |
| `invalid_expiry` | 400 | Use a positive whole number of days within the stated limit. |
| `invalid_from` | 400 | Supply one valid audit start time with its time zone. |
| `invalid_key` | 400 | Send a valid public JWK of the accepted type. |
| `invalid_labels` | 400 | Send 1 to 20 label names as `labels.yml` declares them; list them with `GET /api/v1/labels`. |
| `invalid_level` | 400 | Use `table` or `column`. |
| `invalid_limit` | 400 | Use a whole number within this operation's documented limit. |
| `invalid_principal` | 400 | Supply the audit `principal` filter only once. |
| `invalid_query` | 400 | Correct the AQL or search text using the refusal's rule. |
| `invalid_status` | 400 | Supply the audit `status` filter only once. |
| `invalid_to` | 400 | Supply one valid audit end time with its time zone. |
| `label_not_found` | 404 | List the labels with `GET /api/v1/labels`, then use a returned name. |
| `key_exists` | 409 | Make a new key pair with a new `kid`; ids are never reused. |
| `key_not_found` | 404 | Use the uploaded key's `kid` or public-key thumbprint. |
| `key_pair_not_allowed` | 400 | Declare `key_pair` in the account's `credential_kinds` in git and deploy. |
| `key_set_refused` | 400 | Send one public JWK at the top level, not a key set. |
| `masked_field_denied` | 403 | Leave the field out: its policy tag (`value`) blocks it, and `rule` carries the tag's description. |
| `masked_field_filter` | 403 | Remove the filter on the masked field. Select it as a plain column, or use an aggregate its tag allows, as `suggestion` says; under `aggregates: deny` no aggregate passes. A record write narrowed by a masked key: leave `narrow.<key>` out, or ask for the tag. |
| `masked_field_passthrough` | 403 | Rewrite the AQL or query input without `sql_*`, `agg_*` or `ai_*` passthrough functions: `field` names where the call sits and `value` the function. Use AQL functions instead. |
| `row_scoped_passthrough` | 403 | Row rules limit the rows you may read on this dataset: rewrite the AQL or query input without `sql_*`, `agg_*` or `ai_*` passthrough functions. `field` names where the call sits and `value` the function. Use AQL's typed functions instead. |
| `row_scoped_expression` | 403 | Row rules limit the rows you may read on this dataset: the AQL or query input holds something that can fail on a stored value (arithmetic, a cast, a comment or a function off the list), which the warehouse may run on rows outside your rules. `field` names where it sits and `value` the construct. Filter with plain comparisons on fields, or use a governed metric or dimension that computes the value. |
| `passthrough_not_allowed` | 403 | A `sql_*` or `agg_*` passthrough names a native function that may read more than its arguments, such as `query_to_xml` or `read_csv`, or no plain quoted name; every `ai_*` call is refused. `field` names where the call sits and `value` the function. Use AQL's typed functions, or a passthrough to a function that reads only its arguments, such as `sql_text('lower', field)`. |
| `masked_field_use` | 403 | Select the masked field as a plain column, or use an aggregate its tag allows, as `suggestion` says. |
| `metric_not_found` | 404 | Search for metrics, then use a returned name or id. |
| `node_not_found` | 404 | Search, then trace a returned node id. |
| `not_ready` | 503 | Retry after the api finishes setting up the account. |
| `page_not_found` | 404 | Read the shell for the pages you may open, then use a returned path. |
| `policy_tags.lineage_untagged` | 403 | Run the `suggestion`, usually `mb tags apply <tag> <upstream column> --downstream`, in the project and deploy. The column in `field` derives from a column carrying the tag `value` and declares neither the tag nor a declassify, so the catalog sync flagged it and every caller, admins included, is refused it. A stored answer or page export file read after the flag is refused on `result_id` or `id`. A sync over it is refused with the same code. |
| `private_key_refused` | 400 | Keep private material local; send only a new pair's public JWK. |
| `rate_limited` | 429 | Wait for the retry interval in the refusal message. |
| `records.choice_unknown` | 400 | Send one of the field's options; the suggestion names the nearest. |
| `records.edit_none` | 403 | Records of this type never change after they are written. Write a new record. |
| `records.edit_own` | 403 | Only the record's author changes it. Ask the author. |
| `records.field_out_of_range` | 400 | Send a number within the declared range. Budget text has at most 38 digits across the integer and fraction. |
| `record_type_not_found` | 404 | Read the page that shows the records, then ask for them. |
| `records.too_many_keys` | 400 | Ask for at most 200 keys, then ask again for the rest. |
| `records.field_required` | 400 | Send a value for every required field. |
| `records.field_too_long` | 400 | Shorten the text to the field's `max` characters. |
| `records.field_type` | 400 | Send the value as the field's declared type. |
| `records.field_unknown` | 400 | Send only the fields the record type declares. |
| `records.metric_qualified` | 400 | Records attach to a metric's bare name. Send the name in the suggestion, without its dataset. |
| `records.person_unknown` | 400 | Send the id of a person who can sign in. |
| `records.record_unknown` | 404 | List the type's records and use a returned id of a shown record. |
| `records.split_binding_conflict` | 409 | The catalog binds the split key in `value` to more than one field across the metric's datasets, so a row-limited reader's split budgets cannot be mapped. Bind the breakdown to the same model field in every dataset that holds the metric, deploy, then read again. |
| `records.target_invalid` | 400 | Attach the record as its type declares: an entity key, or a metric and a date. |
| `records.too_many_keys` | 400 | Ask for at most 200 keys, then ask again for the rest. |
| `records.type_retired` | 409 | The project no longer declares this type. Write to a type it declares. |
| `records.type_unknown` | 404 | Write to a record type the project declares. |
| `record_type_not_found` | 404 | Read the page that shows the records, then ask for them. |
| `report_not_found` | 404 | List reports, then use a returned path including `.html`. |
| `reserved_source_check` | 400 | Rename the field, metric or alias in `field` so it does not contain `mb_source_` in any case, which the core keeps for its alert source check. |
| `service_account_disabled` | 409 | Review the account declaration in git and deploy before adding keys. |
| `service_account_not_found` | 404 | Declare the account in `access/service_accounts.yml` and deploy. |
| `stored_result_masking_changed` | 403 | Run the query again, or export the page again when `field` is `id`. The stored answer or rendered file shows the policy tag `value` unmasked, which is masked for you now, and stored values are never masked again. |
| `term_not_found` | 404 | Search for terms, then use a returned name or id. |
| `too_many_live_keys` | 409 | Revoke one of the two live keys before adding another. |
| `unavailable` | 503 | Retry after authorization, database or audit service recovery. |
| `unknown_field` | 400 | Remove the unrecognized body field. |
| `unknown_filter` | 400 | Use only the documented audit filters. |
| `unsupported_key` | 400 | Use a public EC P-256 or Ed25519 JWK. |

REST and MCP validate arguments before calling services. These adapter
refusals use `invalid_input` (400 in REST), with an input echo capped at 120
characters. MCP unexpected failures use `internal` with a request id.
Authentication and HTTP guards have their own codes, such as `origin_refused`
and `body_too_large`; they are outside the service-code table.

To add, rename or remove a service code, update this page with `codes.ts`
in the same change. Announce a rename or removal as an interface change.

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
