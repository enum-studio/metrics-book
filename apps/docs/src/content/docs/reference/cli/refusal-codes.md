---
title: Refusal codes
description: Every code a refusal can carry, and how a change to one is announced.
---

A command that refuses prints a refusal with a `code`, the `field`, the measured
`value`, the `rule` and a `suggestion` that would pass. Agents and scripts match
on the code, so a code never changes silently. `mb --help --json` lists the codes
each command can return; the codes themselves are constants in
`metrics_book.output.codes`.

Exit codes: 0 done, 1 refused or a check failed, 2 used wrongly (flags that
conflict, or no project or repository to run in).

`mb python-packages-lock --json` compiles the project's reviewed Python package
pins. Its refusals use the `python_packages.*` codes below.

Conventions refusals escape non-printing characters and limit displayed fields and
values to 200 characters. A truncated field or value ends with its full character
count before escaping, such as `...[2097152 characters]`. Lists and mappings are
reported by type.

`mbr worker --with-scheduler` refuses `sync.credentials_too_large` before starting
children when the complete sync worker credential payload exceeds 16384 encoded
bytes. The field is `sync.credentials.bytes`, and the value is the encoded size.
Reduce the combined sync credentials to fit that limit. The suggestion names the
three largest credentials by encoded size and never includes their values.

`mbr` refuses `sync.credentials_invalid` when its bootstrap pipe or credential
object is invalid. Restart through the protected supervisor. The refusal never
includes pipe contents or parser diagnostics.

`mbr` refuses `lane.arguments_invalid` for an invalid arguments pipe or more than
65536 encoded argument bytes. A size refusal reports the measured byte count.
Pass job arguments of at most 65536 encoded bytes. Pipe refusals never include
argument bytes or parser diagnostics.

## Codes

A test fails when this table and `metrics_book.output.codes` differ. To remove a
code, or rename it, change its status here to `removed` or `renamed to <code>`
and add a line under Changes. Do not delete the row.

