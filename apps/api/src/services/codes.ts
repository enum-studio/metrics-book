/**
 * Refusals whose code says an item is missing. A hidden item answers with the
 * same bytes as a missing one, so none of these carries a value or names the
 * item: the caller may not know it exists. `notFound()` in query.ts is the
 * only way to make one: it takes a code and nothing else, and the strings
 * below are all it says. ServiceError refuses to build one any other way.
 */
export const NOT_FOUND_CODES = [
  "access.target_unavailable",
  "curation.target_unavailable",
  "saved.target_unavailable",
  "saved.folder_unavailable",
  "not_found",
  "dataset_not_found",
  "metric_not_found",
  "term_not_found",
  "node_not_found",
  "report_not_found",
  "label_not_found",
  "policy_tag_not_found",
  "page_not_found",
  "action_not_found",
  "record_type_not_found",
  "preview_not_found",
  "model_preview_not_found",
  "model_profile_not_found",
  "ops_not_found",
  "question_not_found",
  "map_tile_not_found",
] as const;

export type NotFoundCode = (typeof NOT_FOUND_CODES)[number];

/** What a not-found refusal says: fixed text that names no item. */
export const NOT_FOUND_REFUSALS: Record<
  NotFoundCode,
  { message: string; field: string; suggestion: string }
> = {
  "access.target_unavailable": {
    message: "No access assignment or person is available to you.",
    field: "person",
    suggestion: "Read the access assignments or people available to you.",
  },
  "curation.target_unavailable": {
    message:
      "No team, metric, area or report by that name is available to you.",
    field: "target",
    suggestion:
      "Use a team role, dataset.metric, an area name or a report path available to you.",
  },
  question_not_found: {
    message: "No question or answer with that id is available to you.",
    field: "id",
    suggestion:
      "List the questions you can see with GET /api/v1/questions and use an id it returns.",
  },
  "saved.target_unavailable": {
    message: "No pin or saved item by that name is available to you.",
    field: "saved_target",
    suggestion:
      "Read your pins or saved items, then use a kind and target they list.",
  },
  "saved.folder_unavailable": {
    message: "No saved folder with that id is available to you.",
    field: "folder_id",
    suggestion: "Read your saved folders, then use an id they list.",
  },
  not_found: {
    message: "No stored result with that id is available to you.",
    field: "result_id",
    suggestion: "Run a query and use the result_id it returns.",
  },
  dataset_not_found: {
    message:
      "No dataset by that name is available to you. Ask for the list of datasets you can use.",
    field: "dataset",
    suggestion:
      "List the datasets you can use, then ask for one of them by name.",
  },
  metric_not_found: {
    message:
      "No metric by that name is available to you. Ask for the list of metrics you can use.",
    field: "metric",
    suggestion:
      "List the metrics you can use, then ask for one of them by its name.",
  },
  term_not_found: {
    message:
      "No term by that name is available to you. Ask for the list of terms you can use.",
    field: "term",
    suggestion:
      "List the terms you can use, then ask for one of them by its name.",
  },
  node_not_found: {
    message:
      "No catalog node with that id is available to you. Search the catalog for the node you want.",
    field: "node",
    suggestion: "Search the catalog, then use an id the search returned.",
  },
  report_not_found: {
    message:
      "No report at that path is available to you. Ask for the list of reports you can use.",
    field: "report",
    suggestion:
      "List the reports you can use, then ask for one of them by its path.",
  },
  label_not_found: {
    message: "No label with that name is declared. Ask for the list of labels.",
    field: "label",
    suggestion: "List the labels, then ask for one of them by its name.",
  },
  policy_tag_not_found: {
    message:
      "No policy tag with that name is declared. Ask for the list of policy tags.",
    field: "policy_tag",
    suggestion: "List the policy tags, then ask for one of them by its name.",
  },
  page_not_found: {
    message:
      "No page at that path is available to you. Ask for the shell, then use a page it lists.",
    field: "page",
    suggestion: "Read the shell for the pages you can use, then ask for one.",
  },
  record_type_not_found: {
    message:
      "No record type or record is available to you. Use a record type the project declares and a key or id it lists.",
    field: "type",
    suggestion: "Read the page that shows the records, then ask for them.",
  },
  action_not_found: {
    message:
      "No action by that name is available to you. Ask for the list of actions in the project.",
    field: "action",
    suggestion: "List the actions with mb actions list, then run one of them.",
  },
  preview_not_found: {
    message: "No report preview is available to you.",
    field: "preview",
    suggestion:
      "Use a report and audience role available to you, with a rendered preview.",
  },
  model_profile_not_found: {
    message: "No profile of that model is available to you.",
    field: "model_profile",
    suggestion: "Use a model with approved preview fields and dataset access.",
  },
  model_preview_not_found: {
    message: "No preview of that model is available to you.",
    field: "name",
    suggestion: "Use the model documentation and lineage available to you.",
  },
  map_tile_not_found: {
    message: "The stored street map has no such tile.",
    field: "version",
    suggestion:
      "Read GET /api/v1/map-tiles again, then ask for a tile of that version inside its areas.",
  },
  ops_not_found: {
    message:
      "No operational resource is available to you. Use an authorized request id.",
    field: "request",
    suggestion: "Use the request id returned by an authorized mb ops command.",
  },
};