| Code | Status |
|---|---|
| `action_not_found` | current |
| `actions.app_unlisted` | current |
| `actions.batch_duplicate` | current |
| `actions.batch_size` | current |
| `actions.choice_not_fetched` | current |
| `actions.confirm_required` | current |
| `actions.field_required` | current |
| `actions.field_reserved` | current |
| `actions.connection_not_yet` | current |
| `actions.list_invalid` | current |
| `actions.not_approved` | current |
| `actions.not_continued` | current |
| `actions.options_from_invalid` | current |
| `actions.options_from_tagged` | current |
| `actions.outcome_unknown` | current |
| `actions.key_held` | current |
| `actions.outside_within` | current |
| `actions.paused` | current |
| `actions.refused` | current |
| `actions.press_id_required` | current |
| `actions.press_reused` | current |
| `actions.from_row_filled` | current |
| `actions.from_row_tagged` | current |
| `actions.row_changed` | current |
| `actions.row_held` | current |
| `actions.row_of_invalid` | current |
| `actions.row_of_tagged` | current |
| `actions.row_too_large` | current |
| `actions.row_unconfirmed` | current |
| `actions.row_unknown` | current |
| `actions.row_unsendable` | current |
| `actions.unmask_in_app` | current |
| `actions.unconfirmed` | current |
| `apps.contract_newer` | current |
| `apps.exists` | current |
| `apps.feed_type_changed` | current |
| `apps.feed_untagged_personal` | current |
| `apps.frame_ancestors` | current |
| `apps.guests_closed` | current |
| `apps.invalid` | current |
| `apps.manifest_differs` | current |
| `apps.manifest_invalid` | current |
| `apps.masked_filter` | current |
| `apps.name_repeated` | current |
| `apps.name_taken` | current |
| `apps.not_answering` | current |
| `apps.not_found` | current |
| `apps.open_conflict` | current |
| `apps.open_entity` | current |
| `apps.open_key` | current |
| `apps.not_https` | current |
| `apps.open_not_entity_key` | current |
| `apps.origin_invalid` | current |
| `apps.origin_not_bare` | current |
| `apps.origin_not_https` | current |
| `apps.origin_shared` | current |
| `apps.owner_missing` | current |
| `apps.owner_unreviewed` | current |
| `apps.permission_unheld` | current |
| `apps.policies_outdated` | current |
| `apps.policy_invalid` | current |
| `apps.policy_untested` | current |
| `apps.preview_font_missing` | current |
| `apps.preview_no_address` | current |
| `apps.preview_no_frame` | current |
| `apps.preview_no_holder` | current |
| `apps.preview_not_installed` | current |
| `apps.preview_not_local` | current |
| `apps.redirect_invalid` | current |
| `apps.scope_not_allowed` | current |
| `apps.screen_unreachable` | current |
| `apps.secret_missing` | current |
| `apps.sensitive_for_everyone` | current |
| `apps.service_account_shared` | current |
| `apps.starter_folder` | current |
| `apps.token_accepted` | current |
| `apps.unknown_action` | current |
| `apps.unknown_app` | current |
| `apps.unknown_column` | current |
| `apps.unknown_dimension` | current |
| `apps.unknown_metric` | current |
| `apps.unknown_open` | current |
| `apps.unknown_page` | current |
| `apps.unknown_permission` | current |
| `apps.unknown_policy` | current |
| `apps.unknown_policy_tag` | current |
| `apps.unknown_record_type` | current |
| `apps.unknown_role` | current |
| `apps.unknown_screen` | current |
| `apps.unknown_service_account` | current |
| `apps.wildcard` | current |
| `apps.write_without_mark` | current |
| `apps.unknown_part` | current |
| `apps.provides_key` | current |
| `apps.live_not_served` | current |
| `apps.live_order` | current |
| `apps.live_repeated` | current |
| `apps.live_sort` | current |
| `apps.live_no_metric` | current |
| `apps.try_no_key` | current |
| `apps.try_not_local` | current |
| `apps.try_unexpected` | current |
| `apps.unknown_view` | current |
| `apps.view_entity` | current |
| `apps.view_key` | current |
| `apps.view_limit` | current |
| `apps.view_takes` | current |
| `assistants.allow_without_effect` | current |
| `assistants.client_unproven` | current |
| `assistants.deny_by_role` | current |
| `assistants.hard_to_choose` | current |
| `assistants.level_not_fitting` | current |
| `assistants.metric_by_name` | current |
| `assistants.name_taken` | current |
| `assistants.never_asked` | current |
| `assistants.policies_outdated` | current |
| `assistants.run_not_allowed` | current |
| `assistants.sends_out` | current |
| `assistants.tool_unknown` | current |
| `assistants.try_failed` | current |
| `benchmark_warehouse_bills` | current |
| `brand.font_block_faces` | current |
| `brand.font_report_fallback` | removed |
| `chain_argument_unknown` | current |
| `chain_load_incomplete` | current |
| `chain_skip_load_invalid` | current |
| `conventions.required_section_off` | current |
| `copy.type_refused` | current |
| `kit.block.duplicate` | current |
| `kit.block.foreign` | current |
| `kit.block.missing` | current |
| `kit.block.stale` | current |
| `kit.chart.stretched` | current |
| `kit.compose.glow` | current |
| `kit.compose.kpi_row` | current |
| `kit.compose.primary` | current |
| `kit.file.encoding` | current |
| `kit.literal.focus` | current |
| `kit.literal.font` | current |
| `kit.literal.motion` | current |
| `kit.literal.radius` | current |
| `kit.literal.shadow` | current |
| `kit.literal.size` | current |
| `kit.literal.space` | current |
| `kit.literal.weight` | current |
| `kit.look.duplicate` | current |
| `kit.look.foreign` | current |
| `kit.look.missing` | current |
| `kit.look.stale` | current |
| `kit.preview.failed` | current |
| `kit.preview.no_stack` | current |
| `kit.preview.pending` | current |
| `kit.preview.symlink` | current |
| `kit.preview.target` | current |
| `nav.current_marked` | current |
| `nav.every_entry_reachable` | current |
| `nav.everything_fits` | current |
| `nav.falls_back` | current |
| `nav.readable` | current |
| `kit.render.chart_label` | current |
| `kit.render.clipped` | current |
| `kit.render.contrast` | current |
| `kit.render.error` | current |
| `kit.render.min_size` | current |
| `kit.render.overflow` | current |
| `kit.render.series` | current |
| `kit.render.tap` | current |
| `kit.render.zoom` | current |
| `kit.role.property` | current |
| `kit.variant.stale` | current |
| `pages.column_label_empty` | current |
| `pages.column_label_long` | current |
| `pages.column_role_needs_draw` | current |
| `pages.column_role_pair` | current |
| `pages.column_role_repeated` | current |
| `pages.record_key` | current |
| `pages.statement_fact` | current |
| `pages.about_missing` | current |
| `pages.about_opens_not_offered` | current |
| `pages.block_part_dropped` | current |
| `pages.about_unknown_section` | current |
| `pages.about_repeated` | current |
| `pages.about_too_many` | current |
| `pages.action_needs_row` | current |
| `pages.app_action` | current |
| `pages.app_open` | current |
| `pages.block_about_missing` | current |
| `pages.block_question_repeated` | current |
| `pages.block_question_stale` | current |
| `pages.block_questions_not_compared` | current |
| `pages.block_title_missing` | current |
| `pages.block_title_repeated` | current |
| `partial_build_mart_unserved` | current |
| `partial_build_synced_mart_skipped` | current |
| `partial_build_unsupported` | current |
| `partial_build_view_skipped` | current |
| `quality.documentation_missing` | current |
| `quality.freshness_missing` | current |
| `quality.manifest_unavailable` | current |
| `quality.ownership_missing` | current |
| `quality.questions_not_all_served` | current |
| `quality.questions_not_local` | current |
| `quality.response_invalid` | current |
| `quality.tests_missing` | current |
| `records.choice_count` | current |
| `records.choice_repeated` | current |
| `records.field_unknown` | current |
| `pipelines.reserved_name` | current |
| `pipelines.settings_invalid` | current |
| `pipelines.catalog_invalid` | current |
| `pipelines.resource_unknown` | current |
| `pipelines.column_conflict` | current |
| `pipelines.pseudonymize_key` | current |
| `pipelines.pseudonymize_value` | current |
| `pipelines.source_database` | current |
| `pipelines.store_moved` | current |
| `load.scratch_ceiling` | current |
| `load_sources_invalid` | current |
| `build.disk_floor` | current |
| `build.duckdb_headroom` | current |
| `step.out_of_memory` | current |
| `styles.class_unknown` | current |
| `styles.class_unused` | current |
| `styles.contrast` | current |
| `styles.file` | current |
| `styles.hides` | current |
| `styles.import` | current |
| `styles.important` | current |
| `styles.math` | current |
| `styles.media` | current |
| `styles.overrides_kit` | current |
| `styles.property` | current |
| `styles.selector` | current |
| `styles.syntax` | current |
| `styles.too_large` | current |
| `styles.value` | current |
| `step.host_out_of_memory` | current |
| `publish.lake_refused` | current |
| `publish.served_tables` | current |
| `lake.setting_out_of_range` | current |
| `layouts.column_unknown` | current |
| `layouts.exists` | current |
| `layouts.extends` | current |
| `layouts.group_conflict` | current |
| `layouts.limit` | current |
| `layouts.name` | current |
| `layouts.option` | current |
| `layouts.part_missing` | current |
| `layouts.part_twice` | current |
| `layouts.part_unknown` | current |
| `layouts.span` | current |
| `layouts.sticky_twice` | current |
| `layouts.top_bar` | current |
| `layouts.unknown` | current |
| `lake.location_refused` | current |
| `lake.option_refused` | current |
| `lake.catalog_missing` | current |
| `rollback_before_upgrade` | current |
| `records.field_required` | current |
| `records.field_type` | current |
| `records.field_too_long` | current |
| `records.field_out_of_range` | current |
| `records.field_scale` | current |
| `records.number_scale` | removed |
| `records.declaration_narrowed` | current |
| `records.publish_invariant` | current |
| `records.choice_unknown` | current |
| `records.person_unknown` | current |
| `records.type_retired` | current |
| `records.type_unknown` | current |
| `records.target_invalid` | current |
| `records.record_unknown` | current |
| `records.edit_own` | current |
| `records.edit_none` | current |
| `records.follow_up_action_required` | current |
| `records.split_and_total` | current |
| `records.split_conflict` | current |
| `records.split_value_case` | current |
| `records.period_taken` | current |
| `records.metric_qualified` | current |
| `records.filter_form` | current |
| `records.filter_not_choice` | current |
| `records.filter_value` | current |
| `records.find_period_type` | current |
| `records.find_needs_metric` | current |
| `records.cursor_invalid` | current |
| `records.period_overlaps` | current |
| `records.days_incomplete` | current |
| `records.replace_uncovered` | current |
| `records.period_closed` | current |
| `records.period_closed_has_target` | current |
| `areas.metric_domain` | current |
| `areas.unknown_domain` | current |
| `areas.unknown_metric` | current |
| `run.failed` | current |
| `schedule_source_unknown` | current |
| `schedule_sources_job` | current |
| `semantic.ai_context_unread` | current |
| `semantic.average_of_averages` | current |
| `semantic.bracket_open` | current |
| `semantic.breakdown_metric` | current |
| `semantic.file_linked` | current |
| `semantic.format_invalid` | current |
| `semantic.formula_other_dataset` | current |
| `semantic.importance_required` | current |
| `semantic.left_out_form` | current |
| `semantic.metric_link_spelling` | current |
| `semantic.moves_with_form` | current |
| `semantic.moves_with_repeated` | current |
| `semantic.moves_with_twice` | current |
| `semantic.name_shared` | current |
| `semantic.raw_sql_reads_beyond_arguments` | current |
| `semantic.read_it_by_unknown` | current |
| `semantic.section_aliases` | current |
| `semantic.section_short_name` | current |
| `semantic.section_comparison` | current |
| `semantic.section_form` | current |
| `semantic.section_generated` | current |
| `semantic.section_link_unknown` | current |
| `semantic.section_missing` | current |
| `semantic.section_wording` | current |
| `semantic.sql_not_kept` | current |
| `semantic.tag_count` | current |
| `semantic.tag_value` | current |
| `semantic.unique_source_other_fact` | current |
| `actions.assigned_minimum` | current |
| `actions.assistant_door` | current |
| `actions.batch_unlimited` | current |
| `actions.cerbos_unavailable` | current |
| `actions.label_long` | current |
| `actions.no_button` | current |
| `actions.row_names_differ` | current |
| `actions.row_unnamed` | current |
| `actions.decide_on_missing` | current |
| `actions.decide_on_unused` | current |
| `actions.delete_unconfirmed` | current |
| `actions.entity_mismatch` | current |
| `actions.everyone_closed` | current |
| `actions.everyone_invalid` | current |
| `actions.everyone_total` | current |
| `actions.field_duplicate` | current |
| `actions.field_bound` | current |
| `actions.field_limits` | current |
| `actions.field_unknown` | current |
| `actions.field_wider` | current |
| `actions.handler_call_undeclared` | current |
| `actions.handler_import` | current |
| `actions.handler_invalid` | current |
| `actions.handler_missing` | current |
| `actions.handler_resume_invalid` | current |
| `actions.handler_step_undeclared` | current |
| `actions.handler_untested` | current |
| `actions.handler_wait_undeclared` | current |
| `actions.invalid` | current |
| `actions.owners_not_owned` | current |
| `actions.policy_invalid` | current |
| `actions.policy_missing` | current |
| `actions.policy_placeholder` | current |
| `actions.read_writes` | current |
| `actions.secret_undeclared` | current |
| `actions.test_failed` | current |
| `actions.test_invalid` | current |
| `actions.test_missing` | current |
| `actions.test_not_run` | current |
| `actions.total_invalid` | current |
| `actions.total_restarts` | current |
| `actions.unit_editable` | current |
| `actions.unit_missing` | current |
| `actions.unit_unknown` | current |
| `actions.unknown` | current |
| `actions.unknown_app` | current |
| `actions.unknown_connection` | current |
| `actions.unknown_dimension` | current |
| `actions.unknown_operation` | current |
| `actions.unknown_policy_tag` | current |
| `actions.unknown_record_type` | current |
| `actions.unscoped` | current |
| `actions.value_missing` | current |
| `actions.within_unknown` | current |
| `actions.write_reads` | current |
| `scenarios.failed` | current |
| `scenarios.missing` | current |
| `scenarios.unknown_name` | current |
| `scenarios.value_missing` | current |
| `scenarios.wrong_reason` | current |
| `alerts.channel_closed` | current |
| `alerts.channel_policy_tag` | current |
| `alerts.channel_row_rule` | current |
| `alerts.channel_twice` | current |
| `alerts.channel_unlisted` | current |
| `alerts.dimension_other_dataset` | current |
| `alerts.expected_range_undeclared` | current |
| `load.disk_floor` | renamed to `build.disk_floor` |
| `alerts.follow_up_attach` | renamed to `alerts.follow_up_type` |
| `alerts.follow_up_status` | renamed to `alerts.follow_up_type` |
| `alerts.follow_up_policy` | current |
| `alerts.follow_up_type` | current |
| `alerts.hidden_metric` | current |
| `alerts.invalid` | current |
| `alerts.no_expected_range` | renamed to alerts.expected_range_undeclared |
| `alerts.unknown_dimension` | current |
| `alerts.unknown_metric` | current |
| `alerts.unknown_record_type` | current |
| `alerts.not_team_editor` | current |
| `alerts.stale_revision` | current |
| `alerts.team_limit` | current |
| `alerts.no_change` | current |
| `alerts.project_alert` | current |
| `alerts.paused` | current |
| `alerts.being_checked` | current |
| `alerts.being_sent` | current |
| `alerts.reset_recently` | current |
| `alerts.invalid_period` | current |
| `alert_editors.not_member` | current |
| `alert_editors.unknown_team` | current |
| `connections.auth_incomplete` | current |
| `connections.auth_invalid` | current |
| `connections.auth_unknown` | current |
| `connections.header_invalid` | current |
| `connections.invalid` | current |
| `connections.key_in_address` | current |
| `connections.kind_unsupported` | current |
| `connections.operation_duplicate` | current |
| `connections.origin_invalid` | current |
| `connections.path_field_unknown` | current |
| `connections.path_invalid` | current |
| `connections.secret_name_invalid` | current |
| `connections.secret_undeclared` | current |
| `connections.secrets_invalid` | current |
| `connections.test_failed` | current |
| `connections.test_invalid` | current |
| `connections.test_missing` | current |
| `connections.token_url_unsafe` | current |
| `connections.unknown` | current |
| `records.field_duplicate` | current |
| `records.field_bound` | current |
| `records.field_limits` | current |
| `records.invalid` | current |
| `pages.block_export_off` | current |
| `notifications.secret_missing` | current |
| `pages.export_off` | current |
| `pages.export_not_yet` | current |
| `pages.export_too_many` | current |
| `page.too_many_queries` | current |
| `page.many_queries` | current |
| `policy_tags.column_unknown` | current |
| `policy_tags.declassified` | current |
| `policy_tags.declassify_not_inherited` | current |
| `policy_tags.declassify_reason` | current |
| `policy_tags.declassify_unchanged` | current |
| `policy_tags.edit_refused` | current |
| `policy_tags.field_invalid` | current |
| `policy_tags.field_missing` | current |
| `policy_tags.invalid` | current |
| `policy_tags.later_run_unread` | current |
| `policy_tags.lineage_untagged` | current |
| `policy_tags.mask_type` | current |
| `policy_tags.narrow_by_tagged` | current |
| `policy_tags.new_locks_held` | current |
| `policy_tags.package_hook` | current |
| `policy_tags.query_name_capital` | current |
| `policy_tags.rollback_unrecorded` | current |
| `policy_tags.source_column_undeclared` | current |
| `policy_tags.split_by_tagged` | current |
| `policy_tags.target_untagged` | current |
| `policy_tags.undeclared` | current |
| `policy_tags.unplaced_dimension` | current |
| `policy_tags.upstream_untagged` | current |
| `policy_tags.value_descriptions_tagged` | current |
| `policy_tags.value_names_tagged` | current |
| `policy_tags.entity_key_tagged` | current |
| `policy_tags.value_order_tagged` | current |
| `policy_tags.value_tones_tagged` | current |
| `metric_values.rows_unknown_model` | current |
| `metric_values.rows_no_key` | current |
| `metric_values.rows_repeat` | current |
| `metric_values.rows_unreachable` | current |
| `metric_values.rows_two_way` | current |
| `metric_values.rows_unused` | current |
| `records.drop_required` | current |
| `records.key_not_unique` | current |
| `records.key_other_model` | current |
| `records.unknown_dimension` | current |
| `records.unknown_metric` | current |
| `records.metrics_any` | current |
| `budgets.split_not_a_dimension` | current |
| `budgets.split_unlisted` | current |
| `budgets.split_not_in_plan` | current |
| `budgets.split_binding_conflict` | current |
| `budgets.no_owner_tag` | current |
| `budgets.owner_tag_unlisted` | current |
| `budgets.no_plan_metric` | current |
| `budgets.not_additive` | current |
| `budgets.metric_unlisted` | current |
| `budgets.owner_cannot_run` | current |
| `budgets.owner_tag_invalid` | current |
| `budgets.several_owner_tags` | current |
| `alerts.policies_outdated` | current |
| `budgets.policies_outdated` | current |
| `accent_format` | current |
| `access.admin_required` | current |
| `access.assignment_exists` | current |
| `access.impersonation_read_only` | current |
| `access.invitation_expired` | current |
| `access.last_admin` | current |
| `access.owner_cannot_query` | current |
| `access.person_required` | current |
| `access.password_no_assignment` | current |
| `access.password_other_provider` | current |
| `access.password_sign_in_off` | current |
| `access.pause_not_found` | current |
| `access.policies_overwrite` | current |
| `access.policy_exists` | current |
| `access.policy_name` | current |
| `access.recovery_local_only` | current |
| `access.scope_required` | current |
| `access.self_suspend` | current |
| `access.sensitive_self` | current |
| `access.sensitivity_tag_retired` | current |
| `access.stale_revision` | current |
| `access.target_unavailable` | current |
| `anonymous_needs_sample_data` | current |
| `anonymous_not_sample_project` | current |
| `anonymous_paid_key` | current |
| `anonymous_role_not_viewer` | current |
| `anonymous_schema` | current |
| `asset_conflict` | current |
| `auth.config` | current |
| `auth.denied` | current |
| `auth.expired` | current |
| `auth.interrupted` | current |
| `auth.key` | current |
| `auth.missing` | current |
| `auth.storage` | current |
| `auth.timeout` | current |
| `auth.write_uncertain` | current |
| `bad_document` | current |
| `brand.contrast` | current |
| `brand.logo.text` | current |
| `brand.outside_project` | current |
| `brand.reset_part` | current |
| `brand.source_not_regular` | current |
| `brand.source_unreadable` | current |
| `brand.svg.not_clean` | current |
| `brand.svg.processing_instruction` | current |
| `brand.symlink` | current |
| `build.core_image_unavailable` | current |
| `build.core_version_mismatch` | current |
| `build.dbt_path_outside` | current |
| `build.served_mart_missing` | current |
| `build.target_requires_env` | removed |
| `build.target_requires_postgres` | removed |
| `build.uncommitted_files` | current |
| `copy.failed` | current |
| `copy.mart_missing` | current |
| `copy.over_limit` | current |
| `copy.plan_refused` | current |
| `copy.raw_argument` | current |
| `copy.raw_in_use` | current |
| `copy.raw_nothing_served` | current |
| `copy.raw_outdated` | current |
| `copy.raw_started_by_hand` | current |
| `copy.raw_unknown` | current |
| `copy.raw_warehouse` | current |
| `copy.reply_malformed` | current |
| `copy.rows_differ` | current |
| `copy.step_alive` | current |
| `check.test_image` | current |
| `check.deadline` | current |
| `check.duration_exceeded` | current |
| `check.cpu_ledger_invalid` | current |
| `check.cpu_ledger_low` | current |
| `check.duration_ledger_invalid` | current |
| `check.unknown_name` | current |
| `check.duration_missing` | current |
| `check.duration_stale` | current |
| `check.e2e_unavailable` | current |
| `check.node_modules_missing` | current |
| `check.release_only` | current |
| `check.run` | current |
| `check.cache_hit` | current |
| `check.cache_miss` | current |
| `check.cache_bypass` | current |
| `check.cache_unavailable` | current |
| `check.cache_mode` | current |
| `check.cache_release` | current |
| `check.cache_off` | current |
| `check.cache_stage` | current |
| `check.cache_scanner` | current |
| `check.cache_evidence` | current |
| `check.cache_requested` | current |
| `check.eval_token_cap` | current |
| `check_required` | current |
| `codeowners.coverage` | current |
| `codeowners.encoding` | current |
| `codeowners.git` | current |
| `codeowners.host` | current |
| `codeowners.missing` | current |
| `codeowners.owner` | current |
| `codeowners.path` | current |
| `codeowners.pattern` | current |
| `codeowners.shadowed` | current |
| `codeowners.size` | current |
| `codeowners.syntax` | current |
| `codeowners.unsafe` | current |
| `conventions.conflict` | current |
| `conventions.exception_invalid` | current |
| `conventions.exception_unused` | current |
| `conventions.fact_prefix_unknown` | current |
| `conventions.fixed` | current |
| `conventions.invalid` | current |
| `conventions.stale` | current |
| `conventions.unknown` | current |
| `curation.invalid_home` | current |
| `curation.item_replaced` | current |
| `curation.target_unavailable` | current |
| `curation.unknown_team` | current |
| `currency_unknown` | current |
| `data_source_environment_reference` | current |
| `dev.chain_running` | current |
| `dev.pipeline_unknown` | current |
| `dev.refused` | current |
| `dev.remote_target` | current |
| `dev.request_id_invalid` | current |
| `dev.run_failed` | current |
| `dev.run_pending` | current |
| `dev.run_status_invalid` | current |
| `dev.stack_stopped` | current |
| `export_unsealed_generation` | current |
| `filesystem.error` | current |
| `fmt.path_outside` | current |
| `fmt.run` | current |
| `font_unknown` | current |
| `goals.invalid` | current |
| `goals.invalid_change` | current |
| `goals.invalid_team` | current |
| `goals.level_on_budget` | current |
| `goals.no_direction` | current |
| `goals.no_target` | current |
| `goals.not_additive` | current |
| `goals.not_connected` | current |
| `goals.not_in_tree` | current |
| `goals.shown_twice` | current |
| `goals.split_sort` | current |
| `goals.status_thresholds` | current |
| `goals.target_gap` | current |
| `goals.target_not_shown` | current |
| `goals.two_targets` | current |
| `goals.unknown_metric` | current |
| `goals.unknown_team` | current |
| `goals.year_invalid` | current |
| `host_metrics.not_linux` | current |
| `host_metrics.not_root` | current |
| `host_metrics.path_invalid` | current |
| `host_metrics.project_invalid` | current |
| `host_metrics.systemd_failed` | current |
| `image_build_holds_credential` | removed |
| `image_format` | current |
| `image_missing` | current |
| `init.code_owner_invalid` | current |
| `init.name_invalid` | current |
| `init.refused` | current |
| `domains.changed` | current |
| `domains.compiled_outdated` | current |
| `domains.dataset_missing` | current |
| `domains.groups_stale` | current |
| `domains.invalid` | current |
| `domains.literal_restricted_read` | current |
| `domains.manifest_unavailable` | current |
| `domains.metric_mismatch` | current |
| `domains.misplaced` | current |
| `domains.restricted_exposed` | current |
| `domains.policies_outdated` | current |
| `domains.undeclared` | current |
| `domains.unknown` | current |
| `domains.unresolved_model` | current |
| `domains.unresolved_relation` | current |
| `labels.edit_unsafe` | current |
| `labels.invalid` | current |
| `labels.misplaced` | current |
| `labels.undeclared` | current |
| `labels.unknown` | current |
| `labels.unknown_resource` | current |
| `lane.arguments_invalid` | current |
| `local_uri_invalid` | current |
| `locale_invalid` | current |
| `map_tiles.archive_invalid` | current |
| `map_tiles.fetch_refused` | current |
| `map_tiles.places_invalid` | current |
| `map_tiles.setting_invalid` | current |
| `map_tiles.too_large` | current |
| `mark_not_square` | current |
| `brand.icon_wide_logo` | current |
| `marts.build_failed` | current |
| `marts.date_unordered` | current |
| `marts.differ` | current |
| `marts.extension_unpinned` | current |
| `marts.not_found` | current |
| `marts.out_not_empty` | current |
| `marts.path_glob` | current |
| `marts.unknown_column` | current |
| `marts.unreadable` | current |
| `monitoring_config_stale` | current |
| `monitoring_setting_invalid` | current |
| `monitoring_traefik_host` | current |
| `monitoring_url_host` | current |
| `name_control_character` | current |
| `name_length` | current |
| `ops.chain_pending` | current |
| `ops.check_failed` | current |
| `ops.confirmation_required` | current |
| `ops.expected_run_required` | current |
| `ops.external_check_missing` | current |
| `ops.pending` | current |
| `ops.request_failed` | current |
| `ops.write_required` | current |
| `ops.write_uncertain` | current |
| `pages.entity_parameter` | current |
| `pages.app_guide_too_long` | current |
| `pages.fill_layout` | current |
| `pages.area_too_long` | current |
| `pages.book_group_repeated` | current |
| `pages.book_too_long` | current |
| `pages.breakdown_not_offered` | current |
| `pages.bridge_needs_sum` | current |
| `pages.click_filter_dimension` | current |
| `pages.click_filter_unknown` | current |
| `pages.click_filter_with_link` | current |
| `pages.drivers_needs_product` | current |
| `pages.exists` | current |
| `pages.figure_label` | current |
| `pages.figure_repeated` | current |
| `pages.hint_needs_title` | current |
| `pages.hidden_dimension` | current |
| `pages.hint_too_long` | current |
| `pages.link_parameter` | current |
| `pages.link_spelling` | current |
| `pages.link_self` | current |
| `pages.link_draw` | current |
| `pages.link_period_differs` | current |
| `pages.link_period_missing` | current |
| `pages.link_filter_missing` | current |
| `pages.link_field_repeated` | current |
| `pages.link_needed_one` | current |
| `pages.link_needed_open` | current |
| `pages.map_dataset` | current |
| `pages.map_heat_dataset` | current |
| `pages.map_heat_views` | current |
| `pages.map_count` | current |
| `pages.map_mix` | current |
| `pages.map_places` | current |
| `pages.notice_value` | current |
| `pages.pivot_dataset` | current |
| `pages.pivot_same_dimension` | current |
| `pages.prose_block` | current |
| `pages.reserved_path` | current |
| `pages.statement_base` | current |
| `pages.statement_does_not_add_up` | current |
| `pages.statement_repeated_line` | current |
| `pages.statement_too_many_lines` | current |
| `pages.subpage_entity` | current |
| `pages.subpage_in_shell` | current |
| `pages.subpage_missing` | current |
| `pages.subpage_nested` | current |
| `pages.subpage_orphan` | current |
| `pages.subpage_unlisted` | current |
| `pages.table_breakdown_dataset` | current |
| `pages.table_breakdown_fan_out` | current |
| `pages.table_breakdown_same` | current |
| `pages.table_breakdown_unsupported` | current |
| `pages.table_change` | current |
| `pages.table_dataset` | current |
| `pages.table_metrics_need_dataset` | current |
| `pages.table_metrics_need_draw` | current |
| `pages.table_period` | current |
| `pages.tiles_period` | current |
| `pages.table_sort` | current |
| `pages.table_splits` | current |
| `pages.table_totals` | current |
| `pages.top_band_over` | current |
| `pages.folder_empty` | current |
| `pages.folder_in_book` | current |
| `pages.folder_nested` | current |
| `pages.folder_repeated` | current |
| `pages.listed_twice` | current |
| `pages.unknown_icon` | current |
| `pages.block_export_off` | current |
| `pages.unknown_action` | current |
| `pages.unknown_alert_rule` | current |
| `pages.unknown_area` | current |
| `pages.unknown_block` | current |
| `blocks.draw_unsupported` | current |
| `blocks.integrity_missing` | current |
| `blocks.invalid_encoding` | current |
| `blocks.invalid_file` | current |
| `blocks.setting_value` | current |
| `blocks.too_large` | current |
| `blocks.unknown_dataset` | current |
| `blocks.unknown_field` | current |
| `blocks.unknown_script` | current |
| `blocks.unused_script` | current |
| `pages.unknown_dimension` | current |
| `pages.unknown_filter` | current |
| `pages.unknown_metric` | current |
| `pages.unknown_page` | current |
| `pages.unknown_record_type` | current |
| `pages.waterfall_balance` | current |
| `pages.waterfall_date` | current |
| `pages.where_is_breakdown` | current |
| `pages.where_value` | current |
| `palette.categorical.chroma` | current |
| `palette.categorical.lightness` | current |
| `palette.categorical.separation.deutan` | current |
| `palette.categorical.separation.normal` | current |
| `palette.categorical.separation.protan` | current |
| `palette.contrast.change` | current |
| `palette.contrast.ink` | current |
| `palette.contrast.input` | current |
| `palette.contrast.mark` | current |
| `palette.contrast.text` | current |
| `palette.cycle` | current |
| `palette.grounds.order` | current |
| `palette.invalid` | current |
| `palette.report.colour` | current |
| `palette.report.duplicate` | current |
| `palette.report.missing` | current |
| `palette.report.stale` | current |
| `palette.role.missing` | current |
| `palette.sequential.order` | current |
| `palette.sidebar.rail` | current |
| `palette.unknown` | current |
| `perf_rules_invalid` | current |
| `perf_rules_stale` | current |
| `png_invalid` | current |
| `png_too_large` | current |
| `png_too_small` | current |
| `png_unsupported` | current |
| `project.assignments_retired` | current |
| `project.definition_file` | current |
| `project.input_type` | current |
| `project.unusable` | current |
| `python_packages.architecture_differs` | current |
| `python_packages.compile_failed` | current |
| `python_packages.core_version` | current |
| `python_packages.hash_required` | current |
| `python_packages.input_missing` | current |
| `python_packages.invalid_requirement` | current |
| `python_packages.local_version` | current |
| `python_packages.unreadable` | current |
| `python_packages.uv_missing` | current |
| `release.io_failed` | current |
| `release.tool_failed` | current |
| `remote.forbidden` | current |
| `remote.network` | current |
| `remote.not_found` | current |
| `remote.protocol` | current |
| `remote.rate_limited` | current |
| `remote.redirect` | current |
| `remote.refused` | current |
| `remote.unauthenticated` | current |
| `remote.unavailable` | current |
| `auth.config` | current |
| `auth.denied` | current |
| `auth.expired` | current |
| `auth.interrupted` | current |
| `auth.key` | current |
| `auth.missing` | current |
| `auth.storage` | current |
| `auth.timeout` | current |
| `auth.write_uncertain` | current |
| `dbt_packages_locked` | current |
| `dbt_child_timeout` | current |
| `dbt_lint_compile` | current |
| `dbt_lint` | current |
| `dbt_sealed_target` | current |
| `model_description.only_grain` | current |
| `model_folder.no_readme` | current |
| `model_folder.readme_unusable` | current |
| `dialect_adapter_missing` | current |
| `dialect_golden_compile` | removed |
| `dialect_table_name` | current |
| `ops.check_failed` | current |
| `ops.expected_run_required` | current |
| `ops.pending` | current |
| `ops.request_failed` | current |
| `ops.write_uncertain` | current |
| `perf_rules_invalid` | current |
| `perf_rules_stale` | current |
| `remote.url` | current |
| `report.preview.attributes` | current |
| `report.unknown_action` | current |
| `report.unknown_page` | current |
| `report.unknown_record_type` | current |
| `repository.not_found` | current |
| `secrets.already_set` | current |
| `secrets.backup_keygen_required` | current |
| `secrets.backup_pair_incomplete` | current |
| `secrets.backup_pair_mismatch` | current |
| `secrets.check` | current |
| `secrets.container` | current |
| `secrets.core_name` | current |
| `secrets.database_allowed_hosts` | current |
| `secrets.empty_value` | current |
| `secrets.entry_timeout` | removed |
| `secrets.format_mismatch` | current |
| `secrets.held_by_host` | current |
| `secrets.no_clipboard` | current |
| `secrets.not_generated` | current |
| `secrets.not_set` | current |
| `secrets.provision_path_in_git` | current |
| `secrets.provision_path_inside` | current |
| `secrets.provision_unsupported` | current |
| `secrets.refused` | current |
| `secrets.run_failed` | current |
| `secrets.scope_required` | current |
| `secrets.shared_split` | current |
| `secrets.unknown_name` | current |
| `secrets.value_on_command_line` | current |
| `secrets.value_too_large` | current |
| `serving_directory_unsafe` | current |
| `serving_limits_invalid` | current |
| `serving_manifest_unsupported` | current |
| `serving_retirement_unreadable` | current |
| `shell.guide_listed_twice` | current |
| `shell.guide_not_guide` | current |
| `shell.guide_replaced_changed` | current |
| `shell.guide_replaced_twice` | current |
| `shell.guide_section_unknown` | current |
| `shell.guide_unknown` | current |
| `shell.home_metric_repeated` | current |
| `shell.home_metric_unknown` | current |
| `shell.home_metrics_too_many` | current |
| `shell.home_team_repeated` | current |
| `shell.home_team_unknown` | current |
| `shell.link_kind_unknown` | current |
| `shell.link_not_https` | current |
| `shell.link_placeholder` | current |
| `shell.part_choice` | current |
| `shell.part_unknown` | current |
| `shell.screen_audience` | current |
| `shell.screen_off` | current |
| `shell.section_unknown` | current |
| `shell.sections_without_ui` | current |
| `shell.setting_unknown` | current |
| `shell.template_behind` | current |
| `shell.template_class` | current |
| `shell.template_exists` | current |
| `shell.template_literal` | current |
| `shell.template_missing` | current |
| `shell.template_name` | current |
| `shell.template_unsafe` | current |
| `shell.unknown_default` | current |
| `sign_in_line_control_character` | current |
| `sign_in_line_length` | current |
| `sizing.budget_below_minimum` | current |
| `sizing.docker_unreachable` | current |
| `sizing.env_file_foreign` | current |
| `sizing.host_too_small` | current |
| `sizing.pins_exceed_budget` | current |
| `sizing.setting_unknown` | current |
| `sizing.stack_budget_exceeds_host` | current |
| `sizing.value_invalid` | current |
| `skills.ambiguous_source` | current |
| `skills.commit_not_reviewed` | current |
| `skills.refused` | current |
| `skills.unknown_source` | current |
| `social_size` | current |
| `stack_invalid` | current |
| `staging_contract.adapter_model_unused` | current |
| `staging_contract.column_extra` | current |
| `staging_contract.column_missing` | current |
| `staging_contract.column_unfilled` | current |
| `staging_contract.not_enforced` | current |
| `staging_contract.reads_adapter_directly` | current |
| `staging_contract.sample_mixed` | current |
| `staging_contract.type_differs` | current |
| `staging_contract.unfilled` | current |
| `state_baseline_missing` | current |
| `state_baseline_project_changed` | current |
| `state_baseline_unreadable` | current |
| `statement_footer_control_character` | current |
| `statement_footer_length` | current |
| `support_invalid` | current |
| `svg_attribute` | current |
| `svg_doctype` | current |
| `svg_element` | current |
| `svg_event_handler` | current |
| `svg_external_reference` | current |
| `svg_not_utf8` | current |
| `svg_not_xml` | current |
| `svg_reference_cycle` | current |
| `svg_root` | current |
| `svg_size_unknown` | current |
| `svg_style_url` | current |
| `svg_too_large` | current |
| `svg_use_limit` | current |
| `svg_value` | current |
| `sync.adapter_unregistered` | current |
| `sync.busy` | current |
| `sync.contract` | current |
| `sync.credentials_invalid` | current |
| `sync.credentials_too_large` | current |
| `sync.deadline` | current |
| `sync.definition_changed` | current |
| `sync.delivery_ambiguous` | current |
| `sync.destination_address` | current |
| `sync.field_denied` | current |
| `sync.invalid` | current |
| `sync.key_masked` | current |
| `sync.limit_exceeded` | current |
| `sync.lock_lost` | current |
| `sync.masking_key_missing` | current |
| `sync.non_idempotent` | current |
| `sync.package_contents_unpinned` | current |
| `sync.package_lock_untracked` | current |
| `sync.pending_load` | current |
| `sync.preview_local_only` | current |
| `sync.quota_exceeded` | current |
| `sync.result_failed` | current |
| `sync.review_required` | current |
| `sync.review_unverified` | current |
| `sync.snapshot_unavailable` | current |
| `sync.state_insecure` | current |
| `sync.state_lost` | current |
| `sync.storage_exceeded` | current |
| `sync.transaction` | current |
| `sync.unavailable` | current |
| `sync.uncertain` | current |
| `sync.unmask_refused` | current |
| `sync.unmask_undeclared` | current |
| `sync.unmask_unused` | current |
| `sync_warehouse_unsupported` | removed |
| `template.differs` | current |
| `template.fills_unreadable` | current |
| `template.package_seed_enabled` | current |
| `template.refused` | current |
| `template.sample_not_installed` | current |
| `template.unknown` | current |
| `time_zone_unknown` | current |
| `transaction.busy` | current |
| `transaction.rollback_failed` | current |
| `transform_full_refresh_invalid` | current |
| `transform_selector_invalid` | current |
| `unknown_field` | current |
| `upgrade.changelog_missing` | current |
| `upgrade.check_failed` | current |
| `upgrade.dirty_tree` | current |
| `upgrade.downgrade` | current |
| `upgrade.format_ahead` | current |
| `upgrade.mb_version_mismatch` | current |
| `upgrade.migration_failed` | current |
| `upgrade.no_migration` | current |
| `upgrade.version_invalid` | current |
| `usage.conflict` | current |
| `usage.root_option` | current |
| `usage.unknown_help_topic` | current |
| `usage` | current |
| `entity_keys.unknown_field` | current |
| `entity_keys.unknown_page` | current |
| `entity_keys.untested` | current |
| `entity_keys.worked_out` | current |
| `value_descriptions.hidden` | current |
| `value_descriptions.key_collision` | current |
| `value_descriptions.link` | current |
| `value_descriptions.not_text` | current |
| `value_descriptions.shape` | current |
| `value_descriptions.text` | current |
| `value_descriptions.two_sources` | current |
| `value_descriptions.unknown_field` | current |
| `value_descriptions.unquoted_key` | current |
| `verify.baseline_unreadable` | current |
| `verify.budget` | current |
| `verify.doctor` | current |
| `verify.host_crash_dumps` | current |
| `verify.metric_unanswered` | current |
| `verify.not_first_deploy` | current |
| `verify.number_moved` | current |
| `verify.pr_body_unreadable` | current |
| `verify.sha_mismatch` | current |
| `warehouse.build_not_ready` | current |
| `warehouse.schedule_budget` | current |
| `warehouse.schedule_invalid` | current |
| `warehouse_drops.invalid` | current |
| `warehouse_switch` | current |
| `warehouse_type_invalid` | removed |
| `week_starts_unknown` | current |
| `brand.modes` | current |
| `brand.default_mode` | current |
| `brand.default_mode_one_mode` | current |
| `brand.font_twice` | current |
| `brand.font_family` | current |
| `brand.font_files` | current |
| `brand.font_not_font` | current |
| `brand.font_name` | current |
| `brand.font_no_regular` | current |
| `brand.font_too_large` | current |
| `brand.font_too_many` | current |
| `brand.labels` | current |
| `brand.tracking` | current |
| `brand.radius` | current |
| `brand.rail.logo` | current |
| `brand.rail.palette` | current |
| `brand.shadow` | current |
| `brand.density` | current |
| `brand.material` | current |
| `brand.material.opaque` | current |
| `brand.component` | current |
| `brand.look_key` | current |
| `brand.sign_in_image_missing` | current |
| `brand.sign_in_image_type` | current |
| `brand.sign_in_image_too_large` | current |
| `brand.sign_in_image_too_small` | current |
| `brand.sign_in_video_missing` | current |
| `brand.sign_in_video_type` | current |
| `brand.sign_in_video_too_large` | current |
| `brand.sign_in_video_too_long` | current |
| `brand.sign_in_video_audio` | current |
| `brand.sign_in_video_without_image` | current |
| `brand.media_metadata` | current |
| `pages.filter_conflict` | current |
| `pages.filter_repeated` | current |
| `pages.filter_unreached` | current |
| `pages.ignores_unused` | current |
| `pages.rows_unreached` | current |
| `pages.header` | current |
| `pages.applies_when` | current |
| `saved.target_unavailable` | current |
| `saved.folder_unavailable` | current |
| `saved.folder_limit` | current |
| `saved.item_limit` | current |
| `saved.depth` | current |
| `saved.cycle` | current |
| `saved.name_taken` | current |
| `saved.restore_conflict` | current |
| `saved.person_required` | current |
| `pins.limit` | current |
| `pins.revision_conflict` | current |
| `pins.order_invalid` | current |
| `question_not_found` | current |
| `questions.person_required` | current |
| `questions.forbidden` | current |
| `questions.rate_limited` | current |
| `questions.not_verified` | current |
| `questions.docs_state` | current |
| `questions.already_verified` | current |
| `questions.self_verify` | current |

## Sync definition refusals

Syncs require reviewed definitions and exact fields within the schema's limits.
Use origin's default branch, or a distinct origin branch via `--protected-base`.
Local refs can be forged; later `mb verify` must bind real GitHub default-branch review.

Policy tags (spec decision 5). A sync sends a tagged column in the clear only
when it names the tag under `unmask`; every other tagged column is sent with its
tag's mask. `mb check` refuses:

- `sync.unmask_undeclared`: field `syncs.<name>.unmask`, value the tag. A sync
  unmasks only tags `access/policy_tags.yml` declares. Declare the tag or remove it.
- `sync.unmask_unused`: field `syncs.<name>.unmask`, value the tag. No column of
  the sync carries it, upstream tags included. Remove it from `unmask`.
- `sync.field_denied`: field `syncs.<name>.columns.<column>`, value the tag. The
  tag's mask is `deny` or cannot apply to the column, so it has no masked form.
  Remove the column, or add the tag to `unmask` and grant the sync's account
  `policy_tag` `unmask`.
- `sync.key_masked`: field `syncs.<name>.primary_key.<column>`, value the tag.
  The destination upserts on the key, so a masked key would merge the wrong
  rows. Add the tag to `unmask` and grant the account, or choose another key.

A sync column carries the tags its YAML declares, plus its AML field's
`policy:` tags; nothing is inherited. `mb check`'s policy_tags check guards
that every column a tagged value reaches declares the tag. The same three codes reach a sync run
and `mb sync` when the API refuses the sync: `sync.unmask_refused` (field
`syncs.<name>.unmask`, value the tag Cerbos refused), `sync.field_denied` and
`sync.key_masked`.