/** The refusals of the record store, which Postgres raises as SQLSTATE MBR01. */
export const RECORD_CODES = [
  "records.field_unknown",
  "records.field_required",
  "records.field_type",
  "records.field_too_long",
  "records.field_out_of_range",
  "records.field_scale",
  "records.choice_unknown",
  "records.person_unknown",
  "records.type_retired",
  "records.type_unknown",
  "records.target_invalid",
  "records.record_unknown",
  "records.edit_own",
  "records.edit_none",
  "records.follow_up_action_required",
  "records.period_taken",
  "records.split_and_total",
  "records.split_conflict",
  "records.split_value_case",
  "records.period_overlaps",
  "records.period_closed",
  "records.period_closed_has_target",
  "records.days_incomplete",
  "records.replace_uncovered",
] as const;

/**
 * Every code a ServiceError carries, for the REST routes, the MCP tools and the
 * OpenAPI file to share. A refusal with a new code adds it here first; a test
 * reads the sources and fails on a code missing from this list.
 */
export const SERVICE_CODES = [
  "alerts.not_team_editor",
  "alerts.stale_revision",
  "alerts.team_limit",
  "alert_editors.not_member",
  "alert_editors.unknown_team",
  "alerts.no_change",
  "alerts.project_alert",
  "alerts.paused",
  "alerts.being_checked",
  "alerts.being_sent",
  "alerts.reset_recently",
  "goals.direction_without_sort",
  "goals.invalid_period",
  "alerts.invalid_period",
  "goals.plan_unavailable",
  "goals.split_not_offered",
  "goals.too_many_queries",
  "page.too_many_queries",
  ...RECORD_CODES,
  "records.too_many_keys",
  "records.metric_qualified",
  "records.filter_form",
  "records.filter_not_choice",
  "records.filter_value",
  "records.find_period_type",
  "records.find_needs_metric",
  "records.cursor_invalid",
  "records.split_binding_conflict",
  "actions.batch_size",
  "actions.batch_duplicate",
  "actions.field_unknown",
  "actions.field_required",
  "actions.connection_not_yet",
  "sync.unavailable",
  "sync.review_unverified",
  "sync.invalid",
  "sync.preview_local_only",
  "sync.snapshot_unavailable",
  "sync.uncertain",
  "sync.busy",
  "sync.quota_exceeded",
  "curation.invalid_home",
  "curation.item_replaced",
  "curation.unknown_team",
  "views.person_required",
  "views.name_exists",
  "views.limit_reached",
  "questions.person_required",
  "questions.forbidden",
  "questions.rate_limited",
  "recents.rate_limited",
  "questions.not_verified",
  "questions.already_verified",
  "questions.docs_state",
  "questions.scope_required",
  "questions.self_verify",
  "saved.person_required",
  "saved.folder_limit",
  "saved.item_limit",
  "saved.depth",
  "saved.cycle",
  "saved.name_taken",
  "saved.restore_conflict",
  "pins.limit",
  "pins.revision_conflict",
  "pins.order_invalid",
  "access.impersonation_read_only",
  "access.person_required",
  "access.admin_required",
  "access.owner_cannot_query",
  "access.scope_required",
  "secrets.scope_required",
  "access.assignment_exists",
  "access.stale_revision",
  "access.last_admin",
  "access.self_suspend",
  "access.password_sign_in_off",
  "access.password_no_assignment",
  "access.password_other_provider",
  "demo_result_too_large",
  "demo_busy",
  "demo_rate_limited",
  "demo_auth_limited",
  "demo_disk_low",
  ...NOT_FOUND_CODES,
  "ambiguous_name",
  "answer_too_large",
  "answer_budget_full",
  "answer_over_share",
  "api_key_not_allowed",
  "api_key_not_found",
  "busy",
  "compiled_plan_changed",
  "connection_not_found",
  "engine_query_failed",
  "engine_unavailable",
  "result_pending",
  "result_publication_failed",
  "expiry_too_long",
  "forbidden",
  "invalid_body",
  "warehouse_resources.admin_required",
  "warehouse_resources.changed",
  "warehouse_resources.unsupported",
  "warehouse_resources.unbounded",
  "invalid_cursor",
  "invalid_dataset",
  "invalid_decision",
  "invalid_depth",
  "invalid_direction",
  "invalid_expiry",
  "invalid_from",
  "invalid_key",
  "invalid_labels",
  "invalid_level",
  "invalid_limit",
  "invalid_principal",
  "invalid_query",
  "unrelated_dimensions",
  "invalid_sort",
  "invalid_status",
  "invalid_to",
  "invalid_via",
  "key_exists",
  "key_not_found",
  "key_pair_not_allowed",
  "key_set_refused",
  "masked_field_denied",
  "masked_field_filter",
  "masked_field_passthrough",
  "row_scoped_passthrough",
  "row_scoped_expression",
  "passthrough_not_allowed",
  "masked_field_use",
  "stored_result_masking_changed",
  "reserved_source_check",
  "metric_values.not_offered",
  "metric_rows.invalid",
  "metric_tree.no_sum_edge",
  "metric_tree.no_positive_term",
  "metric_tree.no_product_edge",
  "not_ready",
  "ops_invalid_input",
  "ops_scope_required",
  "ops_pending",
  "ops_no_evidence",
  "ops_budget_exceeded",
  "ops_stale_plan",
  "ops_unsupported",
  "ops_request_failed",
  "ops_busy",
  "ops.monitoring_not_configured",
  "model_profile_busy",
  "model_material_busy",
  "ops_write_uncertain",
  "pages.export_off",
  "pages.export_not_yet",
  "pages.filter_needed",
  "pages.filters_too_long",
  "pages.grain_not_offered",
  "pages.open_not_offered",
  "pages.split_not_offered",
  "policy_tags.lineage_untagged",
  "private_key_refused",
  "query_sql_too_large",
  "rate_limited",
  "service_account_disabled",
  "service_account_not_found",
  "too_many_live_keys",
  "unavailable",
  "unknown_field",
  "unknown_filter",
  "unsupported_key",
  "values_unavailable",
] as const;

export type ServiceCode = (typeof SERVICE_CODES)[number];

export const isNotFoundCode = (code: string): code is NotFoundCode =>
  (NOT_FOUND_CODES as readonly string[]).includes(code);