`policy_tags.later_run_unread`, a warning that never fails the check: field
`<file>:<model>`, value the model. A later run of this incremental model builds
SQL that queries the warehouse while it renders, such as `run_query` or
`adapter.get_relation`, and `mb check` compiles without one. It judged the first
build's SQL only. The `policy_tag_lineage` step judges the rest on the server,
before publish. The suggestion is to read `{{ this }}` in a subquery.

`policy_tags.lineage_untagged`: field `<file>:<model>.<column>.meta.policy_tags`,
value the tag. Masking applies only declared tags, so a column whose lineage
reaches a column carrying a tag carries it too or declassifies it with a
reason. `mb check` traces the SQL `dbt compile` writes offline. It reads each
query twice, trusts an origin only where both readings agree, and fails
closed: a column it cannot trace takes every tag upstream of its model, a model
reading a relation outside its `depends_on` reaches every tag, and a model
reading its own table, as an incremental one does, takes every tag above it and
every tag its own columns declare. On the server such a model also takes each
tag an earlier run recorded for it since its last rebuild, because its kept rows
may hold the value, and every tag where no rebuild is on record. A declassify
does not count on a column that carried the tag itself in those runs. The
suggestion is then to rebuild it. A model
whose output columns it cannot name is refused on `<model>.*` until its
contract is enforced. The suggestion is the fix: `mb tags apply <tag> <origin
column> --downstream` for a traced column, `mb tags apply <tag> <column>` for
one it cannot trace, or a declassify.

`policy_tags.narrow_by_tagged`, a warning that never fails the check: field
`records/<type>.yml:attach.narrow_by[<index>]`, value the dimension. A record
type narrows notes by a dimension that carries a policy tag, its own
`policy:` tag or one its column declares. A note's narrow is a data exit: a
reader the tag is masked for sees the value masked as a query shows it, and a
`deny` value left out. The suggestion is to narrow by an untagged dimension,
or to keep it when masked narrows are what you want.

`policy_tags.unplaced_dimension`, a warning that never fails the check: field
`<file>:<model>.<dimension>`, value the dimension. A dimension carries a
`policy:` tag that no column it reads declares. Where a model writes it with
`#SOURCE.` or without a definition, the tag still holds on that one column, but
`mb check` cannot tell which other columns hold the value. Any other dimension's
tag holds only in a query that names the dimension. The suggestion is to declare
the tag on the column behind it.

`policy_tags.new_locks_held`: field `<model>.<column>`, value the tags. A chain
stopped before publish, because publishing would lock a column that fields,
metrics, pages or syncs read today, and the served run keeps serving. The run's
error names the column, where the tag comes from, how many fields, metrics, pages
and syncs read it and the fix: the `mb tags apply` command, a declassify with a reason, or a chain with
`full_refresh` where the rows a model kept are the cause. Every later chain stops
the same way until then, so the data stays as old as the served run. The run is
published with its locks instead when the project protects more than the served
run did, because a column gained a tag or lost a declassify, when a mart column
the served run shows is gone, and when another build of the core judged the served
run. Fix every column it names in one change: one new tag releases the run with
the locks that are left.

`policy_tags.package_hook`: field `transform/package-lock.yml:<package>`, value
the hook's node and key. A pre-hook, post-hook or on-run hook from a dbt
package runs SQL that may write any value into any relation, a served mart
included, so in a project that declares a policy tag it is refused, and every
project model is untraced, unless the core's allowlist
(`metrics_book/project/package_hooks.py`) names the package at the revision
the lock pins and the hook's exact text, and every macro the hook reaches
comes from the package, dbt or a pinned dependency. A project `dispatch:`
override or a macro named like one the hook reaches, such as
`default__get_node_values` or `statement`, makes an allowed hook unlisted. The
suggestion is to remove the package or the hook, or pin the allowed revision.

`policy_tags.rollback_unrecorded`: field `target_run_id`, value the run. A
rollback is refused before any switch when its target has no policy tag
lineage record, a generation from before the `policy_tag_lineage` step, in a
project that declares a tag: every data exit would refuse it once served. A
target the run ledger no longer holds is refused in every project, because
the switch cannot record its intent against it.
Publish a new run with `mb run chain` instead.

`policy_tags.query_name_capital`: field `<file>:<name>`, value the name. A
query in a block, report or page gives a field a name with a capital letter, as
in `hasAccess: dim_members.has_access`. In a project that declares a policy tag
the api refuses that query for everyone, with `invalid_query`, because Postgres
and DuckDB read a capital differently. Write the suggested name, such as
`has_access`, wherever the query and its script use it. The check reads only AQL
that is written out: a name a script puts together when it runs is refused by the
api alone.

`policy_tags.split_by_tagged`, a warning that never fails the check: field
`records/<type>.yml:split_by.<metric>`, value the split key. A budget splits
a metric by a breakdown that `metric_values.yml` binds to a dimension carrying
a policy tag. The split's value is published to the warehouse as
`_split_value`, which no tag on the dimension masks. The suggestion is to tag
that column of `raw_records.<type>` with the same tags, or to split by an
untagged breakdown.

`policy_tags.target_untagged`, a warning that never fails the check: field
`semantic/<file>:<dataset>.plan_<metric>`, value the plan mart's column. A
policy tag withholds a metric, the metric takes targets or has a plan metric,
and they are published in a column without that tag. The API withholds the metric's plan metrics, but a
reader of the dataset can query the column itself and read the targets. A metric
without a plan metric is named by its own field and the column the other plan
metrics share. A metric whose value the tag leaves open, such as a total under
`aggregates: allowed`, gives no warning. The suggestion is a column of their own
for that metric's targets, with the tag. It puts today's SQL of the plan mart in
an `int_` model, with the tests on its targets, and selects the mart from it, so
`mb check` can trace the new column.

`policy_tags.value_descriptions_tagged`: field
`<file>:<model>.<column>.meta.value_descriptions` or
`semantic/metric_values.yml:value_descriptions.<dimension>`. The descriptions
name values a policy tag masks, and they reach readers of a page as written. The
suggestion is to remove them.

`value_descriptions.shape`: field `semantic/metric_values.yml:value_descriptions.<model.field>[.<key>]`
for a declaration there, or `<file>:<model>.<column>[.<key>]` for a dbt column's
`meta.value_descriptions`. A value
description is a map of stored value to text, and a stored value is a non-empty
text key. `value_descriptions.text`: the text is empty, over 300 characters,
holds a control character, line break or invisible direction mark, or has space
around it.
`value_descriptions.unknown_field` and `value_descriptions.not_text`: the
declaration in `semantic/metric_values.yml` names no dimension, or one that is
not text or true/false. `value_descriptions.two_sources`: the dimension passes a
dbt column through that already has `meta.value_descriptions`; the suggestion is
to remove the semantic declaration or move its values to the column.
`value_descriptions.key_collision`: two keys of a column read the same once the
dimension's `lower`, `upper` or `trim` is applied and say different things; the
message names both. `value_descriptions.hidden`: a declaration for a hidden
dimension, whose values never show. `value_descriptions.unquoted_key`: a key
YAML reads as a boolean (`yes`, `no`, `on`, `off`, `true`, `false`); write it in
quotes.

`policy_tags.value_names_tagged`: field
`semantic/metric_values.yml:value_names.<dimension>`, value the dimension. The
names list values a policy tag masks, and they reach readers of a page as
written. The suggestion is to remove them.

`policy_tags.value_order_tagged`: field
`semantic/metric_values.yml:value_order.<dimension>`, value the dimension. The
order lists values a policy tag masks, and it reaches every reader of a page
as written. The suggestion is to remove it: the values then sort on their own.

`policy_tags.value_tones_tagged`: field
`semantic/metric_values.yml:value_tones.<dimension>`, value the dimension. The
tones list values a policy tag masks, and they are sent with the page as written.
The suggestion is to remove them.

`policy_tags.upstream_untagged`: field `<file>:<model>.<column>.meta.policy_tags`,
value the upstream column. A tag on a model column is on every column it passes
through unchanged or renamed too, so an upstream preview never shows what the
column masks. Run the suggested `mb tags apply <tag> <column> --upstream`;
where `mb check` cannot trace the column, tag the same-named upstream column.

`policy_tags.source_column_undeclared`: field `<file>:<source>.<table>.<column>`,
value the column. A model reads a source column that no YAML declares, such as one
the load renamed or the YAML misspells. It can carry no tag, so a model that shows
it under a new name would show its values in full. Declare the column, with a tag
when it points to a person. Only a project that tags a column is checked. A read in
a filter or a join condition counts too, and so does one through a `select *` of the
same model. dlt's own columns
(`_dlt_id`, `_dlt_load_id` and the like) need no declaration.

## Delivery refusal details

- `sync.snapshot_unavailable`: field `source_run_id`. Rule: The source must be a successful published build from the deployed commit. Wait for a publish from the deployed commit, then select that source run.
- `sync.lock_lost`: field `sync`. Rule: The sync worker must retain its run locks until delivery stops. Wait for worker recovery, then resume the failed run with new authorization.
- `sync.contract`: field `selection`. Rule: Every scalar, key and acknowledgement must meet the adapter contract. Use supported exact scalars, unique keys and the approved response.
- `sync.deadline`: field `deadline`. Rule: Authorization and attempt deadlines must remain valid. Request a new authorized attempt within the declared deadline.
- `sync.state_lost`: field `load_ids`. Rule: Unresolved recorded packages must remain available. Have a person review a fresh full upsert before recreating lost state.
- `sync.state_insecure`: field `state`. Rule: State requires private ownership, permissions and regular unlinked files. Restore the private uid-1003 state root and safe ancestors.
- `sync.storage_exceeded`: field `storage`. Rule: Private storage must fit the approved byte and entry bounds. Resolve retained work or review the bounded storage limit.
- `sync.busy`: field `sync`. Rule: Only one operation may hold the sync lock. Wait for the current operation to finish and retry explicitly.
- `sync.masking_key_missing`: field `SYNC_MASKING_KEY`. Rule: A keyed mask in a sync needs the sync's own masking key. Ask a person to run `mb secrets set SYNC_MASKING_KEY` or `mb secrets provision`, then rerun the sync. It refuses before any row is read.
- `sync.invalid`: field `parameters`. Rule: Operation metadata must satisfy the database contract. Correct the named operation parameters.
- `sync.quota_exceeded`: field `limits`. Rule: Requests and bytes must fit current database quotas. Reduce the selection or wait for the declared quota window.
- `sync.result_failed`: field `result`. Rule: Every attempted send needs an insert-only audit result. Inspect the failed run and reconcile possible remote effects before resume.
- `sync.transaction`: field `connection`. Rule: Grant and result operations require autocommit. Use dedicated autocommit consumer and result-writer connections.
- `sync.uncertain`: field `authorization`. Rule: An uncertain consumption must never be blindly replayed. Inspect existing run facts and resume with new authorization.

- `records.drop_required`: field `records.<type>.publish`. Rule: A disabled or removed published type needs a reviewed drop for its retained raw_records table. Add the named entry to warehouse_drops.yml.

## Label refusals

`mb check` and `mb labels` refuse labels with these codes. A label organizes
and never decides access (`docs/decisions/labels.md`).

- `labels.undeclared`: field `<file>:<where>`, the label as value. Rule: every
  label on a resource is declared in `labels.yml`. Suggestion: the nearest
  declared label, or the `labels.yml` entry that declares it.
- `labels.invalid`: a `labels.yml` that breaks its schema, or a label that is
  not a snake_case name of 1 to 63 characters (in AML, `@tag('label:<name>')`).
- `labels.misplaced`: a `labels` key where no resource reads it, such as on a
  dbt column or straight on a dbt model instead of under `config.meta`.
- `labels.unknown`: `mb labels show` or `apply` named a label `labels.yml` does
  not declare, or `remove` named an undeclared label that no named resource
  carries. `remove` takes an undeclared label off a resource that carries it,
  which is how a stale label is cleaned up. The suggestion names the nearest
  declared label.
- `labels.unknown_resource`: `mb labels apply` or `remove` named a resource the
  project does not have, or a bare name that two resources share. Name a
  resource as `kind:name`, like `dbt_model:orders`; the suggestion names the
  nearest resources.
- `labels.edit_unsafe`: the resource's file is written in a form `mb labels`
  cannot change without touching anything else, such as a flow mapping. Edit
  the `labels` key by hand.

## Domain refusals

`mb check` and `mb domains` refuse domains with these codes. A domain names an
owner and decides access; a label never does (`docs/decisions/access.md`).

- `domains.invalid`: an `access/domains.yml` that breaks its schema, such as a
  domain with no `owner` or a name that is not snake_case.
- `domains.undeclared`: field `<file>:<where>`, the domain as value. Rule: a
  dataset, metric, dbt group or source table names only a domain declared in
  `access/domains.yml`. A metric's `domain:` value counts by its first
  segment; a dataset's counts in full, so `domain:people.hr` on a dataset is
  undeclared. A value that is not a string is refused with its JSON as the
  value. Suggestion: the closest declared name, or the entry that declares it.
- `domains.misplaced`: a model, seed, snapshot or column names a domain in
  `meta`. A model takes its domain from its dbt `group` alone; only a source
  and its tables use `meta: {domain: ...}`. Suggestion: remove `meta.domain`
  and set `+group:` on the model's folder in `dbt_project.yml`.
- `domains.dataset_missing`: a dataset with no `domain:` tag, or more than one.
  Suggestion: `@tag('domain:<name>')` with a declared name.
- `domains.metric_mismatch`: a metric whose first domain segment is not the
  domain of the dataset that serves it. Suggestion: the dataset's domain.
- `domains.restricted_exposed`: a dataset exposes a model built on a model or
  raw table of a restricted domain other than the dataset's own. Suggestion:
  move the dataset into that domain, or remove the dependency. A model built
  on two restricted domains has no single dataset domain that passes; the
  suggestion says to remove the dependency on all but one. A `table_name`
  resolves the way the runner reads it: an alias, the quoted form and any case
  name the same model, and `<schema>.<table>` names a dbt source table. A
  source table's own domain never lifts its source's restriction.
- `domains.unresolved_model`: field `dataset <name>:models:<model>`, the
  `table_name` as value. A dataset's model resolves to no dbt model or source
  table: a query model, a misspelt `table_name`, or a model name no block
  declares. It counts as built on every restricted domain, so the check fails
  closed. Suggestion: point `table_name` at `marts.<dbt model>` or a source
  table, or build the query as a dbt model.
- `domains.literal_restricted_read`: field `dbt_model:<name>`, the relation as
  written. A model reads a restricted model or raw table by its literal name,
  which dbt records no dependency for, so the restriction would not travel.
  Suggestion: the `source()` or `ref()` that reads it.
- `domains.manifest_unavailable`: a project declares a restricted domain and
  dbt cannot parse it, so the manifest checks above cannot run. The check
  fails rather than skip them. Suggestion: `mb check --only dbt_rules` to see
  dbt's error.
- `domains.changed`: never fails the check. A dataset, metric, dbt model or raw
  table whose domain differs from the merge base with the default branch, by
  name; a dbt node by the domain dbt resolves, folder `+group` included. The
  value is `{before, after}`. `mb check` prints it on a pass, and `--json`
  carries it in the check's `findings`.
- `domains.groups_stale`: the `_groups.yml` in the first `model-paths` folder
  differs from `access/domains.yml`. Suggestion: `mb domains sync`.
- `domains.policies_outdated`: `access/domains.yml` declares a restricted
  domain, but the project's own `access/policies` lacks the `domain` resource
  with its `open` action, or the `open_reader` and `domain_reader` conditions
  on `declared` and `restricted`, so nothing would close it. The YAML is parsed:
  a comment or another rule naming the attributes does not count. The project
  owns its copy of the policies. `mb check` and the api build both refuse it,
  and the api refuses to start when Cerbos lets `viewer` or the anonymous roles
  read a restricted domain, so an older Cerbos image cannot open one.
  Suggestion: run `mb access policies sync --dry-run` to see the files it would
  replace, carry any rule of the project's own into a file of its own, then
  `mb access policies sync --overwrite <file>` for each replaced file, which
  writes the core's policies and their tests, all or none. `domain.yaml` is
  where a project widens who opens a domain.
- `access.sensitivity_tag_retired`: a `sensitivity:` tag on a dataset, model,
  field or metric. No policy reads it; a dataset is closed by putting it in a
  restricted domain. `mb check`, the api build and the api start refuse it, so
  a dataset never opens silently once older policies are synced. Suggestion:
  remove the tag and set `restricted: true` on the dataset's domain in
  `access/domains.yml`, naming each dataset it reaches.
- `domains.compiled_outdated`: the api build of a project with a restricted domain
  decides on models the jobs image compiled, and Docker may keep that compile from
  an earlier build. The build refuses one that is missing, was made for another
  warehouse, or was made from other `transform/` files than the commit's. Field: the
  first file that differs. Value: how many differ. Suggestion: run `mb build` again;
  if it refuses again, build once with an empty Docker build cache.
- `build.uncommitted_files`: `mb build` stamps the images with the project's commit,
  and a file that goes into one is not as that commit has it: changed, deleted, new,
  or ignored by git. Field: the first such file. Value: how many. The rule names up
  to ten and `details.files` names all. Suggestion: commit them, or restore or remove
  them, then run `mb build` again. The core checkout of `--core` is not compared, and
  `mb dev up` builds the files as they are.
- `build.dbt_path_outside`: a `*-paths` key of `transform/dbt_project.yml` or of a
  package, or a link in `transform/`, leads out of `transform/`, or the path is
  written with Jinja or `..`. The jobs image keeps dbt's work until a file in
  `transform/` changes, so it would miss a change elsewhere. Suggestion: move the
  files into `transform/` and write the path out. Also a top-level key of
  `dbt_project.yml` that is not plain printable ASCII: type the key again. Also
  `v2_parser` or `use_v2_parser` in the project's `flags`, as dbt runs that parser
  as a command: remove both. Also `packages-install-path` in
  `transform/dbt_project.yml` with any value but `dbt_packages`, where the build
  installs the packages. Suggestion: write `packages-install-path: dbt_packages`,
  or leave the key out. `mb check` and `mb build` refuse a path before any image is
  built; a link is refused in the image build.
- `domains.unresolved_relation`: field `<node>:compiled_code` or
  `<file>:<model or dataset> <name>:@sql`, the relation as value. A project
  model's compiled SQL, or an AML `@sql` fragment, reads a relation that is no
  dbt model, seed, snapshot or source table, so its restricted domains cannot
  be known. Relations built in Jinja, returned by a macro, read through `var()`
  or a `source()` inside `{% if execute %}` all show in the compiled SQL.
  An unqualified name counts as a relation unless a CTE of its own scope
  defines it. A table function other than `range`, `generate_series` and
  `unnest` is refused too, the function as value; `query`, `query_table`, the
  `*_to_xml` readers, `dblink`, tablefunc's `crosstab*` and `connectby`, and
  `read_*` are refused by name wherever they appear. `mb check` and the api build both refuse it. Suggestion: read it
  through `ref()` or `source()`, declaring the table in a dbt source if it is
  raw.
- `access.policies_overwrite`: `mb access policies sync` would replace a
  shipped file the project has with other contents, which may hold its own
  narrowed rules. Nothing is written. Suggestion: read the `--dry-run` diff,
  carry any rule the project needs into a file of its own, then pass
  `--overwrite <file>` for each file listed.
- `domains.unknown`: `mb domains show` named a domain `access/domains.yml` does
  not declare. The suggestion names the closest.

- `saved.*` and `pins.*`: the api refused a saved item, folder or pin
  change. The field and suggestion say which limit, name or target; a folder
  path is given as `Parent/Child` or a folder id.
- `question_not_found` and `questions.*`: the api refused a question, answer,
  verification or docs request. `questions.rate_limited` carries `retry_after`.

## Changes

- 2027-01-02: `semantic.average_of_averages` added. A metric, measure or
  dimension averages or sums a ratio, an average or a median. Divide the total of
  the top by the total of the bottom instead. It cannot see a rate that a model or
  an `@sql` field has already worked out, except an `@sql` dimension that is one
  division of two columns.
- 2026-12-28: `semantic.metric_link_spelling` added, with project format 7: a link to a
  metric in the description of a metric, field, model or dataset, or in a term, is spelled
  another way than `[words](/catalog/metrics/<dataset>/<metric>)`. The `[[metric_key]]` of
  earlier formats is one. `pages.link_spelling` says the same of a `prose` text and a hint.
- 2026-12-28: `semantic.bracket_open` and `value_descriptions.link` added, both warnings: a
  description has a bracket that nothing closes, and the description of a stored value links
  a metric. `mb check` shows them and still passes.
- 2026-12-28: `semantic.section_wording` and `semantic.formula_other_dataset` added, both
  warnings about a metric's text. `mb check` shows them and still passes.
- 2026-12-24: `actions.options_from_tagged` added: the column whose values `options_from` offers has a
  policy tag that `unmask` does not name. `mb build` refuses it too.
- 2026-12-24: `actions.row_of_tagged` added: the key of a `type: row` field has a policy tag that
  `unmask` does not name, in the action or on the app's operation. `mb build` refuses it too.
  `actions.key_held` now also covers a picked key, for a connection as well as for an app.
- 2026-12-24: `actions.list_invalid` added for a `list` field that `mb check` refuses, and
  `records.choice_count` and `records.choice_repeated` for a list with too few or too many
  choices, or one twice.
- 2026-12-24: `actions.options_from_invalid` and `actions.row_of_invalid` added for a
  `row` field and `options_from` that `mb check` refuses, and `actions.row_unknown` and
  `actions.choice_not_fetched` for a press with a row or a choice the person was not given.
- 2026-12-24: `actions.row_unnamed` and `actions.row_names_differ` added, both warnings: nothing
  names the rows an action starts from, or two tables name them differently, so whoever confirms
  it reads the key alone. `actions.row_unconfirmed` and `actions.row_changed` also cover the name
  of the row, for an action with `confirm: true` and for a press that carries its digest. Both
  cover as well that the row is not in the data yet, where no row rule is on it.
- 2026-12-24: `actions.row_unconfirmed`, `actions.row_changed`, `actions.row_held` and
  `actions.row_too_large` added for an action with `from_row`, which sends columns of its row:
  the person confirms the values, and one they see masked is never sent.
  `actions.row_unsendable` added for a value of the row that holds a NUL character.
  `actions.from_row_tagged`, `actions.unmask_in_app` and `actions.from_row_filled` added for the
  same key in `mb check`. `mb build` refuses the first two as well.
- 2026-12-24: `codeowners.shadowed` added, a warning: the project has CODEOWNERS files in
  more than one of `.github/`, its root and `docs/`, and GitHub reads only the first.
- 2026-12-24: `pages.record_key` added, a warning: a table lists a record action with an
  `entity` where the table's key is not the primary key of the entity's model.
- 2026-12-24: `pages.app_action` also refuses a table that lists an action on a connection with
  an `entity` where the table's key is not the primary key of the entity's model.
- 2026-12-24: `pages.app_action` also refuses a table's `fill` that a row cannot give an app
  action's field, such as a live column, a number field fed by text or a tagged column the
  operation does not unmask. An action with a handler takes no tagged column, whatever
  its own `unmask` says, and a `fill` for an action that no row offers is refused.
- 2026-12-24: `pages.action_needs_row` added: an action that starts on a row cannot stand
  under a page's own `actions`, or above the records of a `records` block.
- 2026-12-24: `actions.key_held` added: the key of a governed row may not leave for an app,
  since its column has a policy tag that the operation does not unmask or that the person
  sees masked. `pages.app_action` now refuses an action on an app's operation only where the
  block is no table, or its rows are not the operation's `entity`. `mb build` refuses it too.
- 2026-12-24: `apps.unknown_open`, `apps.open_entity`, `apps.open_key` and
  `apps.open_conflict` added for a table's `open`, which opens an entry of an app's `opens`
  by the row's key. `pages.app_open` added: an HTML report cannot open one.
- 2026-12-24: `apps.preview_not_installed`, `apps.preview_no_address`,
  `apps.preview_not_local`, `apps.preview_no_holder` and `apps.preview_no_frame`
  added for `mb apps preview`, which also returns `apps.preview_font_missing` and, as a
  warning, `styles.class_unknown` in its findings.
- 2026-12-24: `actions.unknown_app`, `actions.app_unlisted` and `actions.secret_undeclared`
  added for an action on an app's operation: the app must be one of the project's, its file
  must list the action, and `secrets.yml` must name its signing key. `pages.app_action`
  added: a page block or an HTML app cannot offer an app's action yet. `apps.try_no_key`,
  `apps.try_not_local` and `apps.try_unexpected` added for `mb apps try`.
- 2026-12-24: `access.pause_not_found` added for `mb access pause` and `resume`: the project
  has no app or connection of that name. `actions.paused` added for `mb actions run` and
  `show`: a person paused the app or a connection the action uses.
- 2026-12-24: `actions.not_continued` added for `mb actions continue`: a send cannot be gone
  on with, and `value` says why. `actions.handler_resume_invalid` added: a handler's
  `action.fail` lets the person continue without a state, in an action that only reads,
  or where the handler never reads `action.state`.
- 2026-12-24: `actions.handler_step_undeclared` added: a handler names a step with
  `action.step` that its action does not list under `steps`.
- 2026-12-24: `actions.handler_wait_undeclared` added: a handler calls `action.again`
  and its action has no `waits`, or not that wait.
- 2026-12-24: `actions.label_long` added, a warning: an action's `label` is over 28
  characters, and its button cuts it.
- 2026-12-24: `actions.no_button` added, a warning: no screen has a button for an action.
  A connection with `auth: refresh_token` must now say `changes: false`
  (`connections.auth_incomplete`, `connections.auth_invalid`).
- 2026-12-23: `quality.questions_not_local` and
  `quality.questions_not_all_served` added. `mb quality --questions` asks only
  `mb dev` on this machine, with a sign-in that gets every question.
- 2026-12-23: `pages.block_question_stale` and
  `pages.block_questions_not_compared` added. Both warn: what a block shows
  changed and its questions did not, or the change base could not be read.
- 2026-12-23: `pages.about_opens_not_offered` added. A question's `opens:` in a
  block's `about:` names no split its table offers.
- 2026-12-23: `pages.block_about_missing`, `pages.block_question_repeated`,
  `pages.block_title_repeated` and `pages.block_title_missing` added for a data
  block's `title` and `about:`. All warn; `pages.block_about_missing` refuses for
  a section the project requires. `pages.about_unknown_section` and
  `pages.about_repeated` also cover a block's `about:`.
- 2026-12-24: `schedule_source_unknown`, `schedule_sources_job` and
  `load_sources_invalid` added. An entry of `schedules` in `stack.yml` may list
  `sources`: `mb check` refuses a name that is no package in `pipelines/`, and the
  list on a core job other than `load`. A load started by hand refuses the same.
- 2026-12-24: `benchmark_warehouse_bills` added: `mb ops bench` says that a
  warehouse that bills each query has no place for a benchmark, where it said
  `ops.request_failed` before.
- 2026-12-23: `warehouse.build_not_ready` now refuses `snowflake` alone. A
  `bigquery` project builds.
- 2026-12-23: `copy.type_refused` added: `mb check` refuses a mart column of a
  `bigquery` project whose declared type the copy into DuckDB cannot take.
- 2026-12-23: `warehouse.build_not_ready` added: `mb check` refuses
  `warehouse.type: bigquery` and `snowflake` until building there and serving
  from DuckDB is ready. `warehouse_type_invalid` removed with the Postgres
  warehouse. `build.target_requires_postgres` and `build.target_requires_env`
  removed with that build target. `dialect_golden_compile` removed with the
  anfra check of a cloud dialect. `image_build_holds_credential` removed with
  anfra's credential file. `sync_warehouse_unsupported` removed: every project that
  runs can sync. `mb build` and `mb dev up` also refuse a cloud type with
  `warehouse.build_not_ready`, before anything is built or stopped.
- 2026-12-23: the `styles.*` codes added for a project's stylesheet, `styles.css`,
  and the `class` a page or a layout writes: a class no rule of the file defines is
  now refused with `styles.class_unknown`. `styles.class_unused` and
  `styles.overrides_kit` are notes and refuse nothing.
- 2026-12-23: `layouts.exists` added for `mb layouts new`, which never overwrites a
  file. `pages.top_band_over` added, a note of `mb page preview --width` and
  `mb kit preview`: the rows over a block that fills the window take more than the
  layout's `top_band`. It refuses nothing. `mb page preview --width` also returns
  `usage.conflict` and the `kit.*` codes.
- 2026-12-23: the `layouts.*` codes added for a project's page layouts,
  `layouts/<name>.yml`, and the `layout`, `class` and `in` a page or `shell.yml`
  writes. `pages.block_part_dropped` added, a warning: the layout gives a block
  too little room for one of its parts. `pages.fill_layout` now names the layout.
- 2026-12-23: `scenarios.failed`, `scenarios.wrong_reason`, `scenarios.missing`,
  `scenarios.unknown_name` and `scenarios.value_missing` added: `mb check` asks who may run
  a project's actions, from the tests in `tests/actions/` that say `who`. `mb actions test`
  gives the first and the fourth. `actions.test_not_run` also says that nobody was asked, and
  is refused under `mb check --all`.
- 2026-12-23: `actions.total_restarts` added, a warning: a change gives a running total
  another name, action or unit, so it finds none of the earlier presses.
  `actions.everyone_total` added, a warning: `roles: everyone` with one total for all.
  With `roles: everyone`, `actions.policy_placeholder` is an error, and
  `scenarios.missing` asks for a test that refuses a person. `mb actions can` also
  gives `actions.everyone_invalid`.
- 2026-12-23: `actions.everyone_invalid` added for `roles: everyone` on an action that has no
  `policy`, writes a record or lists the word among roles, which is a warning where the
  action has no policy. `actions.everyone_closed` added: `access/policies/actions.yaml` has
  no rule for it yet, and the suggestion is the rule.
- 2026-12-23: `actions.total_invalid` added for an action with running totals, and
  `actions.batch_unlimited`, a warning: a policy limits each budget, and no total limits
  the 400 that one request may send.
- 2026-12-23: `actions.unit_missing` and `actions.unit_unknown` added: a number the policy of
  an action decides on, or a total sums, says what it counts, and its policy compares a unit
  column with text in capitals. `actions.unit_editable` added, a warning: a role
  of the action may also write the column that says it.
- 2026-12-23: `nav.falls_back`, `nav.every_entry_reachable`, `nav.current_marked`,
  `nav.everything_fits` and `nav.readable` added, from `mb shell preview`. Each is the
  rule of that name in `mb help parts nav`. A page named `_nav` or `_specimen` is refused
  as `project.unusable`: the core's own previews use the two names.
- 2026-12-23: `actions.value_missing` and `actions.cerbos_unavailable` added for
  `mb actions can`: a value the answer rests on was not given, and the pinned Cerbos
  could not be asked. `access.policy_exists` and `access.policy_name` added for
  `mb access policies new`. `actions.refused` and `actions.outside_within` are also a no
  of `mb actions can`.
- 2026-12-23: `actions.assistant_door` added, a warning: an action's policy tells an
  assistant apart, and no assistant comes through that door yet.
- 2026-12-23: `actions.policy_placeholder` added, a warning: a rule still has the sentence
  `mb access policies new` wrote, so nobody finished it.
- 2026-12-23: `actions.assigned_minimum` added, a warning: the policy of an action takes an
  assigned number as a minimum, and it is the most a person may.
- 2026-12-23: `actions.policy_missing`, `actions.policy_invalid`,
  `actions.decide_on_missing` and `actions.decide_on_unused` added for an action with a policy of its own.
  `actions.refused` is that policy refusing a press.
- 2026-12-23: `actions.handler_missing`, `actions.handler_invalid`,
  `actions.handler_import`, `actions.handler_call_undeclared` and
  `actions.handler_untested` added for an action with a handler. `actions.unknown`,
  `actions.test_missing`, `actions.test_invalid` and `actions.test_failed` come from
  `mb actions test`.
- 2026-12-23: `actions.outcome_unknown` added: nobody can tell whether a record write was
  saved. It had `remote.refused`.
- 2026-12-23: `actions.press_id_required`, `actions.press_reused`,
  `actions.outside_within` and `actions.unconfirmed` added for a send through the API.
- 2026-12-23: `actions.test_not_run` added, a warning: `mb check` runs a handler's test
  only behind a wall, and lists it where the computer has none.
- 2026-12-23: `actions.unscoped`, `actions.read_writes`, `actions.within_unknown` and
  `actions.unknown_policy_tag` added for an action that says what it does.
  `actions.delete_unconfirmed` is a delete with `confirm: false`, which had
  `actions.confirm_required`. That code stays for a delete that leaves `confirm` out.
- 2026-12-23: `connections.auth_unknown`, `connections.auth_incomplete` and
  `connections.token_url_unsafe` added. A way to sign in that does not exist or misses
  a setting had `connections.invalid`. A token address is https on a public host, and no
  allowed operation may reach it. `connections.key_in_address` is a warning: a key under
  `auth.query` can end up in the service's logs. `connections.unknown`,
  `connections.test_missing`, `connections.test_invalid` and `connections.test_failed`
  come from `mb connections test`.
- 2026-12-23: 32 codes added under `apps.` for `apps/<name>.yml`, an app with its
  own backend, such as `apps.owner_missing`, `apps.owner_unreviewed`, `apps.name_taken`,
  `apps.sensitive_for_everyone` and `apps.unknown_permission`.
  `apps.unknown_role`, `apps.permission_unheld` and `apps.screen_unreachable` are
  warnings. `apps.origin_not_bare` now also covers an app's `origin`.
- 2026-12-23: `apps.exists` and `apps.starter_folder` added for `mb apps new`, and
  `apps.manifest_invalid`, `apps.manifest_differs`, `apps.frame_ancestors`,
  `apps.token_accepted` and `apps.not_answering` for `mb apps verify`.
- 2026-12-23: `policy_tags.source_column_undeclared` added. A source column that a
  model reads and no YAML declares carries no tag, and nothing said so.
- 2026-12-22: `pages.applies_when` added. A tile's `applies_when` stands on an
  entity page, not beside `draw`, and names one field with one value for each
  entity, on the dataset the page's header reads, with values of the field's type.
- 2026-12-22: `palette.sidebar.rail` added, a warning. A palette whose light mode has a
  dark `sidebar` needs `components.rail.style: dark`, or a mark on the sidebar that the
  palette does not name is drawn in light mode's colours, dark on dark.
- 2026-12-22: `pages.link_spelling` added. A `prose` text may link to a page as
  `[words](/pages/<path>)`, and no other spelling passes. `pages.unknown_page`
  also covers this link: a page of the project that opens without a key.
- 2026-12-23: `build.served_mart_missing`, `copy.mart_missing` and `copy.type_refused`
  added, for a build in BigQuery. A run starts from the served run's incremental marts
  and refuses when one is not in that run's dataset. Its marts are described before the
  copy to DuckDB, which refuses a mart that was not built and a column type DuckDB
  cannot take, naming the cast to use.
- 2026-12-23: `copy.over_limit`, `copy.rows_differ`, `copy.plan_refused`,
  `copy.step_alive`, `copy.failed` and `copy.reply_malformed` added, for the step that
  copies finished marts from BigQuery into DuckDB. It copies all of them or none, so
  what is served stays as it was after each of these.
- 2026-12-24: `copy.raw_argument`, `copy.raw_in_use`, `copy.raw_nothing_served`,
  `copy.raw_started_by_hand`, `copy.raw_unknown` and `copy.raw_warehouse` added, for
  the job `copy_raw`, which copies BigQuery's raw tables and dbt snapshots to the
  server before a move to `type: duckdb`. `copy.raw_outdated` added, for the first
  chain after the move: it refuses when BigQuery built what is served after the last
  copy, because it would load those rows again.
- 2026-12-22: `build.uncommitted_files` added. `mb build` built uncommitted files into
  images stamped with the commit, and the worker takes that stamp for the same code.
  It now refuses them before any image is built.
- 2026-12-22: `pages.link_parameter`, `pages.hidden_dimension` and `pages.link_draw`
  also cover a table column's `link`: its key is named like the linked page's
  parameter or declared under `entity_keys`, is not hidden, and the table is not
  drawn.
- 2026-12-22: `pages.filter_unreached`, `pages.rows_unreached` and
  `pages.ignores_unused` added. `mb check` refuses a page with a metric that one
  of its dimension filters, its entity or the block's rows do not reach, since
  the figure is then the total of everything. `ignores: {<metric>: [<name>]}` on
  the block says it is meant to, and is refused where the name does reach the
  metric or the block does not have it.
- 2026-12-22: `pages.link_self`, `pages.link_draw`,
  `pages.link_period_missing`, `pages.link_period_differs`,
  `pages.link_filter_missing`,
  `pages.link_field_repeated`, `pages.link_needed_one` and
  `pages.link_needed_open` added for a tile's `link`, the page its number opens
  with the same group as the number. `mb check` refuses a link to the tile's own
  page, one beside `draw`, and a page
  that lists no period for a dated metric. Tiles with `period: false` count
  every date, so the page must have a block with `period: false` too. The page
  must list one filter on each `where` field, and on an entity page's parameter, never two on one field; a
  filter it needs must get one value where it takes one, and must get a value
  at all. `pages.unknown_page`, `pages.reserved_path` and `pages.link_parameter`
  also cover the link: a page of the project, not the app's own, with no entity
  parameter.
- 2026-12-22: `entity_keys.unknown_field`, `entity_keys.unknown_page`,
  `entity_keys.worked_out`, `entity_keys.untested` and
  `policy_tags.entity_key_tagged` added. `entity_keys` in
  `semantic/metric_values.yml` declares that a dimension holds an entity page's
  key under another name, so a table's rows or a map's points may link to the
  page. `mb check` refuses one that names no dimension or no entity page, one
  that is not a dbt column shown as it is stored, one without a dbt
  `relationships` test to the page's column (severity error; no `where`, `limit`
  or `error_if`), and one whose column carries a policy tag.
  `pages.link_parameter` accepts a declared key.
- 2026-12-22: `pages.click_filter_unknown`, `pages.click_filter_dimension` and
  `pages.click_filter_with_link` added. A table's `filter: <name>` (also in an
  entry of a list of `rows`) makes a press on a row's name set that page filter
  to the row's value. `mb check` refuses a filter the page does not list, one
  that is not a filter on the rows' dimension, and `filter` beside `link` on
  the same table or entry. A table whose `rows` is a list takes `filter` only in
  an entry (`pages.table_splits`).
- 2026-12-22: `step.out_of_memory` added. The kernel killed a build step for
  memory, where the run said only `exited with code -9`. It names the jobs
  container's limit, the step's peak and DuckDB's own limit, and suggests
  `mb sizing set MB_JOBS_MEMORY` with twice the limit, or `MB_STACK_MEMORY` when
  that pin is past the budget. The run fails with no retry.
- 2026-12-22: `step.host_out_of_memory` added. The host's out-of-memory killer
  took a build step while the jobs container stayed under its own limit. It
  names the limit and the peaks, and suggests freeing host memory or rerunning
  `mb sizing apply`, never a larger `MB_JOBS_MEMORY`. The run fails with no
  retry.
- 2026-12-22: `pages.hidden_dimension` added. A table's `rows` that name only a
  dimension marked `hidden: true` are refused: a page reads the catalog's shown
  dimensions, so such a table could not be read. Remove `hidden: true` or name
  another dimension.
- 2026-12-22: `pages.tiles_period` added. `kpi_tiles` may say `period: false`
  and read every date; `mb check` refuses `sparkline` beside it, because a
  sparkline draws the weeks of the page's period.
- 2026-12-22: `pages.table_metrics_need_draw` and `pages.table_metrics_need_dataset`
  added. A drawn table may list `metrics` (`dataset.metric`, at most 30) its script
  is told of, besides its metric columns. A table with no `draw`, or with no
  `dataset`, is refused; a metric of another dataset or one the project does not
  have is `pages.unknown_metric`, and one named twice is refused by the page's
  schema.
- 2026-12-22: `pages.column_role_needs_draw`, `pages.column_role_repeated` and
  `pages.column_role_pair` added. A drawn table's column may say what it is to
  the script (`role`: metric, own, low, high, healthy_low, healthy_high, group,
  count, small, small_reason). A role on a table with no `draw`, a role given to two columns, and
  half of a pair (low without high, healthy_low without healthy_high) are
  refused.
- 2026-12-21: `pages.export_too_many` added. One person may have 3 page
  downloads (PDF, PowerPoint or picture) queued or running at once; the api
  refuses a fourth with 429 and `retry_after` until one finishes, and
  `mb page export` answers with that code.
- 2026-12-20: `pages.table_splits`, `pages.table_change` and
  `pages.table_breakdown_unsupported` no longer refuse `draw` on a table: a
  table drawn by a script that listens with `mb.onData` keeps its own switches,
  change columns and open rows, and its script draws only the marks.
- 2026-12-19: `page.many_queries` added, a warning from `mb check` for a page
  that needs 32 to 40 queries by its count. `page.too_many_queries` now also
  counts the comparisons that row rules keep apart, a pivot's queries and a
  weekly trend's prior period.
- 2026-12-19: `metric_values.rows_unused` also notes a chosen column that a
  dataset's lists leave out, as what it is worked out from is not certain there:
  a model no one way leads to or the dataset lacks, a metric, another model's
  measure, or anything else the definition holds that is not known. It fails
  nothing.
- 2026-12-19: `pipelines.catalog_invalid` added. `mb check` refuses a
  `pipelines/<name>/catalog.json` a run cannot use in full: a wrong type, more
  than 20 labels, an unknown key or a file that is not JSON. A text over its
  length is a warning: a run shows it shortened.
- 2026-12-23: `pipelines.catalog_invalid` also refuses a `name` that is empty, over
  60 characters or another source's. `pipelines.settings_invalid` refuses a
  `copied_on` that is not a day, or that stands without `frozen`.
- 2026-12-19: `policy_tags.unplaced_dimension` added, a warning. A dimension
  carries a `policy:` tag that sits on no column.
- 2026-12-23: `policy_tags.unplaced_dimension` also warns about a dimension with
  a `#SOURCE.` reference or without a definition, when its column does not
  declare the tag.
- 2026-12-21: `lake.catalog_missing` added. A raw lake's data files are there and
  its catalog is not. Loads and builds stop, nothing is removed, and no source is
  read from its start.
- 2026-12-18: `pipelines.source_database` and `pipelines.store_moved` added. A
  pipeline may set `store: lake` in its `pipeline.yml`. `mb check` refuses a dbt
  source whose `database` is not the store its pipeline loads into, and a load
  refuses a package whose raw tables are already in the other store.
- 2026-12-18: `ops.confirmation_required` and `ops.write_required` added.
  `mb ops refresh` refuses when a run takes the place of a planned one or
  publishes over a rollback, and when this machine holds no `ops:write` grant.
- 2026-12-18: `metric_values.rows_unknown_model`, `metric_values.rows_no_key`,
  `metric_values.rows_repeat` and `metric_values.rows_unreachable` added.
  `mb check` refuses a choice of `rows` in `semantic/metric_values.yml` for a
  model no dataset holds or that has no one key, and a column whose model a row
  may find several rows of or that no active join leads to. The same holds for a
  metric's own choice, `metrics.<dataset>.<metric>.rows`. `mb metric columns`
  returns the first two.
- 2026-12-18: `metric_values.rows_two_way` added, a note from `mb check` that
  fails nothing. A chosen column comes over a two-way join, which drops a row
  that finds nothing; the list is then made again without the column.
- 2026-12-18: `metric_values.rows_unused` added, a note from `mb check` that fails
  nothing. A metric's own choice names a model none of its lists has rows of, or a
  list of the things a distinct count counts leaves a chosen column out, because
  more than one way leads there.
- 2026-12-18: `pages.table_change` also refuses `change` on a table with
  `period: false`, which reads every date and so has no period to compare.
  `pages.table_period` no longer refuses `period: false` on a table whose metrics
  have a date: the table is read without a period. It warns about such a table
  without a metric column or a `dataset` when several datasets hold its rows.
- 2026-12-18: `pages.table_breakdown_dataset`, `pages.table_breakdown_fan_out`,
  `pages.table_breakdown_same` and `pages.table_breakdown_unsupported` added for a
  table's `breakdown`. `mb check` refuses one whose metrics it cannot prove to
  split by both dimensions, one that more than one many-to-one join reaches, the
  rows' own dimension, and one beside `segments`, `actions`, `draw`, a dimension
  column or a second dataset. `pages.where_is_breakdown` also refuses a column
  limited by the `breakdown`'s own field.
- 2026-12-18: `pages.table_dataset` accepts three more forms in a table with
  several `rows` or a `change`: a value under `with_relationships` inside a
  wrapper such as `coalesce`, a balance on a calendar's last day kept with
  `keep_grains`, and a row field whose `@sql` is a `case` over its own columns.
  Its `value` is now the function, token or join that stopped the proof, where it
  was the metric's name. The `rule` still starts with `<metric> must split by
  <field> in <dataset>` and adds the reason after a colon, and the `suggestion`
  names a form that passes. `pages.table_change` also refuses a `change` on a
  calendar balance whose metric's date is not a date of that calendar.
- 2026-12-21: `pages.map_mix` added. `mb check` refuses a map's `mix` whose first
  metric does not add up (`rollup:sum`), since the mix compares shares of it.
- 2026-12-21: `pages.map_count` added. `mb check` refuses a map's `count` whose
  metric is not one of the map's metrics.
- 2026-12-18: `pages.map_heat_dataset` and `pages.map_heat_views` added.
  `mb check` refuses a map's `heat` whose fields no one dataset holds, whose
  named dataset does not hold them, or whose metric that dataset cannot answer,
  and a `heat` beside `views: [heatmap]` or a `draw` script.
- 2026-12-16: `pages.table_splits` added. `mb check` refuses a table whose
  `rows` are a list when it names a dimension or a button twice, when it has a
  `label`, `link`, `segments`, `actions` or `draw` of its own, or when a column
  is not a metric: each would belong to one of the dimensions.
- 2026-12-16: `pages.table_change` added. `mb check` refuses `change` on a
  metric without a date or on a table a script draws, and `change_min` without
  `change: percent`.
- 2026-12-16: `pages.header` added. A page's `header` stands on an entity page, not
  on a tab of one, and names only fields and metrics that its dataset can answer
  for the page's entity.
- 2026-12-16: `pages.table_period` added, a warning from `mb check` for a table
  on a page with a period filter whose rows do not follow it: no metric of its
  main dataset dates them. It names a metric to add. It refuses `period: false`
  on a table whose rows do follow the period.
- 2026-12-16: `pages.fill_layout` added. A page with `layout: fill` fills the window
  with one `custom` block, or one `map` with `places` or `draw`, so it holds no other block or section, no section
  title, no hint but the page's own, and no `width`.
- 2026-12-20: `value_descriptions.shape`, `value_descriptions.text`,
  `value_descriptions.unknown_field`, `value_descriptions.not_text`,
  `value_descriptions.two_sources`, `value_descriptions.key_collision`,
  `value_descriptions.hidden`, `value_descriptions.unquoted_key` and
  `policy_tags.value_descriptions_tagged` added for value descriptions on dbt columns and in `metric_values.yml`.
- 2026-12-16: `policy_tags.value_names_tagged` added. `mb check` refuses
  `value_names` in `semantic/metric_values.yml` over a dimension carrying a
  policy tag, since the names are sent with the page unmasked.
- 2026-12-16: `semantic.name_shared` added. `mb check` refuses an **Also called**
  name that two visible metrics share, or that is another visible metric's label
  or key, and the same for the **Aliases** of two visible fields. The finding
  lists every metric or field that has the name.
- 2026-12-16: `semantic.ai_context_unread` added, a warning. anfra accepts
  `ai_context` and nothing reads it; the warning names the description section
  for the note.
- 2026-12-16: `state_baseline_missing`, `state_baseline_unreadable` and
  `state_baseline_project_changed` added. A `state:` run refuses before it loads
  or builds when it has nothing to compare with, and prints the command that builds
  everything.
- 2026-12-15: `domains.compiled_outdated` and `build.dbt_path_outside` added. The
  jobs image keeps a restricted project's compiled models between builds, so the
  api build refuses a compile of other files than the commit's, and the jobs build
  refuses a dbt path or link that leaves `transform/`. `mb check` and `mb build`
  refuse the path before any image is built. `mb check` answered such a path with
  `project.unusable` before.
- 2026-12-15: `policy_tags.target_untagged` added, a warning. A metric a policy
  tag withholds takes targets, and the plan mart publishes them in a column
  without that tag.
- 2026-12-15: `pages.hint_too_long` and `pages.hint_needs_title` added for a
  page's `hint:`: at most 400 characters, and on a section only beside a title.
  `pages.prose_block` added. `mb check` refuses a `prose` block on a page that is
  not a guide when `conventions.yml` sets `pages: {prose_blocks: guides_only}`.
- 2026-12-15: `secrets.scope_required` added. `mb secrets status` refuses
  without a live `secrets:read` grant and names the login that gives one.
- 2026-12-15: `curation.unknown_team` added. A home belongs to a team
  `shell.yml` declares under `teams:` on a group. Use one of the names in
  `suggestion`, or declare the team. `alert_editors.unknown_team` now follows
  the same list.
- 2026-12-15: `policy_tags.new_locks_held` added. A chain that would lock columns
  readers use today stops before publish, and the served run keeps serving.
- 2026-12-15: `model_description.only_grain` added, a warning from `mb check` for a
  mart or intermediate model whose description says only what one row is.
- 2026-12-15: `pages.about_missing`, `pages.about_unknown_section`,
  `pages.about_repeated` and `pages.about_too_many` added for a page's `about:`
  rows. The first is a warning for a page that does not say what it is for,
  unless `conventions.yml` makes the section `required`, and a refusal from
  `mb page add` without the answers. The others refuse a section the template
  does not have, a project section answered twice and a fifth question.
- 2026-12-15: `policy_tags.later_run_unread` added, a warning. `mb check`
  cannot compile the SQL a later run of an incremental model builds, so it judged
  only the first build's. `policy_tags.lineage_untagged` now also reads that SQL,
  and no longer refuses a model for reading its own table.
- 2026-12-15: five `map_tiles.*` codes added, for the job that stores the
  street map. `map_tiles.places_invalid` and `map_tiles.setting_invalid`: the
  project's `places` or `MAP_TILES_MAX_BYTES` cannot be used.
  `map_tiles.too_large`: the places need more than that setting allows, and
  nothing was downloaded. `map_tiles.fetch_refused` and
  `map_tiles.archive_invalid`: the tile host gave no usable answer. The stored
  map stays as it was.
- 2026-12-15: `pages.map_places` added. `mb check` refuses a `map` block whose
  `places` name one place twice, or whose bounds are the wrong way round or
  less than 0.01 or more than 5 degrees on a side.
- 2026-12-14: `publish.served_tables` added. On a duckdb warehouse, publish
  could not write the run's marts as DuckDB tables, or the file it wrote does
  not hold exactly the marts. The last run stays served.
  `build.disk_floor` now also refuses a publish without room for those tables.
- 2026-12-14: `serving_limits_invalid` added. `serve_init` could not read
  `MB_ANFRA_MEMORY`, such as `1.5g`, or `ANFRA_SCRATCH_MAX_BYTES`, such as
  `20GiB`. Write whole MiB or GiB for the first, and bytes for the second.
- 2026-12-14: `pages.table_totals` added. `mb check` refuses a table with both
  `totals` and `segments`: a segment narrows the rows a reader sees, and the
  total would still cover every row.
- 2026-12-14: `pages.table_dataset` no longer refuses metric columns of several
  datasets. It refuses a metric whose dataset does not hold the table's rows or
  a filter the page shows, and names the missing field.
- 2026-12-22: `policy_tags.value_tones_tagged` added. `mb check` refuses
  `value_tones` in `semantic/metric_values.yml` over a dimension carrying a
  policy tag, since the tones are sent with the page unmasked.
- 2026-12-14: `policy_tags.value_order_tagged` added. `mb check` refuses a
  `value_order` in `semantic/metric_values.yml` over a dimension carrying a
  policy tag, since the order is sent with the page unmasked.
- 2026-12-14: `policy_tags.split_by_tagged` now reads
  `semantic/metric_values.yml`. It read a path no project has, so a budget
  split by a tagged dimension gave no warning. It may now show one; a warning
  does not fail `mb check`.
- 2026-12-14: `pages.where_value`, `pages.where_is_breakdown`,
  `pages.figure_label` and `pages.figure_repeated` added for a tile, trend line
  or table column limited by `where`. `pages.breakdown_not_offered` also refuses
  a `where` the metric does not offer, and `pages.column_label_empty` and
  `pages.column_label_long` also cover the label of a tile or a trend line.
- 2026-12-14: `chain_skip_load_invalid` and `chain_load_incomplete` added. The
  first: a chain's `skip_load` argument is not true or false, or the chain is a
  scheduled one, which always loads. The second: `skip_load` was asked for, but
  the last load did not finish for every source, so its rows may be half there.
- 2026-12-14: `pages.breakdown_not_offered` added. `mb check` refuses a tile
  whose `breakdown` its metric does not offer in `semantic/metric_values.yml`,
  and names the ones it does.
- 2026-12-09: `publish.lake_refused`, `lake.setting_out_of_range`,
  `lake.location_refused`, `lake.option_refused` and `rollback_before_upgrade`
  added for marts in a DuckLake on the duckdb warehouse.
- 2026-12-09: `load.disk_floor` renamed to `build.disk_floor`. The floor
  now guards every build step, not only a load, as `BUILD_DISK_FLOOR_BYTES`.
- 2026-12-10: `build.duckdb_headroom` added. `DUCKDB_HEADROOM_BYTES`, the jobs
  memory a duckdb build leaves outside DuckDB, is below 512 MiB or leaves
  DuckDB less than 512 MiB.
- 2026-12-10: `policy_tags.split_by_tagged` added, a warning. A budget's
  `split_by` names a breakdown bound to a dimension carrying a policy tag, so
  the `_split_value` column the budget publishes needs the tag too.
- 2026-12-10: `policy_tags.narrow_by_tagged` added, a warning. A record
  type's `attach.narrow_by` names a dimension carrying a policy tag, so the
  values its notes are narrowed to are masked for readers without the tag.
  The API also refuses a records read that filters on a masked narrow key,
  with `masked_field_filter`, or `masked_field_denied` for a `deny` tag.
- 2026-12-10: `run.failed` and `transform_full_refresh_invalid` added.
  `mbr run --json` refuses with the first when the run failed, was skipped or
  never started;
  the second is a `full_refresh` job argument that is not true or false.
- 2026-12-09: `apps.name_repeated`, `apps.not_https`, `apps.wildcard`,
  `apps.origin_not_bare`, `apps.redirect_invalid` and `apps.scope_not_allowed`
  added for `access/apps.yml`, a project's declared frontends.
- 2026-12-09: `pages.map_dataset` added. `mb check` refuses a `map` block no
  one dataset can answer, or whose `dataset` lacks its points' model or one
  of its metrics, and suggests the dataset that holds them all.
- 2026-12-10: `pages.statement_does_not_add_up`, `pages.statement_repeated_line`,
  `pages.statement_base` and `pages.statement_too_many_lines` added for the
  `profit_and_loss` block: a total or group whose lines do not add up to its
  sum in `metric_tree.yml`, a metric on two lines, a second base line, or more
  than 40 lines.
- 2026-12-14: `semantic.file_linked` added. `mb check` refuses a symlinked
  `.aml` file under `semantic/`, which the project image build already failed on.
- 2026-12-14: `semantic.breakdown_metric` added, a warning. The metric is
  another metric of its dataset with a filter on one field, or its name ends
  in `_by_` and a dimension; the warning names the metric and the field to
  query instead.
- 2026-12-09: `pages.pivot_dataset` and `pages.pivot_same_dimension` added for
  the `pivot` block: no single dataset holds its rows, columns and metrics, or
  its rows and columns name the same dimension.
- 2026-12-09: `pages.table_sort` added: a table's declared `sort` names none of
  its columns. `mb check` also returns `page.too_many_queries` for a page whose
  planned queries pass the page read's bound.
- 2026-12-09: `pages.subpage_orphan` added. A page in a `[name]` folder whose
  entity page is missing, such as `pages/partners/[partner]/usage.yml` with no
  `pages/partners/[partner].yml`, is refused: it would be served with no entity
  filter. `mb page add` refuses the same path.
- 2026-12-09: `pages.subpage_entity` narrowed. An entity page may now list
  sub pages, read for its entity at `/pages/partners/P-1/usage`. The code
  refuses only a sub page with an entity parameter of its own, such as
  `pages/partners/[partner]/[country].yml` or `pages/sales/overview/[order].yml`,
  and suggests the path outside the family.
- 2026-12-09: `semantic.unique_source_other_fact` added, a warning. Broken
  down by a dimension several facts share, `unique()` lists the rows of the
  fact anfra reaches first, not the fact the metric reads; the warning names
  both and the pin or `group` form that fixes it. anfra tracks the rule in
  [anfra#210](https://github.com/holistics/anfra/issues/210).
- 2026-12-09: `semantic.format_invalid` added. `mb check` refuses a metric
  `format` no renderer reads: an unclosed quote, more than 4 sections, an
  unknown bracket or status, a condition on the fourth, text section, or a
  section no value reaches.
- 2026-12-08: `brand.font_report_fallback` removed. A report's font block and a
  custom block's frame now load a project's own font files from the api's
  `/brand/fonts/`, so no role falls back to the `font` pin.
- 2026-12-08: `pipelines.settings_invalid`, `pipelines.resource_unknown`,
  `pipelines.column_conflict`, `pipelines.pseudonymize_key`,
  `pipelines.pseudonymize_value`, `load.scratch_ceiling` and `load.disk_floor`
  added for a pipeline package's `pipeline.yml` and the load job's disk limits.
- 2026-11-30: `saved.*`, `pins.*`, `question_not_found` and `questions.*` added for
  `mb saved` and `mb questions`; they are the api's own codes.
- 2026-11-29: `domains.invalid`, `domains.undeclared`, `domains.dataset_missing`,
  `domains.metric_mismatch`, `domains.restricted_exposed`, `domains.groups_stale`,
  `domains.restricted_unused` and `domains.unknown` added.
- 2026-11-29: `domains.policies_outdated` and `access.sensitivity_tag_retired`
  added; `domains.restricted_unused` removed, since a restricted domain now
  closes its datasets.
- 2026-11-29: `domains.unresolved_model`, `domains.literal_restricted_read`,
  `domains.manifest_unavailable`, `domains.misplaced` and `domains.changed`
  added. The api build refuses the first two, an undeclared node domain and a
  model's `meta` domain, as `mb check` does.
- 2026-11-29: `domains.unresolved_relation` and `access.policies_overwrite`
  added. The api build refuses `domains.policies_outdated` and
  `access.sensitivity_tag_retired`, and the api start refuses a dataset tagged
  `sensitivity:`.
- 2026-11-29: `labels.undeclared`, `labels.invalid`, `labels.misplaced`,
  `labels.unknown`, `labels.unknown_resource` and `labels.edit_unsafe` added.

- `records.number_scale` was removed. The schema reports `records.invalid` for an unsupported scale.


- 2026-11-25: `alerts.follow_up_attach` and `alerts.follow_up_status` were
  consolidated into `alerts.follow_up_type`.

- 2026-11-24: `alerts.no_expected_range` renamed to
  `alerts.expected_range_undeclared`. An outside alert needs a valid
  `metrics.<dataset.metric>.expected` entry in `semantic/metric_values.yml`.

- 2026-12-08: `check.cache_hit`, `check.cache_miss`, `check.cache_bypass`,
  `check.cache_unavailable`, `check.cache_mode`, `check.cache_release`,
  `check.cache_off`, `check.cache_stage`, `check.cache_scanner`,
  `check.cache_evidence` and `check.cache_requested` added. `mb check --all`
  in the core replays a check whose inputs are byte-identical to a green run
  and reports each check's `cache` with one of them; they are notes, not
  refusals, and the exit code ignores them. `--no-cache` runs every check.

- 2026-11-23: `check.unknown_name` added. `mb check --only` refuses unknown check names and suggests registered names.

- 2026-11-23: `check.release_only` added. `mb check --all` names each check it
  leaves out until a release (`MB_TEST_ROTATION=all`) under `left_out_by_design`;
  it is a note, not a refusal, and the exit code ignores it.

- 2026-11-22: `secrets.database_allowed_hosts` added. `mb secrets provision`
  refusals for malformed database host lists or a missing database host moved
  from `secrets.format_mismatch`, which still covers malformed host-file lines.

- 2026-11-19: `check.eval_token_cap` added. `mb agents eval` refuses without
  `MB_EVAL_TOKEN_CAP`, the tokens one agent run may spend.

- 2026-11-14: `ops.chain_pending` added. `mbr request chain` refuses while a
  chain request is pending. Development commands retain `dev.chain_running`.

- 2026-11-14: `dev.chain_running` added. `mb dev run chain` refuses while a
  chain request is pending. Wait for it to finish and retry.

- 2026-11-10: `codeowners.*` added for offline commit ownership refusals.
  Each refusal names its source location, measured value and a passing correction.

- 2026-11-10: `curation.item_replaced` added. A kept item ID is absent from
  the current home. Read the team home again and add the item by name.

- 2026-11-09: `curation.invalid_home` added. A home violates a database
  constraint. Use a nonblank heading of 1-80 characters or null and at most
  50 unique targets.

- 2026-10-26: the first listing. The palette codes moved into the same module;
  their values are unchanged.
- 2026-10-26: `usage` added. Under `--json` a usage error (an unknown option, a
  missing argument, a bad choice) is a refusal with this code; the exit code is 2.
- 2026-10-26: `filesystem.error` added. A read or write the operating system refuses is
  a refusal with this code, naming the path and the error, and not a traceback.
- 2026-10-27: `secrets.value_too_large` added. `mb secrets set` refuses a value on
  stdin over 64 KiB after the trailing line break is trimmed; `value` is the
  bytes read after trailing line breaks are trimmed, which is not the true size
  when reading stopped at the limit.
- 2026-10-27: `secrets.entry_timeout` removed. `mb secrets set` no longer opens an
  entry page; with no terminal it reads the value from stdin, as `gh secret set` does.
- 2026-10-27: `usage.unknown_help_topic` added. `mb help <topic>` with a topic that
  does not exist is a refusal with this code; its suggestion lists the topics.

`report.preview.attributes`: dataset policy reads principal attributes while previews are enabled. Set `reports: { previews: false }` in `stack.yml`, or use role-only dataset access.

Metric reading metadata refuses these forms:

| Code | Rule |
|---|---|
| semantic.ai_context_unread | A warning, not a refusal: move the note into the description, where agents and people both read it, and remove `ai_context`. |
| semantic.average_of_averages | Divide the total of the top by the total of the bottom, `safe_divide(sum(a), sum(b))`, at the level the number is read. One case meant as it is goes under `exceptions` in `conventions.yml` with its reason. |
| semantic.breakdown_metric | A warning, not a refusal: remove the metric and query the one it names by the field it names, in the page, the report or AQL. |
| semantic.file_linked | Replace the symlinked `.aml` file with a regular file. The project image follows no link. |
| semantic.format_invalid | Write a format of at most 4 sections whose brackets are one condition such as [>=2], one status of [status:better], [status:warning] or [status:worse], or a currency such as [$€], and order conditions so every section can be reached. |
| semantic.importance_required | Add importance:critical, high, medium or low, or mark a building block. The metrics.importance convention can turn off this requirement. |
| semantic.tag_count | Keep at most one importance, owner and role tag. |
| semantic.tag_value | Use an allowed importance or role value, or a lowercase owner team name. |
| semantic.section_form | Write nonempty sections once, in their documented order. |
| semantic.section_generated | Remove the section because it is generated. |
| semantic.section_aliases | Separate plain alias names with commas. |
| semantic.left_out_form | Write **Left out** as one comma-separated line in plain words, without metric links. |
| semantic.section_short_name | Write one plain name of at most 30 characters, without a comma or a link. |
| semantic.name_shared | Give each **Also called** name to one visible metric in the project, and each of the **Aliases** to one visible field. It may not be another one's label or key either. That holds for fields of the same name on two models too: keep the aliases on one of them, usually the dimension table's. Case, character width and outer spaces do not tell names apart. |
| semantic.section_comparison | Write each **Use instead** line as `- [words](/catalog/metrics/<dataset>/<metric>): what it shows`, and name each metric once. |
| semantic.section_link_unknown | Use an existing dimension or term. The finding suggests the nearest name. |
| semantic.metric_link_spelling | Write the link to a metric as `[words](/catalog/metrics/<dataset>/<metric>)`, with no title, reference, bracket in the words, line break, escape or percent sign, and not in code. The finding suggests the link to write. |
| semantic.bracket_open | A warning, not a refusal: close the bracket or leave it out. A range such as `[start, end)` is fine. |
| value_descriptions.link | A warning, not a refusal: name the metric in words. The description of a value is plain text and draws no link. |
| semantic.section_missing | A warning, not a refusal: write the listed sections of a critical or high importance metric. |
| semantic.section_wording | A warning, not a refusal: write **Question** as a question instead of "Use it to ...", say what the other metric shows in **Use instead** without "Not for" or a second link to it, and open a **Watch out** item with how the number misleads instead of "Not for:". |
| semantic.formula_other_dataset | A warning, not a refusal: name the other dataset's metric in plain words in **Formula**. A reader who may not see a linked metric loses Formula and AQL. |
| semantic.sql_not_kept | A warning, not a refusal: an AML token keeps the api from reusing compiled SQL with a date bound, so every page read compiles each query again. Compute the expression in the dbt mart, or use an allowed function. |
| semantic.moves_with_form | Write `- [words](/catalog/metrics/<dataset>/<metric>): same way`, `opposite way` or `either way`, followed by a comma and a reason. |
| semantic.moves_with_repeated | Name each metric once in a When it moves section. |
| semantic.moves_with_twice | Keep the pair on one metric because the link counts both ways. |
| semantic.raw_sql_reads_beyond_arguments | Read it in a dbt model and expose the result as a column the field reads with {{ #SOURCE.<column> }}. |
| semantic.read_it_by_unknown | Name a dimension in the metric's dataset. The finding suggests the nearest name. |
| semantic.unique_source_other_fact | A warning, not a refusal: switch off the joins of the facts listed before the metric's own with `with_relationships(relationship(..., false))`, or start the metric with its fact and `group(...)`. |
| areas.unknown_domain | Name the area file after the first part of an existing metric domain. |
| areas.unknown_metric | List existing metric keys. The finding suggests the nearest key. |
| areas.metric_domain | Give each listed metric this area's domain tag. |
- 2026-12-23: `actions.write_reads` added: an action that creates, updates or deletes
  and uses no operation that writes.
- 2026-12-24: `apps.guests_closed` added. `mb check` and `mb build` refuse
  `guests: true` on a permission of an app in a project without
  `access/anonymous.yml`: it would open the permission to anyone.
- 2026-12-24: `assistants.level_not_fitting`, `assistants.name_taken` and
  `assistants.run_not_allowed` added, for `assistants:` of an action and of an app's read,
  and two warnings, `assistants.hard_to_choose` and `assistants.sends_out`.
- 2026-12-24: `assistants.tool_unknown` added. `mb assistants can` answers it for a name
  that no action and no read of an app has.
- 2026-12-24: `actions.not_approved` added. `mb actions run` and `mb budgets set` answer it
  where the person did not approve the change in their browser, and `value` says whether it was
  `declined`, `expired` or `gone`. Nothing was changed.
- 2026-12-24: `assistants.try_failed` added. `mb assistants try` answers it for a tool that
  refused its call, and for a person whose assistant gets none of the tools.
- 2026-12-27: `semantic.left_out_form` added: a metric's **Left out** section is
  more than one line or links a metric.
- 2026-12-30: `brand.rail.logo` and `brand.rail.palette` added, for a sidebar in the
  brand's colour that the project's logo, or a light-only palette's dark roles, cannot
  carry. They are warnings where the project sets no `components.rail.style`, and the
  sidebar keeps the palette's own colours. Where it sets `brand` itself they refuse.
