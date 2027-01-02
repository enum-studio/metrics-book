"""Every code a refusal can carry, in one place. A code is stable: an agent matches
on it, so a rename or a removal is a breaking change to the commands that return
it. Each one is listed in apps/docs/src/content/docs/reference/cli/refusal-codes.md,
and a test fails when the two differ."""

from typing import Final

TRANSACTION_BUSY: Final = "transaction.busy"
PIPELINES_RESERVED_NAME: Final = "pipelines.reserved_name"
PIPELINES_SETTINGS_INVALID: Final = "pipelines.settings_invalid"
PIPELINES_CATALOG_INVALID: Final = "pipelines.catalog_invalid"
PIPELINES_SOURCE_DATABASE: Final = "pipelines.source_database"
PIPELINES_STORE_MOVED: Final = "pipelines.store_moved"
PIPELINES_RESOURCE_UNKNOWN: Final = "pipelines.resource_unknown"
PIPELINES_COLUMN_CONFLICT: Final = "pipelines.column_conflict"
PIPELINES_PSEUDONYMIZE_KEY: Final = "pipelines.pseudonymize_key"
PIPELINES_PSEUDONYMIZE_VALUE: Final = "pipelines.pseudonymize_value"
LOAD_SCRATCH_CEILING: Final = "load.scratch_ceiling"
BUILD_DISK_FLOOR: Final = "build.disk_floor"
BUILD_DUCKDB_HEADROOM: Final = "build.duckdb_headroom"
STEP_OUT_OF_MEMORY: Final = "step.out_of_memory"
STEP_HOST_OUT_OF_MEMORY: Final = "step.host_out_of_memory"
# The DuckLake lake behind the duckdb warehouse's marts
# (docs/specs/2026-12-09-ducklake-marts.md).
PUBLISH_LAKE_REFUSED: Final = "publish.lake_refused"
PUBLISH_SERVED_TABLES: Final = "publish.served_tables"
LAKE_SETTING_OUT_OF_RANGE: Final = "lake.setting_out_of_range"
LAKE_LOCATION_REFUSED: Final = "lake.location_refused"
LAKE_OPTION_REFUSED: Final = "lake.option_refused"
LAKE_CATALOG_MISSING: Final = "lake.catalog_missing"
# The copy of finished marts from a cloud warehouse into the lake
# (docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md).
COPY_OVER_LIMIT: Final = "copy.over_limit"
COPY_ROWS_DIFFER: Final = "copy.rows_differ"
COPY_PLAN_REFUSED: Final = "copy.plan_refused"
COPY_STEP_ALIVE: Final = "copy.step_alive"
COPY_FAILED: Final = "copy.failed"
COPY_REPLY_MALFORMED: Final = "copy.reply_malformed"
# copy_raw, which brings what only the cloud warehouse holds before a move to duckdb.
COPY_RAW_ARGUMENT: Final = "copy.raw_argument"
COPY_RAW_IN_USE: Final = "copy.raw_in_use"
COPY_RAW_NOTHING_SERVED: Final = "copy.raw_nothing_served"
COPY_RAW_OUTDATED: Final = "copy.raw_outdated"
COPY_RAW_STARTED_BY_HAND: Final = "copy.raw_started_by_hand"
COPY_RAW_UNKNOWN: Final = "copy.raw_unknown"
COPY_RAW_WAREHOUSE: Final = "copy.raw_warehouse"
MAP_TILES_ARCHIVE_INVALID: Final = "map_tiles.archive_invalid"
MAP_TILES_FETCH_REFUSED: Final = "map_tiles.fetch_refused"
MAP_TILES_PLACES_INVALID: Final = "map_tiles.places_invalid"
MAP_TILES_SETTING_INVALID: Final = "map_tiles.setting_invalid"
MAP_TILES_TOO_LARGE: Final = "map_tiles.too_large"
TRANSACTION_ROLLBACK_FAILED: Final = "transaction.rollback_failed"

PERF_RULES_STALE: Final = "perf_rules_stale"
PERF_RULES_INVALID: Final = "perf_rules_invalid"
WAREHOUSE_SCHEDULE_INVALID: Final = "warehouse.schedule_invalid"
WAREHOUSE_SCHEDULE_BUDGET: Final = "warehouse.schedule_budget"
WAREHOUSE_DROPS_INVALID: Final = "warehouse_drops.invalid"
WAREHOUSE_BUILD_NOT_READY: Final = "warehouse.build_not_ready"
WAREHOUSE_SWITCH: Final = "warehouse_switch"
COPY_TYPE_REFUSED: Final = "copy.type_refused"
DBT_PACKAGES_LOCKED: Final = "dbt_packages_locked"
DBT_CHILD_TIMEOUT: Final = "dbt_child_timeout"
DBT_LINT_COMPILE: Final = "dbt_lint_compile"
DBT_LINT: Final = "dbt_lint"
DBT_SEALED_TARGET: Final = "dbt_sealed_target"
MODEL_DESCRIPTION_ONLY_GRAIN: Final = "model_description.only_grain"
MODEL_FOLDER_NO_README: Final = "model_folder.no_readme"
MODEL_FOLDER_README_UNUSABLE: Final = "model_folder.readme_unusable"
DIALECT_ADAPTER_MISSING: Final = "dialect_adapter_missing"
DIALECT_TABLE_NAME: Final = "dialect_table_name"

SVG_TOO_LARGE: Final = "svg_too_large"
SVG_NOT_UTF8: Final = "svg_not_utf8"
SVG_DOCTYPE: Final = "svg_doctype"
SVG_NOT_XML: Final = "svg_not_xml"
SVG_ROOT: Final = "svg_root"
SVG_ELEMENT: Final = "svg_element"
SVG_ATTRIBUTE: Final = "svg_attribute"
SVG_EVENT_HANDLER: Final = "svg_event_handler"
SVG_EXTERNAL_REFERENCE: Final = "svg_external_reference"
SVG_STYLE_URL: Final = "svg_style_url"
LOGO_TEXT: Final = "brand.logo.text"
SVG_PI: Final = "brand.svg.processing_instruction"
SVG_VALUE: Final = "svg_value"
SVG_USE_LIMIT: Final = "svg_use_limit"
SVG_REFERENCE_CYCLE: Final = "svg_reference_cycle"
SVG_NOT_CLEAN: Final = "brand.svg.not_clean"
SVG_SIZE_UNKNOWN: Final = "svg_size_unknown"

PNG_INVALID: Final = "png_invalid"
PNG_TOO_LARGE: Final = "png_too_large"
PNG_TOO_SMALL: Final = "png_too_small"
PNG_UNSUPPORTED: Final = "png_unsupported"

IMAGE_FORMAT: Final = "image_format"
IMAGE_MISSING: Final = "image_missing"
CONTRAST: Final = "brand.contrast"
MARK_NOT_SQUARE: Final = "mark_not_square"
BRAND_ICON_WIDE_LOGO: Final = "brand.icon_wide_logo"
SOCIAL_SIZE: Final = "social_size"
ASSET_CONFLICT: Final = "asset_conflict"

NAME_LENGTH: Final = "name_length"
NAME_CONTROL: Final = "name_control_character"
FONT_UNKNOWN: Final = "font_unknown"
LOCALE_INVALID: Final = "locale_invalid"
CURRENCY_UNKNOWN: Final = "currency_unknown"
WEEK_STARTS_UNKNOWN: Final = "week_starts_unknown"
TIME_ZONE_UNKNOWN: Final = "time_zone_unknown"
SUPPORT_INVALID: Final = "support_invalid"
SIGN_IN_LINE_LENGTH: Final = "sign_in_line_length"
SIGN_IN_LINE_CONTROL: Final = "sign_in_line_control_character"
STATEMENT_FOOTER_LENGTH: Final = "statement_footer_length"
STATEMENT_FOOTER_CONTROL: Final = "statement_footer_control_character"
ACCENT_FORMAT: Final = "accent_format"

SYMLINK: Final = "brand.symlink"
OUTSIDE_PROJECT: Final = "brand.outside_project"
SOURCE_NOT_REGULAR: Final = "brand.source_not_regular"
SOURCE_UNREADABLE: Final = "brand.source_unreadable"

UNKNOWN_FIELD: Final = "unknown_field"
BAD_DOCUMENT: Final = "bad_document"
STACK_INVALID: Final = "stack_invalid"

PALETTE_CYCLE: Final = "palette.cycle"
PALETTE_UNKNOWN: Final = "palette.unknown"
PALETTE_INVALID: Final = "palette.invalid"
PALETTE_ROLE_MISSING: Final = "palette.role.missing"
PALETTE_CONTRAST_TEXT: Final = "palette.contrast.text"
PALETTE_CONTRAST_CHANGE: Final = "palette.contrast.change"
PALETTE_CONTRAST_MARK: Final = "palette.contrast.mark"
# The design kit's palette rules (Compatibility): input and grounds refuse, ink warns.
PALETTE_CONTRAST_INPUT: Final = "palette.contrast.input"
PALETTE_CONTRAST_INK: Final = "palette.contrast.ink"
PALETTE_SIDEBAR_RAIL: Final = "palette.sidebar.rail"
PALETTE_GROUNDS_ORDER: Final = "palette.grounds.order"
PALETTE_LIGHTNESS: Final = "palette.categorical.lightness"
PALETTE_CHROMA: Final = "palette.categorical.chroma"
PALETTE_SEPARATION_NORMAL: Final = "palette.categorical.separation.normal"
PALETTE_SEPARATION_PROTAN: Final = "palette.categorical.separation.protan"
PALETTE_SEPARATION_DEUTAN: Final = "palette.categorical.separation.deutan"
PALETTE_SEQUENTIAL: Final = "palette.sequential.order"
PALETTE_REPORT_MISSING: Final = "palette.report.missing"
PALETTE_REPORT_DUPLICATE: Final = "palette.report.duplicate"
PALETTE_REPORT_STALE: Final = "palette.report.stale"
PALETTE_REPORT_COLOUR: Final = "palette.report.colour"
# A report's look block (design kit, K2): a warning, never a refusal.
KIT_LOOK_MISSING: Final = "kit.look.missing"
KIT_LOOK_DUPLICATE: Final = "kit.look.duplicate"
KIT_LOOK_STALE: Final = "kit.look.stale"
KIT_LOOK_FOREIGN: Final = "kit.look.foreign"
# The kit's file checks of reports and blocks (design kit, K6): refusals.
KIT_LITERAL_SIZE: Final = "kit.literal.size"
KIT_LITERAL_SPACE: Final = "kit.literal.space"
KIT_LITERAL_RADIUS: Final = "kit.literal.radius"
KIT_LITERAL_SHADOW: Final = "kit.literal.shadow"
KIT_LITERAL_FONT: Final = "kit.literal.font"
KIT_LITERAL_WEIGHT: Final = "kit.literal.weight"
KIT_LITERAL_FOCUS: Final = "kit.literal.focus"
KIT_LITERAL_MOTION: Final = "kit.literal.motion"
KIT_CHART_STRETCHED: Final = "kit.chart.stretched"
KIT_ROLE_PROPERTY: Final = "kit.role.property"
KIT_FILE_ENCODING: Final = "kit.file.encoding"
# A report's kit block, the core's kit.css (design kit, K2): a warning too.
KIT_BLOCK_MISSING: Final = "kit.block.missing"
KIT_BLOCK_DUPLICATE: Final = "kit.block.duplicate"
KIT_BLOCK_STALE: Final = "kit.block.stale"
KIT_BLOCK_FOREIGN: Final = "kit.block.foreign"
# A kit component's variant attribute in a report that the look does not set.
KIT_VARIANT_STALE: Final = "kit.variant.stale"
# The kit render's checks (design kit, K6 layer 2), refusals from the start: they
# are not part of mb check. mb kit preview returns them.
KIT_RENDER_CONTRAST: Final = "kit.render.contrast"
KIT_RENDER_MIN_SIZE: Final = "kit.render.min_size"
KIT_RENDER_ZOOM: Final = "kit.render.zoom"
KIT_RENDER_CHART_LABEL: Final = "kit.render.chart_label"
KIT_RENDER_OVERFLOW: Final = "kit.render.overflow"
KIT_RENDER_CLIPPED: Final = "kit.render.clipped"
KIT_RENDER_TAP: Final = "kit.render.tap"
KIT_RENDER_SERIES: Final = "kit.render.series"
KIT_RENDER_ERROR: Final = "kit.render.error"
# mb kit preview could not shoot: no running dev stack, a target that is neither a
# page nor a report, or a kit_preview job that refused or failed.
KIT_PREVIEW_NO_STACK: Final = "kit.preview.no_stack"
KIT_PREVIEW_TARGET: Final = "kit.preview.target"
KIT_PREVIEW_FAILED: Final = "kit.preview.failed"
# A kit_preview run still going when the wait ran out, and a link under
# .metrics_book/state/kit-preview or in what the job wrote.
KIT_PREVIEW_PENDING: Final = "kit.preview.pending"
KIT_PREVIEW_SYMLINK: Final = "kit.preview.symlink"
# What mb shell preview found, each named as its rule in packages/parts/nav.yml.
NAV_FALLS_BACK: Final = "nav.falls_back"
NAV_ENTRY_REACHABLE: Final = "nav.every_entry_reachable"
NAV_CURRENT_MARKED: Final = "nav.current_marked"
NAV_EVERYTHING_FITS: Final = "nav.everything_fits"
NAV_READABLE: Final = "nav.readable"
# How a page or report composes kit parts (design kit, K6): refusals too.
KIT_COMPOSE_KPI_ROW: Final = "kit.compose.kpi_row"
KIT_COMPOSE_GLOW: Final = "kit.compose.glow"
KIT_COMPOSE_PRIMARY: Final = "kit.compose.primary"
BRAND_FONT_BLOCK_FACES: Final = "brand.font_block_faces"
BRAND_RESET_PART: Final = "brand.reset_part"
TEMPLATE_UNKNOWN: Final = "template.unknown"

# How the command was used (exit 2): flags that cannot go together, or a place it
# cannot run from.
USAGE: Final = "usage"
FILESYSTEM: Final = "filesystem.error"
USAGE_CONFLICT: Final = "usage.conflict"
ROOT_OPTION: Final = "usage.root_option"
UNKNOWN_HELP_TOPIC: Final = "usage.unknown_help_topic"
PROJECT_ASSIGNMENTS_RETIRED: Final = "project.assignments_retired"
PROJECT_UNUSABLE: Final = "project.unusable"
PROJECT_INPUT_TYPE: Final = "project.input_type"
PROJECT_DEFINITION_FILE: Final = "project.definition_file"
REPOSITORY_NOT_FOUND: Final = "repository.not_found"
E2E_UNAVAILABLE: Final = "check.e2e_unavailable"

# A run that was asked for properly and refused (exit 1).
ANONYMOUS_ROLE_NOT_VIEWER: Final = "anonymous_role_not_viewer"
ANONYMOUS_NEEDS_SAMPLE_DATA: Final = "anonymous_needs_sample_data"
ANONYMOUS_PAID_KEY: Final = "anonymous_paid_key"
ANONYMOUS_NOT_SAMPLE_PROJECT: Final = "anonymous_not_sample_project"
ANONYMOUS_SCHEMA: Final = "anonymous_schema"
CHECK_RUN: Final = "check.run"
CHECK_RELEASE_ONLY: Final = "check.release_only"
CHECK_DURATION_LEDGER_INVALID: Final = "check.duration_ledger_invalid"
CHECK_UNKNOWN_NAME: Final = "check.unknown_name"
CHECK_CPU_LEDGER_INVALID: Final = "check.cpu_ledger_invalid"
CHECK_CPU_LEDGER_LOW: Final = "check.cpu_ledger_low"
CHECK_DURATION_EXCEEDED: Final = "check.duration_exceeded"
CHECK_DURATION_MISSING: Final = "check.duration_missing"
CHECK_DURATION_STALE: Final = "check.duration_stale"
EVAL_TOKEN_CAP: Final = "check.eval_token_cap"
CHECK_NODE_MODULES_MISSING: Final = "check.node_modules_missing"
TEST_IMAGE_REFUSED: Final = "check.test_image"
CHECK_DEADLINE: Final = "check.deadline"
# What the result cache did for a check (checks/result_cache.py). Statuses, not
# refusals: a cache that cannot be used never fails a run.
CHECK_CACHE_HIT: Final = "check.cache_hit"
CHECK_CACHE_MISS: Final = "check.cache_miss"
CHECK_CACHE_BYPASS: Final = "check.cache_bypass"
CHECK_CACHE_UNAVAILABLE: Final = "check.cache_unavailable"
CHECK_CACHE_MODE: Final = "check.cache_mode"
CHECK_CACHE_RELEASE: Final = "check.cache_release"
CHECK_CACHE_OFF: Final = "check.cache_off"
CHECK_CACHE_STAGE: Final = "check.cache_stage"
CHECK_CACHE_SCANNER: Final = "check.cache_scanner"
CHECK_CACHE_EVIDENCE: Final = "check.cache_evidence"
CHECK_CACHE_REQUESTED: Final = "check.cache_requested"
CHECK_REQUIRED: Final = "check_required"
MONITORING_SETTING_INVALID: Final = "monitoring_setting_invalid"
MONITORING_CONFIG_STALE: Final = "monitoring_config_stale"
MONITORING_TRAEFIK_HOST: Final = "monitoring_traefik_host"
MONITORING_URL_HOST: Final = "monitoring_url_host"
FORMAT_RUN: Final = "fmt.run"
FORMAT_PATH_OUTSIDE: Final = "fmt.path_outside"
INIT_REFUSED: Final = "init.refused"
INIT_NAME: Final = "init.name_invalid"
DEV_REFUSED: Final = "dev.refused"
DEV_STACK_STOPPED: Final = "dev.stack_stopped"
DEV_CHAIN_RUNNING: Final = "dev.chain_running"
DEV_PIPELINE_UNKNOWN: Final = "dev.pipeline_unknown"
DEV_REMOTE_TARGET: Final = "dev.remote_target"
DEV_REQUEST_ID_INVALID: Final = "dev.request_id_invalid"
DEV_RUN_FAILED: Final = "dev.run_failed"
DEV_RUN_PENDING: Final = "dev.run_pending"
DEV_RUN_STATUS_INVALID: Final = "dev.run_status_invalid"
SKILLS_REFUSED: Final = "skills.refused"
SKILLS_UNKNOWN_SOURCE: Final = "skills.unknown_source"
SKILLS_AMBIGUOUS_SOURCE: Final = "skills.ambiguous_source"
SKILLS_COMMIT_NOT_REVIEWED: Final = "skills.commit_not_reviewed"
TEMPLATE_REFUSED: Final = "template.refused"
TEMPLATE_SAMPLE_NOT_INSTALLED: Final = "template.sample_not_installed"
TEMPLATE_FILLS_UNREADABLE: Final = "template.fills_unreadable"
TEMPLATE_PACKAGE_SEED_ENABLED: Final = "template.package_seed_enabled"
STAGING_CONTRACT_COLUMN_MISSING: Final = "staging_contract.column_missing"
STAGING_CONTRACT_COLUMN_EXTRA: Final = "staging_contract.column_extra"
STAGING_CONTRACT_TYPE_DIFFERS: Final = "staging_contract.type_differs"
STAGING_CONTRACT_NOT_ENFORCED: Final = "staging_contract.not_enforced"
STAGING_CONTRACT_READS_ADAPTER_DIRECTLY: Final = (
    "staging_contract.reads_adapter_directly"
)
STAGING_CONTRACT_ADAPTER_MODEL_UNUSED: Final = "staging_contract.adapter_model_unused"
STAGING_CONTRACT_SAMPLE_MIXED: Final = "staging_contract.sample_mixed"
STAGING_CONTRACT_UNFILLED: Final = "staging_contract.unfilled"
STAGING_CONTRACT_COLUMN_UNFILLED: Final = "staging_contract.column_unfilled"
TEMPLATE_DIFFERS: Final = "template.differs"
SECRETS_REFUSED: Final = "secrets.refused"
SECRETS_VALUE_ON_COMMAND_LINE: Final = "secrets.value_on_command_line"
SECRETS_UNKNOWN_NAME: Final = "secrets.unknown_name"
SECRETS_HELD_BY_HOST: Final = "secrets.held_by_host"
SECRETS_CONTAINER: Final = "secrets.container"
SECRETS_EMPTY: Final = "secrets.empty_value"
SECRETS_FORMAT: Final = "secrets.format_mismatch"
SECRETS_TOO_LARGE: Final = "secrets.value_too_large"
SECRETS_NO_CLIPBOARD: Final = "secrets.no_clipboard"
SECRETS_NOT_SET: Final = "secrets.not_set"
SECRETS_ALREADY_SET: Final = "secrets.already_set"
SECRETS_CORE_NAME: Final = "secrets.core_name"
SECRETS_NOT_GENERATED: Final = "secrets.not_generated"
SECRETS_RUN_FAILED: Final = "secrets.run_failed"
SECRETS_CHECK: Final = "secrets.check"
SECRETS_SCOPE_REQUIRED: Final = "secrets.scope_required"

REMOTE_URL: Final = "remote.url"
REMOTE_NETWORK: Final = "remote.network"
REMOTE_PROTOCOL: Final = "remote.protocol"
REMOTE_REDIRECT: Final = "remote.redirect"
REMOTE_REFUSED: Final = "remote.refused"
REMOTE_UNAUTHENTICATED: Final = "remote.unauthenticated"
REMOTE_FORBIDDEN: Final = "remote.forbidden"
REMOTE_NOT_FOUND: Final = "remote.not_found"
REMOTE_RATE_LIMITED: Final = "remote.rate_limited"
REMOTE_UNAVAILABLE: Final = "remote.unavailable"
AUTH_MISSING: Final = "auth.missing"
AUTH_CONFIG: Final = "auth.config"
AUTH_STORAGE: Final = "auth.storage"
AUTH_EXPIRED: Final = "auth.expired"
AUTH_INTERRUPTED: Final = "auth.interrupted"
AUTH_DENIED: Final = "auth.denied"
AUTH_TIMEOUT: Final = "auth.timeout"
AUTH_KEY: Final = "auth.key"
AUTH_WRITE_UNCERTAIN: Final = "auth.write_uncertain"
OPS_PENDING: Final = "ops.pending"
OPS_CHAIN_PENDING: Final = "ops.chain_pending"
OPS_CHECK: Final = "ops.check_failed"
OPS_EXTERNAL_CHECK_MISSING: Final = "ops.external_check_missing"
OPS_REQUEST_FAILED: Final = "ops.request_failed"
OPS_WRITE_UNCERTAIN: Final = "ops.write_uncertain"
OPS_EXPECT_REQUIRED: Final = "ops.expected_run_required"
OPS_CONFIRMATION_REQUIRED: Final = "ops.confirmation_required"
OPS_WRITE_REQUIRED: Final = "ops.write_required"
EXPORT_UNSEALED_GENERATION: Final = "export_unsealed_generation"
ROLLBACK_BEFORE_UPGRADE: Final = "rollback_before_upgrade"
BENCHMARK_WAREHOUSE_BILLS: Final = "benchmark_warehouse_bills"
# What a worker refuses with a reason of its own, which the api passes on.
OPS_JOB_REFUSALS: Final = (
    EXPORT_UNSEALED_GENERATION,
    ROLLBACK_BEFORE_UPGRADE,
    "policy_tags.rollback_unrecorded",
    BENCHMARK_WAREHOUSE_BILLS,
)

# Project ownership is declared at init.
INIT_CODE_OWNER: Final = "init.code_owner_invalid"

# Upgrades must preserve the project's format and managed files.
UPGRADE_VERSION_INVALID: Final = "upgrade.version_invalid"
UPGRADE_MB_VERSION_MISMATCH: Final = "upgrade.mb_version_mismatch"
UPGRADE_DOWNGRADE: Final = "upgrade.downgrade"
UPGRADE_DIRTY_TREE: Final = "upgrade.dirty_tree"
UPGRADE_FORMAT_AHEAD: Final = "upgrade.format_ahead"
UPGRADE_NO_MIGRATION: Final = "upgrade.no_migration"
UPGRADE_MIGRATION_FAILED: Final = "upgrade.migration_failed"
UPGRADE_CHANGELOG_MISSING: Final = "upgrade.changelog_missing"
UPGRADE_CHECK_FAILED: Final = "upgrade.check_failed"

# Deploy verification needs evidence for every metric and the deployed core.
VERIFY_SHA_MISMATCH: Final = "verify.sha_mismatch"
VERIFY_DOCTOR: Final = "verify.doctor"
VERIFY_HOST_CRASH_DUMPS: Final = "verify.host_crash_dumps"
VERIFY_BUDGET: Final = "verify.budget"
VERIFY_METRIC_UNANSWERED: Final = "verify.metric_unanswered"
VERIFY_NUMBER_MOVED: Final = "verify.number_moved"
VERIFY_BASELINE_UNREADABLE: Final = "verify.baseline_unreadable"
VERIFY_NOT_FIRST_DEPLOY: Final = "verify.not_first_deploy"
VERIFY_PR_BODY_UNREADABLE: Final = "verify.pr_body_unreadable"

# Builds must match the target's capabilities and the pinned core.
BUILD_CORE_VERSION_MISMATCH: Final = "build.core_version_mismatch"
BUILD_CORE_IMAGE_UNAVAILABLE: Final = "build.core_image_unavailable"
BUILD_DBT_PATH_OUTSIDE: Final = "build.dbt_path_outside"
BUILD_UNCOMMITTED_FILES: Final = "build.uncommitted_files"

# What a build in a cloud warehouse hands to the lake
# (docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md).
BUILD_SERVED_MART_MISSING: Final = "build.served_mart_missing"
COPY_MART_MISSING: Final = "copy.mart_missing"

# Host metrics installation requires a supported host and valid unit paths.
HOST_METRICS_NOT_ROOT: Final = "host_metrics.not_root"
HOST_METRICS_NOT_LINUX: Final = "host_metrics.not_linux"
HOST_METRICS_PATH_INVALID: Final = "host_metrics.path_invalid"
HOST_METRICS_PROJECT_INVALID: Final = "host_metrics.project_invalid"
HOST_METRICS_SYSTEMD_FAILED: Final = "host_metrics.systemd_failed"

# Sizing the stack needs a supported host, settings in bounds and a file of its own.
SIZING_DOCKER_UNREACHABLE: Final = "sizing.docker_unreachable"
SIZING_HOST_TOO_SMALL: Final = "sizing.host_too_small"
SIZING_STACK_BUDGET_EXCEEDS_HOST: Final = "sizing.stack_budget_exceeds_host"
SIZING_BUDGET_BELOW_MINIMUM: Final = "sizing.budget_below_minimum"
SIZING_PINS_EXCEED_BUDGET: Final = "sizing.pins_exceed_budget"
SIZING_VALUE_INVALID: Final = "sizing.value_invalid"
SIZING_SETTING_UNKNOWN: Final = "sizing.setting_unknown"
SIZING_ENV_FILE_FOREIGN: Final = "sizing.env_file_foreign"

# Provisioned passwords belong outside the project.
SECRETS_PROVISION_UNSUPPORTED: Final = "secrets.provision_unsupported"
SECRETS_DATABASE_ALLOWED_HOSTS: Final = "secrets.database_allowed_hosts"
SECRETS_PROVISION_PATH_INSIDE: Final = "secrets.provision_path_inside"
SECRETS_PROVISION_PATH_IN_GIT: Final = "secrets.provision_path_in_git"
SECRETS_BACKUP_PAIR_INCOMPLETE: Final = "secrets.backup_pair_incomplete"
SECRETS_BACKUP_KEYGEN_REQUIRED: Final = "secrets.backup_keygen_required"
SECRETS_BACKUP_PAIR_MISMATCH: Final = "secrets.backup_pair_mismatch"
SECRETS_SHARED_SPLIT: Final = "secrets.shared_split"

DATA_SOURCE_ENVIRONMENT_REFERENCE: Final = "data_source_environment_reference"
LOCAL_URI_INVALID: Final = "local_uri_invalid"
SERVING_DIRECTORY_UNSAFE: Final = "serving_directory_unsafe"
SERVING_LIMITS_INVALID: Final = "serving_limits_invalid"
SERVING_MANIFEST_UNSUPPORTED: Final = "serving_manifest_unsupported"
SERVING_RETIREMENT_UNREADABLE: Final = "serving_retirement_unreadable"
# A schedule's or a load's `sources`.
SCHEDULE_SOURCES_JOB: Final = "schedule_sources_job"
SCHEDULE_SOURCE_UNKNOWN: Final = "schedule_source_unknown"
LOAD_SOURCES_INVALID: Final = "load_sources_invalid"
# A chain or transform that builds part of the dbt project.
CHAIN_ARGUMENT_UNKNOWN: Final = "chain_argument_unknown"
CHAIN_LOAD_INCOMPLETE: Final = "chain_load_incomplete"
CHAIN_SKIP_LOAD_INVALID: Final = "chain_skip_load_invalid"
PARTIAL_BUILD_MART_UNSERVED: Final = "partial_build_mart_unserved"
PARTIAL_BUILD_SYNCED_MART_SKIPPED: Final = "partial_build_synced_mart_skipped"
PARTIAL_BUILD_UNSUPPORTED: Final = "partial_build_unsupported"
PARTIAL_BUILD_VIEW_SKIPPED: Final = "partial_build_view_skipped"
RUN_FAILED: Final = "run.failed"
STATE_BASELINE_MISSING: Final = "state_baseline_missing"
STATE_BASELINE_PROJECT_CHANGED: Final = "state_baseline_project_changed"
STATE_BASELINE_UNREADABLE: Final = "state_baseline_unreadable"
TRANSFORM_FULL_REFRESH_INVALID: Final = "transform_full_refresh_invalid"
TRANSFORM_SELECTOR_INVALID: Final = "transform_selector_invalid"

# Release automation reports tool and file failures as refusals.
RELEASE_TOOL_FAILED: Final = "release.tool_failed"
RELEASE_IO_FAILED: Final = "release.io_failed"
ACCESS_PERSON_REQUIRED: Final = "access.person_required"
ACCESS_OWNER_CANNOT_QUERY: Final = "access.owner_cannot_query"
ACCESS_ADMIN_REQUIRED: Final = "access.admin_required"
ACCESS_SCOPE_REQUIRED: Final = "access.scope_required"
LABELS_UNDECLARED: Final = "labels.undeclared"
LABELS_INVALID: Final = "labels.invalid"
LABELS_MISPLACED: Final = "labels.misplaced"
LABELS_UNKNOWN: Final = "labels.unknown"
LABELS_UNKNOWN_RESOURCE: Final = "labels.unknown_resource"
LABELS_EDIT_UNSAFE: Final = "labels.edit_unsafe"
DOMAINS_INVALID: Final = "domains.invalid"
DOMAINS_UNDECLARED: Final = "domains.undeclared"
DOMAINS_DATASET_MISSING: Final = "domains.dataset_missing"
DOMAINS_METRIC_MISMATCH: Final = "domains.metric_mismatch"
DOMAINS_RESTRICTED_EXPOSED: Final = "domains.restricted_exposed"
DOMAINS_GROUPS_STALE: Final = "domains.groups_stale"
DOMAINS_POLICIES_OUTDATED: Final = "domains.policies_outdated"
DOMAINS_UNRESOLVED_MODEL: Final = "domains.unresolved_model"
DOMAINS_LITERAL_RESTRICTED_READ: Final = "domains.literal_restricted_read"
DOMAINS_UNRESOLVED_RELATION: Final = "domains.unresolved_relation"
DOMAINS_COMPILED_OUTDATED: Final = "domains.compiled_outdated"
DOMAINS_MANIFEST_UNAVAILABLE: Final = "domains.manifest_unavailable"
DOMAINS_MISPLACED: Final = "domains.misplaced"
DOMAINS_CHANGED: Final = "domains.changed"
ACCESS_SENSITIVITY_TAG_RETIRED: Final = "access.sensitivity_tag_retired"
ACCESS_POLICIES_OVERWRITE: Final = "access.policies_overwrite"
ACCESS_POLICY_EXISTS: Final = "access.policy_exists"
ACCESS_POLICY_NAME: Final = "access.policy_name"
DOMAINS_UNKNOWN: Final = "domains.unknown"
CURATION_TARGET_UNAVAILABLE: Final = "curation.target_unavailable"
CURATION_INVALID_HOME: Final = "curation.invalid_home"
CURATION_ITEM_REPLACED: Final = "curation.item_replaced"
CURATION_UNKNOWN_TEAM: Final = "curation.unknown_team"
ACCESS_STALE_REVISION: Final = "access.stale_revision"
ACCESS_ASSIGNMENT_EXISTS: Final = "access.assignment_exists"
ACCESS_LAST_ADMIN: Final = "access.last_admin"
ACCESS_SELF_SUSPEND: Final = "access.self_suspend"
ACCESS_SENSITIVE_SELF: Final = "access.sensitive_self"
ACCESS_INVITATION_EXPIRED: Final = "access.invitation_expired"
ACCESS_TARGET_UNAVAILABLE: Final = "access.target_unavailable"
ACCESS_PAUSE_NOT_FOUND: Final = "access.pause_not_found"
ACCESS_IMPERSONATION_READ_ONLY: Final = "access.impersonation_read_only"
ACCESS_RECOVERY_LOCAL_ONLY: Final = "access.recovery_local_only"
ACCESS_PASSWORD_SIGN_IN_OFF: Final = "access.password_sign_in_off"
ACCESS_PASSWORD_NO_ASSIGNMENT: Final = "access.password_no_assignment"
ACCESS_PASSWORD_OTHER_PROVIDER: Final = "access.password_other_provider"

ACCESS_CODES: Final = (
    ACCESS_OWNER_CANNOT_QUERY,
    ACCESS_PERSON_REQUIRED,
    ACCESS_ADMIN_REQUIRED,
    ACCESS_SCOPE_REQUIRED,
    ACCESS_STALE_REVISION,
    ACCESS_ASSIGNMENT_EXISTS,
    ACCESS_LAST_ADMIN,
    ACCESS_SELF_SUSPEND,
    ACCESS_SENSITIVE_SELF,
    ACCESS_INVITATION_EXPIRED,
    ACCESS_TARGET_UNAVAILABLE,
    ACCESS_PAUSE_NOT_FOUND,
    ACCESS_IMPERSONATION_READ_ONLY,
    ACCESS_RECOVERY_LOCAL_ONLY,
    ACCESS_PASSWORD_SIGN_IN_OFF,
    ACCESS_PASSWORD_NO_ASSIGNMENT,
    ACCESS_PASSWORD_OTHER_PROVIDER,
)

CURATION_CODES: Final = (
    CURATION_TARGET_UNAVAILABLE,
    CURATION_INVALID_HOME,
    CURATION_ITEM_REPLACED,
    CURATION_UNKNOWN_TEAM,
    ACCESS_PERSON_REQUIRED,
    ACCESS_ADMIN_REQUIRED,
    ACCESS_SCOPE_REQUIRED,
    ACCESS_STALE_REVISION,
    ACCESS_TARGET_UNAVAILABLE,
)

SAVED_TARGET_UNAVAILABLE: Final = "saved.target_unavailable"
SAVED_FOLDER_UNAVAILABLE: Final = "saved.folder_unavailable"
SAVED_FOLDER_LIMIT: Final = "saved.folder_limit"
SAVED_ITEM_LIMIT: Final = "saved.item_limit"
SAVED_DEPTH: Final = "saved.depth"
SAVED_CYCLE: Final = "saved.cycle"
SAVED_NAME_TAKEN: Final = "saved.name_taken"
SAVED_RESTORE_CONFLICT: Final = "saved.restore_conflict"
SAVED_PERSON_REQUIRED: Final = "saved.person_required"
PINS_LIMIT: Final = "pins.limit"
PINS_REVISION_CONFLICT: Final = "pins.revision_conflict"
PINS_ORDER_INVALID: Final = "pins.order_invalid"
QUESTION_NOT_FOUND: Final = "question_not_found"
QUESTIONS_PERSON_REQUIRED: Final = "questions.person_required"
QUESTIONS_FORBIDDEN: Final = "questions.forbidden"
QUESTIONS_RATE_LIMITED: Final = "questions.rate_limited"
QUESTIONS_NOT_VERIFIED: Final = "questions.not_verified"
QUESTIONS_DOCS_STATE: Final = "questions.docs_state"
QUESTIONS_ALREADY_VERIFIED: Final = "questions.already_verified"
QUESTIONS_SELF_VERIFY: Final = "questions.self_verify"

SAVED_CODES: Final = (
    SAVED_TARGET_UNAVAILABLE,
    SAVED_FOLDER_UNAVAILABLE,
    SAVED_FOLDER_LIMIT,
    SAVED_ITEM_LIMIT,
    SAVED_DEPTH,
    SAVED_CYCLE,
    SAVED_NAME_TAKEN,
    SAVED_RESTORE_CONFLICT,
    SAVED_PERSON_REQUIRED,
    PINS_LIMIT,
    PINS_REVISION_CONFLICT,
    PINS_ORDER_INVALID,
    ACCESS_IMPERSONATION_READ_ONLY,
)
QUESTION_CODES: Final = (
    QUESTION_NOT_FOUND,
    QUESTIONS_PERSON_REQUIRED,
    QUESTIONS_FORBIDDEN,
    QUESTIONS_RATE_LIMITED,
    QUESTIONS_NOT_VERIFIED,
    QUESTIONS_DOCS_STATE,
    QUESTIONS_ALREADY_VERIFIED,
    QUESTIONS_SELF_VERIFY,
    ACCESS_IMPERSONATION_READ_ONLY,
)

ALERTS_NOT_TEAM_EDITOR: Final = "alerts.not_team_editor"
ALERTS_STALE_REVISION: Final = "alerts.stale_revision"
ALERTS_TEAM_LIMIT: Final = "alerts.team_limit"
ALERTS_NO_CHANGE: Final = "alerts.no_change"
ALERTS_PROJECT_ALERT: Final = "alerts.project_alert"
ALERTS_PAUSED: Final = "alerts.paused"
ALERTS_BEING_CHECKED: Final = "alerts.being_checked"
ALERTS_BEING_SENT: Final = "alerts.being_sent"
ALERTS_RESET_RECENTLY: Final = "alerts.reset_recently"
ALERTS_INVALID_PERIOD: Final = "alerts.invalid_period"
ALERT_EDITORS_NOT_MEMBER: Final = "alert_editors.not_member"
ALERT_EDITORS_UNKNOWN_TEAM: Final = "alert_editors.unknown_team"
TEAM_ALERT_CODES: Final = (
    ALERTS_NOT_TEAM_EDITOR,
    ALERTS_STALE_REVISION,
    ALERTS_TEAM_LIMIT,
    ALERTS_NO_CHANGE,
    ALERT_EDITORS_NOT_MEMBER,
    ALERT_EDITORS_UNKNOWN_TEAM,
)
# What alerts reset alone can answer.
ALERT_RESET_CODES: Final = (
    ALERTS_PROJECT_ALERT,
    ALERTS_PAUSED,
    ALERTS_BEING_CHECKED,
    ALERTS_BEING_SENT,
    ALERTS_RESET_RECENTLY,
)


REMOTE_CODES: Final = (
    REMOTE_URL,
    REMOTE_NETWORK,
    REMOTE_PROTOCOL,
    REMOTE_REDIRECT,
    REMOTE_REFUSED,
    REMOTE_UNAUTHENTICATED,
    REMOTE_FORBIDDEN,
    REMOTE_NOT_FOUND,
    REMOTE_RATE_LIMITED,
    REMOTE_UNAVAILABLE,
    AUTH_MISSING,
    AUTH_CONFIG,
    AUTH_STORAGE,
    AUTH_EXPIRED,
    AUTH_DENIED,
    AUTH_TIMEOUT,
    AUTH_KEY,
    AUTH_WRITE_UNCERTAIN,
)

SYNC_UNAVAILABLE: Final = "sync.unavailable"
SYNC_REVIEW_REQUIRED: Final = "sync.review_required"
SYNC_REVIEW_UNVERIFIED: Final = "sync.review_unverified"
SYNC_SNAPSHOT_UNAVAILABLE: Final = "sync.snapshot_unavailable"
SYNC_DEFINITION_CHANGED: Final = "sync.definition_changed"
SYNC_PACKAGE_LOCK_UNTRACKED: Final = "sync.package_lock_untracked"
SYNC_PACKAGE_CONTENTS_UNPINNED: Final = "sync.package_contents_unpinned"
SYNC_PENDING_LOAD: Final = "sync.pending_load"
SYNC_DESTINATION_ADDRESS: Final = "sync.destination_address"
SYNC_NON_IDEMPOTENT: Final = "sync.non_idempotent"
SYNC_ADAPTER_UNREGISTERED: Final = "sync.adapter_unregistered"
SYNC_LIMIT_EXCEEDED: Final = "sync.limit_exceeded"
SYNC_DELIVERY_AMBIGUOUS: Final = "sync.delivery_ambiguous"
SYNC_PREVIEW_LOCAL_ONLY: Final = "sync.preview_local_only"
SYNC_UNMASK_UNDECLARED: Final = "sync.unmask_undeclared"
SYNC_UNMASK_UNUSED: Final = "sync.unmask_unused"
SYNC_FIELD_DENIED: Final = "sync.field_denied"
SYNC_KEY_MASKED: Final = "sync.key_masked"
SYNC_MASKING_KEY_MISSING: Final = "sync.masking_key_missing"
SYNC_UNMASK_REFUSED: Final = "sync.unmask_refused"

SYNC_CONTRACT: Final = "sync.contract"
SYNC_CREDENTIALS_TOO_LARGE: Final = "sync.credentials_too_large"
SYNC_CREDENTIALS_INVALID: Final = "sync.credentials_invalid"
LANE_ARGUMENTS_INVALID: Final = "lane.arguments_invalid"
SYNC_DEADLINE: Final = "sync.deadline"
SYNC_STATE_LOST: Final = "sync.state_lost"
SYNC_STATE_INSECURE: Final = "sync.state_insecure"
SYNC_STORAGE_EXCEEDED: Final = "sync.storage_exceeded"
SYNC_BUSY: Final = "sync.busy"
SYNC_LOCK_LOST: Final = "sync.lock_lost"
SYNC_INVALID: Final = "sync.invalid"
SYNC_QUOTA_EXCEEDED: Final = "sync.quota_exceeded"
SYNC_RESULT_FAILED: Final = "sync.result_failed"
SYNC_TRANSACTION: Final = "sync.transaction"
SYNC_UNCERTAIN: Final = "sync.uncertain"

MAX_CREDENTIAL_BYTES: Final = 16384

SYNC_STARTUP_REFUSALS: Final = {
    SYNC_CREDENTIALS_TOO_LARGE: (
        "sync.credentials.bytes",
        f"At most {MAX_CREDENTIAL_BYTES} encoded credential bytes per sync worker",
        "Reduce the combined sync credentials to at most "
        f"{MAX_CREDENTIAL_BYTES} encoded bytes.",
    ),
}

SYNC_DELIVERY_REFUSALS: Final = {
    SYNC_UNAVAILABLE: (
        "sync",
        "Current visible authorization is required",
        "Inspect definitions visible to the caller and request current authorization.",
    ),
    SYNC_DEFINITION_CHANGED: (
        "binding",
        "Pending source, principal and definition must match",
        "Resolve the retained delivery before changing its binding.",
    ),
    SYNC_SNAPSHOT_UNAVAILABLE: (
        "source_run_id",
        "The source must be a successful published build from the deployed commit",
        "Wait for a publish from the deployed commit, then select that source run.",
    ),
    SYNC_PENDING_LOAD: (
        "load_ids",
        "Pending delivery requires explicit recovery",
        "Select the failed run with resume or authorized discard.",
    ),
    SYNC_DESTINATION_ADDRESS: (
        "destination.origin",
        "Only the approved public HTTPS destination is allowed",
        "Declare an approved public HTTPS host.",
    ),
    SYNC_NON_IDEMPOTENT: (
        "destination.adapter",
        "The adapter must have a reviewed replay contract",
        "Select an approved keyed upsert adapter.",
    ),
    SYNC_LIMIT_EXCEEDED: (
        "limits",
        "The complete selection and replay reserve must fit approved limits",
        "Reduce the selection or review limits within the hard caps.",
    ),
    SYNC_DELIVERY_AMBIGUOUS: (
        "delivery",
        "A remote effect may have landed",
        "Resume only under the approved replay contract.",
    ),
    SYNC_PREVIEW_LOCAL_ONLY: (
        "preview_rows",
        "Rows require an authorized trusted local preview",
        "Use zero preview rows remotely and at most 20 locally.",
    ),
    SYNC_CONTRACT: (
        "selection",
        "Every scalar, key and acknowledgement must meet the adapter contract",
        "Use supported exact scalars, unique keys and the approved response.",
    ),
    SYNC_DEADLINE: (
        "deadline",
        "Authorization and attempt deadlines must remain valid",
        "Request a new authorized attempt within the declared deadline.",
    ),
    SYNC_STATE_LOST: (
        "load_ids",
        "Unresolved recorded packages must remain available",
        "Have a person review a fresh full upsert before recreating lost state.",
    ),
    SYNC_STATE_INSECURE: (
        "state",
        "State requires private ownership, permissions and regular unlinked files",
        "Restore the private uid-1003 state root and safe ancestors.",
    ),
    SYNC_STORAGE_EXCEEDED: (
        "storage",
        "Private storage must fit the approved byte and entry bounds",
        "Resolve retained work or review the bounded storage limit.",
    ),
    SYNC_BUSY: (
        "sync",
        "Only one operation may hold the sync lock",
        "Wait for the current operation to finish and retry explicitly.",
    ),
    SYNC_LOCK_LOST: (
        "sync",
        "The sync worker must retain its run locks until delivery stops",
        "Wait for worker recovery, then resume the failed run with new authorization.",
    ),
    SYNC_INVALID: (
        "parameters",
        "Operation metadata must satisfy the database contract",
        "Correct the named operation parameters.",
    ),
    SYNC_QUOTA_EXCEEDED: (
        "limits",
        "Requests and bytes must fit current database quotas",
        "Reduce the selection or wait for the declared quota window.",
    ),
    SYNC_RESULT_FAILED: (
        "result",
        "Every attempted send needs an insert-only audit result",
        "Inspect the failed run and reconcile possible remote effects before resume.",
    ),
    SYNC_TRANSACTION: (
        "connection",
        "Grant and result operations require autocommit",
        "Use dedicated autocommit consumer and result-writer connections.",
    ),
    SYNC_UNCERTAIN: (
        "authorization",
        "An uncertain consumption must never be blindly replayed",
        "Inspect existing run facts and resume with new authorization.",
    ),
    SYNC_MASKING_KEY_MISSING: (
        "SYNC_MASKING_KEY",
        "A keyed mask in a sync needs the sync's own masking key",
        "Ask a person to run `mb secrets set SYNC_MASKING_KEY` "
        "or `mb secrets provision`, then rerun the sync.",
    ),
    # Policy tag refusals of the API's decision (spec decision 5). The value is
    # the tag; the field names where in syncs.yml it applies.
    SYNC_UNMASK_REFUSED: (
        "unmask",
        "A tag under unmask is sent in the clear only when Cerbos lets the "
        "sync's account unmask it",
        "Grant the sync's service account policy_tag unmask for the tag in "
        "access/policies, or remove the tag from unmask so it is sent masked.",
    ),
    SYNC_FIELD_DENIED: (
        "columns",
        "A column whose tag denies it, or whose tag's mask cannot apply to it, "
        "is sent only when the sync unmasks that tag",
        "Remove the column from the sync, or add the tag to unmask and grant "
        "the sync's account policy_tag unmask.",
    ),
    # POLICY_TAGS_LINEAGE_UNTAGGED, defined below with the policy tag codes.
    "policy_tags.lineage_untagged": (
        "columns",
        "A column whose lineage reaches a tagged column carries the tag too or "
        "declassifies it; the catalog sync found a column the sync reads that "
        "does not, so the sync sends nothing until the project declares it",
        "Run mb check in the project, apply the tag it names with mb tags apply "
        "<tag> <upstream column> --downstream, and deploy the change.",
    ),
    SYNC_KEY_MASKED: (
        "primary_key",
        "A primary key column is sent only in the clear: the destination upserts on it",
        "Add the key's tag to unmask and grant the sync's account policy_tag "
        "unmask, or choose a primary key no policy tag masks.",
    ),
}

SHARED: Final = (
    TRANSACTION_BUSY,
    TRANSACTION_ROLLBACK_FAILED,
    USAGE,
    FILESYSTEM,
    USAGE_CONFLICT,
    ROOT_OPTION,
    PROJECT_UNUSABLE,
    PROJECT_INPUT_TYPE,
    PROJECT_DEFINITION_FILE,
    PROJECT_ASSIGNMENTS_RETIRED,
    REPOSITORY_NOT_FOUND,
)

CODEOWNERS_HOST: Final = "codeowners.host"
CODEOWNERS_GIT: Final = "codeowners.git"
CODEOWNERS_ENCODING: Final = "codeowners.encoding"
CODEOWNERS_SYNTAX: Final = "codeowners.syntax"
CODEOWNERS_OWNER: Final = "codeowners.owner"
CODEOWNERS_PATTERN: Final = "codeowners.pattern"
CODEOWNERS_PATH: Final = "codeowners.path"
CODEOWNERS_UNSAFE: Final = "codeowners.unsafe"
CODEOWNERS_SIZE: Final = "codeowners.size"
CODEOWNERS_MISSING: Final = "codeowners.missing"
CODEOWNERS_COVERAGE: Final = "codeowners.coverage"
CODEOWNERS_SHADOWED: Final = "codeowners.shadowed"
CODEOWNERS_PARSE: Final = (
    CODEOWNERS_ENCODING,
    CODEOWNERS_SYNTAX,
    CODEOWNERS_OWNER,
    CODEOWNERS_PATTERN,
    CODEOWNERS_SIZE,
)

PYTHON_PACKAGES_INPUT_MISSING: Final = "python_packages.input_missing"
PYTHON_PACKAGES_UV_MISSING: Final = "python_packages.uv_missing"
PYTHON_PACKAGES_COMPILE_FAILED: Final = "python_packages.compile_failed"
PYTHON_PACKAGES_ARCHITECTURE_DIFFERS: Final = "python_packages.architecture_differs"
PYTHON_PACKAGES_INVALID_REQUIREMENT: Final = "python_packages.invalid_requirement"
PYTHON_PACKAGES_HASH_REQUIRED: Final = "python_packages.hash_required"
PYTHON_PACKAGES_CORE_VERSION: Final = "python_packages.core_version"
PYTHON_PACKAGES_UNREADABLE: Final = "python_packages.unreadable"
PYTHON_PACKAGES_LOCAL_VERSION: Final = "python_packages.local_version"
REPORT_PREVIEW_ATTRIBUTES: Final = "report.preview.attributes"
REPORT_UNKNOWN_ACTION: Final = "report.unknown_action"
REPORT_UNKNOWN_PAGE: Final = "report.unknown_page"
REPORT_UNKNOWN_RECORD_TYPE: Final = "report.unknown_record_type"

MARTS_NOT_FOUND: Final = "marts.not_found"
MARTS_OUT_NOT_EMPTY: Final = "marts.out_not_empty"
MARTS_BUILD_FAILED: Final = "marts.build_failed"
MARTS_DATE_UNORDERED: Final = "marts.date_unordered"
MARTS_DIFFER: Final = "marts.differ"
MARTS_UNREADABLE: Final = "marts.unreadable"
MARTS_PATH_GLOB: Final = "marts.path_glob"
MARTS_UNKNOWN_COLUMN: Final = "marts.unknown_column"
MARTS_EXTENSION_UNPINNED: Final = "marts.extension_unpinned"
CONVENTIONS_INVALID: Final = "conventions.invalid"
CONVENTIONS_UNKNOWN: Final = "conventions.unknown"
CONVENTIONS_FIXED: Final = "conventions.fixed"
CONVENTIONS_CONFLICT: Final = "conventions.conflict"
CONVENTIONS_FACT_PREFIX_UNKNOWN: Final = "conventions.fact_prefix_unknown"
CONVENTIONS_STALE: Final = "conventions.stale"
CONVENTIONS_EXCEPTION_UNUSED: Final = "conventions.exception_unused"
CONVENTIONS_EXCEPTION_INVALID: Final = "conventions.exception_invalid"
CONVENTIONS_REQUIRED_SECTION_OFF: Final = "conventions.required_section_off"

BRAND_MODES: Final = "brand.modes"
BRAND_DEFAULT_MODE: Final = "brand.default_mode"
BRAND_DEFAULT_MODE_ONE_MODE: Final = "brand.default_mode_one_mode"
BRAND_FONT_TWICE: Final = "brand.font_twice"
BRAND_FONT_FAMILY: Final = "brand.font_family"
BRAND_FONT_FILES: Final = "brand.font_files"
BRAND_FONT_NOT_FONT: Final = "brand.font_not_font"
BRAND_FONT_NAME: Final = "brand.font_name"
BRAND_FONT_NO_REGULAR: Final = "brand.font_no_regular"
BRAND_FONT_TOO_LARGE: Final = "brand.font_too_large"
BRAND_FONT_TOO_MANY: Final = "brand.font_too_many"
BRAND_LABELS: Final = "brand.labels"
BRAND_TRACKING: Final = "brand.tracking"
BRAND_RADIUS: Final = "brand.radius"
BRAND_SHADOW: Final = "brand.shadow"
BRAND_DENSITY: Final = "brand.density"
BRAND_MATERIAL: Final = "brand.material"
BRAND_MATERIAL_OPAQUE: Final = "brand.material.opaque"
# The sidebar in the brand's colour: refused where the project asks for it, a warning
# where it is the default.
BRAND_RAIL_LOGO: Final = "brand.rail.logo"
BRAND_RAIL_PALETTE: Final = "brand.rail.palette"
BRAND_COMPONENT: Final = "brand.component"
BRAND_LOOK_KEY: Final = "brand.look_key"
BRAND_SIGN_IN_IMAGE_MISSING: Final = "brand.sign_in_image_missing"
BRAND_SIGN_IN_IMAGE_TYPE: Final = "brand.sign_in_image_type"
BRAND_SIGN_IN_IMAGE_TOO_LARGE: Final = "brand.sign_in_image_too_large"
BRAND_SIGN_IN_IMAGE_TOO_SMALL: Final = "brand.sign_in_image_too_small"
BRAND_SIGN_IN_VIDEO_MISSING: Final = "brand.sign_in_video_missing"
BRAND_SIGN_IN_VIDEO_TYPE: Final = "brand.sign_in_video_type"
BRAND_SIGN_IN_VIDEO_TOO_LARGE: Final = "brand.sign_in_video_too_large"
BRAND_SIGN_IN_VIDEO_TOO_LONG: Final = "brand.sign_in_video_too_long"
BRAND_SIGN_IN_VIDEO_AUDIO: Final = "brand.sign_in_video_audio"
BRAND_SIGN_IN_VIDEO_WITHOUT_IMAGE: Final = "brand.sign_in_video_without_image"
BRAND_MEDIA_METADATA: Final = "brand.media_metadata"

ACTIONS_APP_UNLISTED: Final = "actions.app_unlisted"
ACTIONS_ASSIGNED_MINIMUM: Final = "actions.assigned_minimum"
ACTIONS_ASSISTANT_DOOR: Final = "actions.assistant_door"
ACTIONS_BATCH_UNLIMITED: Final = "actions.batch_unlimited"
ACTIONS_CERBOS_UNAVAILABLE: Final = "actions.cerbos_unavailable"
ACTIONS_DECIDE_ON_MISSING: Final = "actions.decide_on_missing"
ACTIONS_DECIDE_ON_UNUSED: Final = "actions.decide_on_unused"
ACTIONS_DELETE_UNCONFIRMED: Final = "actions.delete_unconfirmed"
ACTIONS_ENTITY_MISMATCH: Final = "actions.entity_mismatch"
ACTIONS_EVERYONE_CLOSED: Final = "actions.everyone_closed"
ACTIONS_EVERYONE_INVALID: Final = "actions.everyone_invalid"
ACTIONS_EVERYONE_TOTAL: Final = "actions.everyone_total"
ACTIONS_FROM_ROW_FILLED: Final = "actions.from_row_filled"
ACTIONS_FROM_ROW_TAGGED: Final = "actions.from_row_tagged"
ACTIONS_UNMASK_IN_APP: Final = "actions.unmask_in_app"
ACTIONS_FIELD_DUPLICATE: Final = "actions.field_duplicate"
ACTIONS_FIELD_BOUND: Final = "actions.field_bound"
ACTIONS_FIELD_LIMITS: Final = "actions.field_limits"
ACTIONS_FIELD_UNKNOWN: Final = "actions.field_unknown"
ACTIONS_FIELD_WIDER: Final = "actions.field_wider"
ACTIONS_HANDLER_CALL_UNDECLARED: Final = "actions.handler_call_undeclared"
ACTIONS_HANDLER_IMPORT: Final = "actions.handler_import"
ACTIONS_HANDLER_INVALID: Final = "actions.handler_invalid"
ACTIONS_HANDLER_MISSING: Final = "actions.handler_missing"
ACTIONS_HANDLER_RESUME_INVALID: Final = "actions.handler_resume_invalid"
ACTIONS_HANDLER_STEP_UNDECLARED: Final = "actions.handler_step_undeclared"
ACTIONS_HANDLER_WAIT_UNDECLARED: Final = "actions.handler_wait_undeclared"
ACTIONS_HANDLER_UNTESTED: Final = "actions.handler_untested"
ACTIONS_INVALID: Final = "actions.invalid"
ACTIONS_LABEL_LONG: Final = "actions.label_long"
ACTIONS_NO_BUTTON: Final = "actions.no_button"
ACTIONS_OWNERS_NOT_OWNED: Final = "actions.owners_not_owned"
ACTIONS_POLICY_INVALID: Final = "actions.policy_invalid"
ACTIONS_POLICY_MISSING: Final = "actions.policy_missing"
ACTIONS_POLICY_PLACEHOLDER: Final = "actions.policy_placeholder"
ACTIONS_READ_WRITES: Final = "actions.read_writes"
ACTIONS_ROW_NAMES_DIFFER: Final = "actions.row_names_differ"
ACTIONS_ROW_UNNAMED: Final = "actions.row_unnamed"
ACTIONS_SECRET_UNDECLARED: Final = "actions.secret_undeclared"
ACTIONS_TEST_FAILED: Final = "actions.test_failed"
ACTIONS_TEST_INVALID: Final = "actions.test_invalid"
ACTIONS_TEST_MISSING: Final = "actions.test_missing"
ACTIONS_TEST_NOT_RUN: Final = "actions.test_not_run"
ACTIONS_TOTAL_INVALID: Final = "actions.total_invalid"
ACTIONS_TOTAL_RESTARTS: Final = "actions.total_restarts"
ACTIONS_UNIT_EDITABLE: Final = "actions.unit_editable"
ACTIONS_UNIT_MISSING: Final = "actions.unit_missing"
ACTIONS_OPTIONS_FROM_INVALID: Final = "actions.options_from_invalid"
ACTIONS_OPTIONS_FROM_TAGGED: Final = "actions.options_from_tagged"
ACTIONS_LIST_INVALID: Final = "actions.list_invalid"
ACTIONS_ROW_OF_INVALID: Final = "actions.row_of_invalid"
ACTIONS_ROW_OF_TAGGED: Final = "actions.row_of_tagged"
ACTIONS_UNIT_UNKNOWN: Final = "actions.unit_unknown"
ACTIONS_UNKNOWN: Final = "actions.unknown"
ACTIONS_UNKNOWN_APP: Final = "actions.unknown_app"
ACTIONS_UNKNOWN_CONNECTION: Final = "actions.unknown_connection"
ACTIONS_UNKNOWN_DIMENSION: Final = "actions.unknown_dimension"
ACTIONS_UNKNOWN_OPERATION: Final = "actions.unknown_operation"
ACTIONS_UNKNOWN_POLICY_TAG: Final = "actions.unknown_policy_tag"
ACTIONS_UNKNOWN_RECORD_TYPE: Final = "actions.unknown_record_type"
ACTIONS_UNSCOPED: Final = "actions.unscoped"
ACTIONS_VALUE_MISSING: Final = "actions.value_missing"
ACTIONS_WITHIN_UNKNOWN: Final = "actions.within_unknown"
ACTIONS_WRITE_READS: Final = "actions.write_reads"
SCENARIOS_FAILED: Final = "scenarios.failed"
SCENARIOS_MISSING: Final = "scenarios.missing"
SCENARIOS_UNKNOWN_NAME: Final = "scenarios.unknown_name"
SCENARIOS_VALUE_MISSING: Final = "scenarios.value_missing"
SCENARIOS_WRONG_REASON: Final = "scenarios.wrong_reason"
ALERTS_CHANNEL_CLOSED: Final = "alerts.channel_closed"
ALERTS_CHANNEL_POLICY_TAG: Final = "alerts.channel_policy_tag"
ALERTS_CHANNEL_ROW_RULE: Final = "alerts.channel_row_rule"
ALERTS_CHANNEL_TWICE: Final = "alerts.channel_twice"
ALERTS_CHANNEL_UNLISTED: Final = "alerts.channel_unlisted"
ALERTS_DIMENSION_OTHER_DATASET: Final = "alerts.dimension_other_dataset"
ALERTS_EXPECTED_RANGE_UNDECLARED: Final = "alerts.expected_range_undeclared"
ALERTS_FOLLOW_UP_POLICY: Final = "alerts.follow_up_policy"
ALERTS_FOLLOW_UP_TYPE: Final = "alerts.follow_up_type"
ALERTS_HIDDEN_METRIC: Final = "alerts.hidden_metric"
ALERTS_INVALID: Final = "alerts.invalid"
ALERTS_UNKNOWN_DIMENSION: Final = "alerts.unknown_dimension"
ALERTS_UNKNOWN_METRIC: Final = "alerts.unknown_metric"
ALERTS_UNKNOWN_RECORD_TYPE: Final = "alerts.unknown_record_type"
CONNECTIONS_AUTH_INCOMPLETE: Final = "connections.auth_incomplete"
CONNECTIONS_AUTH_INVALID: Final = "connections.auth_invalid"
CONNECTIONS_AUTH_UNKNOWN: Final = "connections.auth_unknown"
CONNECTIONS_HEADER_INVALID: Final = "connections.header_invalid"
CONNECTIONS_INVALID: Final = "connections.invalid"
CONNECTIONS_KEY_IN_ADDRESS: Final = "connections.key_in_address"
CONNECTIONS_KIND_UNSUPPORTED: Final = "connections.kind_unsupported"
CONNECTIONS_OPERATION_DUPLICATE: Final = "connections.operation_duplicate"
CONNECTIONS_ORIGIN_INVALID: Final = "connections.origin_invalid"
CONNECTIONS_PATH_FIELD_UNKNOWN: Final = "connections.path_field_unknown"
CONNECTIONS_PATH_INVALID: Final = "connections.path_invalid"
CONNECTIONS_SECRETS_INVALID: Final = "connections.secrets_invalid"
CONNECTIONS_SECRET_NAME_INVALID: Final = "connections.secret_name_invalid"
CONNECTIONS_SECRET_UNDECLARED: Final = "connections.secret_undeclared"
CONNECTIONS_TEST_FAILED: Final = "connections.test_failed"
CONNECTIONS_TEST_INVALID: Final = "connections.test_invalid"
CONNECTIONS_TEST_MISSING: Final = "connections.test_missing"
CONNECTIONS_TOKEN_URL_UNSAFE: Final = "connections.token_url_unsafe"
CONNECTIONS_UNKNOWN: Final = "connections.unknown"
RECORDS_FIELD_DUPLICATE: Final = "records.field_duplicate"
RECORDS_FIELD_BOUND: Final = "records.field_bound"
RECORDS_FIELD_LIMITS: Final = "records.field_limits"
RECORDS_INVALID: Final = "records.invalid"
RECORDS_DROP_REQUIRED: Final = "records.drop_required"
RECORDS_KEY_NOT_UNIQUE: Final = "records.key_not_unique"
RECORDS_KEY_OTHER_MODEL: Final = "records.key_other_model"
RECORDS_UNKNOWN_DIMENSION: Final = "records.unknown_dimension"
RECORDS_UNKNOWN_METRIC: Final = "records.unknown_metric"
RECORDS_METRICS_ANY: Final = "records.metrics_any"
BUDGETS_NO_OWNER_TAG: Final = "budgets.no_owner_tag"
BUDGETS_OWNER_TAG_UNLISTED: Final = "budgets.owner_tag_unlisted"
BUDGETS_NO_PLAN_METRIC: Final = "budgets.no_plan_metric"
BUDGETS_NOT_ADDITIVE: Final = "budgets.not_additive"
BUDGETS_METRIC_UNLISTED: Final = "budgets.metric_unlisted"
BUDGETS_SEVERAL_OWNER_TAGS: Final = "budgets.several_owner_tags"
BUDGETS_OWNER_CANNOT_RUN: Final = "budgets.owner_cannot_run"
BUDGETS_OWNER_TAG_INVALID: Final = "budgets.owner_tag_invalid"
ALERTS_POLICIES_OUTDATED: Final = "alerts.policies_outdated"
BUDGETS_POLICIES_OUTDATED: Final = "budgets.policies_outdated"

BLOCKS_UNKNOWN_SCRIPT: Final = "blocks.unknown_script"
BLOCKS_UNUSED_SCRIPT: Final = "blocks.unused_script"
BLOCKS_TOO_LARGE: Final = "blocks.too_large"
BLOCKS_INTEGRITY_MISSING: Final = "blocks.integrity_missing"
BLOCKS_UNKNOWN_DATASET: Final = "blocks.unknown_dataset"
BLOCKS_SETTING_VALUE: Final = "blocks.setting_value"
BLOCKS_UNKNOWN_FIELD: Final = "blocks.unknown_field"
BLOCKS_INVALID_FILE: Final = "blocks.invalid_file"
BLOCKS_INVALID_ENCODING: Final = "blocks.invalid_encoding"
BLOCKS_DRAW_UNSUPPORTED: Final = "blocks.draw_unsupported"

PAGES_UNKNOWN_METRIC: Final = "pages.unknown_metric"
PAGES_UNKNOWN_DIMENSION: Final = "pages.unknown_dimension"
PAGES_HIDDEN_DIMENSION: Final = "pages.hidden_dimension"
PAGES_APP_ACTION: Final = "pages.app_action"
PAGES_ACTION_NEEDS_ROW: Final = "pages.action_needs_row"
PAGES_APP_OPEN: Final = "pages.app_open"
PAGES_UNKNOWN_PAGE: Final = "pages.unknown_page"
PAGES_LINK_SPELLING: Final = "pages.link_spelling"
PAGES_UNKNOWN_FILTER: Final = "pages.unknown_filter"
PAGES_FILTER_CONFLICT: Final = "pages.filter_conflict"
PAGES_FILTER_REPEATED: Final = "pages.filter_repeated"
PAGES_UNKNOWN_BLOCK: Final = "pages.unknown_block"
PAGES_UNKNOWN_RECORD_TYPE: Final = "pages.unknown_record_type"
PAGES_UNKNOWN_ACTION: Final = "pages.unknown_action"
PAGES_UNKNOWN_ALERT_RULE: Final = "pages.unknown_alert_rule"
PAGES_UNKNOWN_AREA: Final = "pages.unknown_area"
PAGES_ENTITY_PARAMETER: Final = "pages.entity_parameter"
PAGES_LINK_PARAMETER: Final = "pages.link_parameter"
PAGES_LINK_SELF: Final = "pages.link_self"
PAGES_LINK_DRAW: Final = "pages.link_draw"
PAGES_LINK_PERIOD_MISSING: Final = "pages.link_period_missing"
PAGES_LINK_PERIOD_DIFFERS: Final = "pages.link_period_differs"
PAGES_LINK_FILTER_MISSING: Final = "pages.link_filter_missing"
PAGES_LINK_FIELD_REPEATED: Final = "pages.link_field_repeated"
PAGES_LINK_NEEDED_ONE: Final = "pages.link_needed_one"
PAGES_LINK_NEEDED_OPEN: Final = "pages.link_needed_open"
PAGES_CLICK_FILTER_UNKNOWN: Final = "pages.click_filter_unknown"
PAGES_CLICK_FILTER_DIMENSION: Final = "pages.click_filter_dimension"
PAGES_CLICK_FILTER_WITH_LINK: Final = "pages.click_filter_with_link"
PAGES_BLOCK_EXPORT_OFF: Final = "pages.block_export_off"
PAGES_NOTICE_VALUE: Final = "pages.notice_value"
PAGES_TABLE_DATASET: Final = "pages.table_dataset"
PAGES_TABLE_PERIOD: Final = "pages.table_period"
PAGES_RECORD_KEY: Final = "pages.record_key"
PAGES_FILTER_UNREACHED: Final = "pages.filter_unreached"
PAGES_ROWS_UNREACHED: Final = "pages.rows_unreached"
PAGES_IGNORES_UNUSED: Final = "pages.ignores_unused"
PAGES_TILES_PERIOD: Final = "pages.tiles_period"
PAGES_BREAKDOWN_NOT_OFFERED: Final = "pages.breakdown_not_offered"
PAGES_WHERE_VALUE: Final = "pages.where_value"
PAGES_WHERE_IS_BREAKDOWN: Final = "pages.where_is_breakdown"
PAGES_FIGURE_REPEATED: Final = "pages.figure_repeated"
PAGES_FIGURE_LABEL: Final = "pages.figure_label"
PAGES_WATERFALL_DATE: Final = "pages.waterfall_date"
PAGES_WATERFALL_BALANCE: Final = "pages.waterfall_balance"
PAGES_MAP_DATASET: Final = "pages.map_dataset"
PAGES_MAP_PLACES: Final = "pages.map_places"
PAGES_MAP_HEAT_DATASET: Final = "pages.map_heat_dataset"
PAGES_MAP_HEAT_VIEWS: Final = "pages.map_heat_views"
PAGES_MAP_COUNT: Final = "pages.map_count"
PAGES_MAP_MIX: Final = "pages.map_mix"
PAGES_PIVOT_DATASET: Final = "pages.pivot_dataset"
PAGES_PIVOT_SAME_DIMENSION: Final = "pages.pivot_same_dimension"
PAGES_TABLE_BREAKDOWN_DATASET: Final = "pages.table_breakdown_dataset"
PAGES_TABLE_BREAKDOWN_FAN_OUT: Final = "pages.table_breakdown_fan_out"
PAGES_TABLE_BREAKDOWN_SAME: Final = "pages.table_breakdown_same"
PAGES_TABLE_BREAKDOWN_UNSUPPORTED: Final = "pages.table_breakdown_unsupported"
PAGES_TABLE_CHANGE: Final = "pages.table_change"
PAGES_TABLE_SORT: Final = "pages.table_sort"
PAGES_TABLE_SPLITS: Final = "pages.table_splits"
PAGES_TABLE_TOTALS: Final = "pages.table_totals"
PAGES_COLUMN_ROLE_NEEDS_DRAW: Final = "pages.column_role_needs_draw"
PAGES_COLUMN_ROLE_REPEATED: Final = "pages.column_role_repeated"
PAGES_COLUMN_ROLE_PAIR: Final = "pages.column_role_pair"
PAGES_TABLE_METRICS_NEED_DRAW: Final = "pages.table_metrics_need_draw"
PAGES_TABLE_METRICS_NEED_DATASET: Final = "pages.table_metrics_need_dataset"
PAGES_COLUMN_LABEL_EMPTY: Final = "pages.column_label_empty"
PAGES_COLUMN_LABEL_LONG: Final = "pages.column_label_long"
PAGES_HINT_TOO_LONG: Final = "pages.hint_too_long"
PAGES_HINT_NEEDS_TITLE: Final = "pages.hint_needs_title"
PAGES_PROSE_BLOCK: Final = "pages.prose_block"
PAGES_STATEMENT_FACT: Final = "pages.statement_fact"
PAGES_EXISTS: Final = "pages.exists"
PAGES_ABOUT_MISSING: Final = "pages.about_missing"
PAGES_ABOUT_UNKNOWN_SECTION: Final = "pages.about_unknown_section"
PAGES_ABOUT_REPEATED: Final = "pages.about_repeated"
PAGES_ABOUT_TOO_MANY: Final = "pages.about_too_many"
PAGES_ABOUT_OPENS_NOT_OFFERED: Final = "pages.about_opens_not_offered"
PAGES_BLOCK_QUESTION_STALE: Final = "pages.block_question_stale"
PAGES_BLOCK_QUESTIONS_NOT_COMPARED: Final = "pages.block_questions_not_compared"
PAGES_BLOCK_ABOUT_MISSING: Final = "pages.block_about_missing"
PAGES_BLOCK_QUESTION_REPEATED: Final = "pages.block_question_repeated"
PAGES_BLOCK_TITLE_REPEATED: Final = "pages.block_title_repeated"
PAGES_BLOCK_TITLE_MISSING: Final = "pages.block_title_missing"
PAGES_SUBPAGE_MISSING: Final = "pages.subpage_missing"
PAGES_SUBPAGE_UNLISTED: Final = "pages.subpage_unlisted"
PAGES_SUBPAGE_NESTED: Final = "pages.subpage_nested"
PAGES_SUBPAGE_ENTITY: Final = "pages.subpage_entity"
PAGES_SUBPAGE_ORPHAN: Final = "pages.subpage_orphan"
PAGES_SUBPAGE_IN_SHELL: Final = "pages.subpage_in_shell"
PAGES_UNKNOWN_ICON: Final = "pages.unknown_icon"
# Folders in a menu group of shell.yml.
PAGES_FOLDER_EMPTY: Final = "pages.folder_empty"
PAGES_FOLDER_NESTED: Final = "pages.folder_nested"
PAGES_FOLDER_REPEATED: Final = "pages.folder_repeated"
PAGES_FOLDER_IN_BOOK: Final = "pages.folder_in_book"
# Refused in a group with a folder, a note in one without.
PAGES_LISTED_TWICE: Final = "pages.listed_twice"
PAGES_BOOK_TOO_LONG: Final = "pages.book_too_long"
PAGES_FILL_LAYOUT: Final = "pages.fill_layout"
# A note, never a failure: the layout gives a block too little room for a part.
PAGES_BLOCK_PART_DROPPED: Final = "pages.block_part_dropped"
# A note of mb page preview --width, never a refusal.
PAGES_TOP_BAND_OVER: Final = "pages.top_band_over"
# Page layouts (docs/specs/2026-12-18-page-layouts.md, L6).
LAYOUTS_UNKNOWN: Final = "layouts.unknown"
LAYOUTS_NAME: Final = "layouts.name"
LAYOUTS_PART_UNKNOWN: Final = "layouts.part_unknown"
LAYOUTS_PART_MISSING: Final = "layouts.part_missing"
LAYOUTS_PART_TWICE: Final = "layouts.part_twice"
LAYOUTS_OPTION: Final = "layouts.option"
LAYOUTS_STICKY_TWICE: Final = "layouts.sticky_twice"
LAYOUTS_EXTENDS: Final = "layouts.extends"
LAYOUTS_COLUMN_UNKNOWN: Final = "layouts.column_unknown"
LAYOUTS_SPAN: Final = "layouts.span"
LAYOUTS_GROUP_CONFLICT: Final = "layouts.group_conflict"
LAYOUTS_TOP_BAR: Final = "layouts.top_bar"
LAYOUTS_LIMIT: Final = "layouts.limit"
LAYOUTS_EXISTS: Final = "layouts.exists"
# The project stylesheet, styles.css (the same spec, L3).
STYLES_FILE: Final = "styles.file"
STYLES_TOO_LARGE: Final = "styles.too_large"
STYLES_SYNTAX: Final = "styles.syntax"
STYLES_IMPORT: Final = "styles.import"
STYLES_MEDIA: Final = "styles.media"
STYLES_IMPORTANT: Final = "styles.important"
STYLES_MATH: Final = "styles.math"
STYLES_HIDES: Final = "styles.hides"
STYLES_PROPERTY: Final = "styles.property"
STYLES_VALUE: Final = "styles.value"
STYLES_SELECTOR: Final = "styles.selector"
STYLES_CONTRAST: Final = "styles.contrast"
STYLES_CLASS_UNKNOWN: Final = "styles.class_unknown"
# Two notes, never a failure.
STYLES_CLASS_UNUSED: Final = "styles.class_unused"
STYLES_OVERRIDES_KIT: Final = "styles.overrides_kit"
PAGES_HEADER: Final = "pages.header"
PAGES_APPLIES_WHEN: Final = "pages.applies_when"
PAGES_AREA_TOO_LONG: Final = "pages.area_too_long"
PAGES_BOOK_GROUP_REPEATED: Final = "pages.book_group_repeated"
PAGES_RESERVED_PATH: Final = "pages.reserved_path"
PAGES_APP_GUIDE_TOO_LONG: Final = "pages.app_guide_too_long"
PAGES_BRIDGE_NEEDS_SUM: Final = "pages.bridge_needs_sum"
PAGES_DRIVERS_NEEDS_PRODUCT: Final = "pages.drivers_needs_product"
PAGES_STATEMENT_DOES_NOT_ADD_UP: Final = "pages.statement_does_not_add_up"
PAGES_STATEMENT_REPEATED_LINE: Final = "pages.statement_repeated_line"
PAGES_STATEMENT_BASE: Final = "pages.statement_base"
PAGES_STATEMENT_TOO_MANY_LINES: Final = "pages.statement_too_many_lines"
SHELL_UNKNOWN_DEFAULT: Final = "shell.unknown_default"
SHELL_HOME_METRIC_UNKNOWN: Final = "shell.home_metric_unknown"
SHELL_HOME_METRIC_REPEATED: Final = "shell.home_metric_repeated"
SHELL_HOME_METRICS_TOO_MANY: Final = "shell.home_metrics_too_many"
SHELL_HOME_TEAM_UNKNOWN: Final = "shell.home_team_unknown"
SHELL_HOME_TEAM_REPEATED: Final = "shell.home_team_repeated"
SHELL_SECTION_UNKNOWN: Final = "shell.section_unknown"
SHELL_PART_UNKNOWN: Final = "shell.part_unknown"
SHELL_SETTING_UNKNOWN: Final = "shell.setting_unknown"
SHELL_PART_CHOICE: Final = "shell.part_choice"
SHELL_SCREEN_AUDIENCE: Final = "shell.screen_audience"
SHELL_SCREEN_OFF: Final = "shell.screen_off"
SHELL_TEMPLATE_MISSING: Final = "shell.template_missing"
SHELL_TEMPLATE_UNSAFE: Final = "shell.template_unsafe"
SHELL_TEMPLATE_LITERAL: Final = "shell.template_literal"
SHELL_TEMPLATE_CLASS: Final = "shell.template_class"
SHELL_TEMPLATE_BEHIND: Final = "shell.template_behind"
SHELL_TEMPLATE_EXISTS: Final = "shell.template_exists"
SHELL_TEMPLATE_NAME: Final = "shell.template_name"
SHELL_SECTIONS_WITHOUT_UI: Final = "shell.sections_without_ui"
SHELL_LINK_KIND_UNKNOWN: Final = "shell.link_kind_unknown"
SHELL_LINK_PLACEHOLDER: Final = "shell.link_placeholder"
SHELL_LINK_NOT_HTTPS: Final = "shell.link_not_https"
SHELL_GUIDE_NOT_GUIDE: Final = "shell.guide_not_guide"
SHELL_GUIDE_UNKNOWN: Final = "shell.guide_unknown"
SHELL_GUIDE_REPLACED_TWICE: Final = "shell.guide_replaced_twice"
SHELL_GUIDE_REPLACED_CHANGED: Final = "shell.guide_replaced_changed"
SHELL_GUIDE_LISTED_TWICE: Final = "shell.guide_listed_twice"
SHELL_GUIDE_SECTION_UNKNOWN: Final = "shell.guide_section_unknown"
APPS_NAME_REPEATED: Final = "apps.name_repeated"
APPS_NOT_HTTPS: Final = "apps.not_https"
APPS_WILDCARD: Final = "apps.wildcard"
APPS_ORIGIN_NOT_BARE: Final = "apps.origin_not_bare"
APPS_REDIRECT_INVALID: Final = "apps.redirect_invalid"
APPS_SCOPE_NOT_ALLOWED: Final = "apps.scope_not_allowed"
# apps/<name>.yml, an app with its own backend; the ones above are access/apps.yml's.
APPS_CONTRACT_NEWER: Final = "apps.contract_newer"
APPS_EXISTS: Final = "apps.exists"
APPS_FEED_TYPE_CHANGED: Final = "apps.feed_type_changed"
APPS_FEED_UNTAGGED_PERSONAL: Final = "apps.feed_untagged_personal"
APPS_FRAME_ANCESTORS: Final = "apps.frame_ancestors"
APPS_GUESTS_CLOSED: Final = "apps.guests_closed"
APPS_INVALID: Final = "apps.invalid"
APPS_MANIFEST_DIFFERS: Final = "apps.manifest_differs"
APPS_MANIFEST_INVALID: Final = "apps.manifest_invalid"
APPS_MASKED_FILTER: Final = "apps.masked_filter"
APPS_NAME_TAKEN: Final = "apps.name_taken"
APPS_NOT_ANSWERING: Final = "apps.not_answering"
APPS_NOT_FOUND: Final = "apps.not_found"
APPS_OPEN_NOT_ENTITY_KEY: Final = "apps.open_not_entity_key"
APPS_ORIGIN_INVALID: Final = "apps.origin_invalid"
APPS_ORIGIN_NOT_HTTPS: Final = "apps.origin_not_https"
APPS_ORIGIN_SHARED: Final = "apps.origin_shared"
APPS_OWNER_MISSING: Final = "apps.owner_missing"
APPS_OWNER_UNREVIEWED: Final = "apps.owner_unreviewed"
APPS_PERMISSION_UNHELD: Final = "apps.permission_unheld"
APPS_POLICIES_OUTDATED: Final = "apps.policies_outdated"
APPS_POLICY_INVALID: Final = "apps.policy_invalid"
APPS_POLICY_UNTESTED: Final = "apps.policy_untested"
# mb apps preview: no browser to take the pictures with, no app on this machine to
# take them of, nobody who holds the role, and a shell that drew no frame.
APPS_PREVIEW_NOT_INSTALLED: Final = "apps.preview_not_installed"
APPS_PREVIEW_NO_ADDRESS: Final = "apps.preview_no_address"
APPS_PREVIEW_NOT_LOCAL: Final = "apps.preview_not_local"
APPS_PREVIEW_NO_HOLDER: Final = "apps.preview_no_holder"
APPS_PREVIEW_NO_FRAME: Final = "apps.preview_no_frame"
# A font the app's page asked for did not load there.
APPS_PREVIEW_FONT_MISSING: Final = "apps.preview_font_missing"
APPS_SCREEN_UNREACHABLE: Final = "apps.screen_unreachable"
APPS_SECRET_MISSING: Final = "apps.secret_missing"
APPS_SENSITIVE_FOR_EVERYONE: Final = "apps.sensitive_for_everyone"
APPS_SERVICE_ACCOUNT_SHARED: Final = "apps.service_account_shared"
APPS_STARTER_FOLDER: Final = "apps.starter_folder"
APPS_TOKEN_ACCEPTED: Final = "apps.token_accepted"
# mb apps try: an app or a stack that is not on this machine, no local key, an
# answer that is not the one expected.
APPS_TRY_NOT_LOCAL: Final = "apps.try_not_local"
APPS_TRY_NO_KEY: Final = "apps.try_no_key"
APPS_TRY_UNEXPECTED: Final = "apps.try_unexpected"
APPS_UNKNOWN_ACTION: Final = "apps.unknown_action"
APPS_UNKNOWN_APP: Final = "apps.unknown_app"
APPS_UNKNOWN_COLUMN: Final = "apps.unknown_column"
APPS_UNKNOWN_DIMENSION: Final = "apps.unknown_dimension"
APPS_UNKNOWN_METRIC: Final = "apps.unknown_metric"
APPS_UNKNOWN_PAGE: Final = "apps.unknown_page"
APPS_UNKNOWN_PERMISSION: Final = "apps.unknown_permission"
APPS_UNKNOWN_POLICY: Final = "apps.unknown_policy"
APPS_UNKNOWN_POLICY_TAG: Final = "apps.unknown_policy_tag"
APPS_UNKNOWN_RECORD_TYPE: Final = "apps.unknown_record_type"
APPS_UNKNOWN_ROLE: Final = "apps.unknown_role"
APPS_UNKNOWN_SCREEN: Final = "apps.unknown_screen"
APPS_UNKNOWN_SERVICE_ACCOUNT: Final = "apps.unknown_service_account"
APPS_WRITE_WITHOUT_MARK: Final = "apps.write_without_mark"
# A table column or a tile's figure an app answers live, in a page file.
APPS_UNKNOWN_PART: Final = "apps.unknown_part"
APPS_PROVIDES_KEY: Final = "apps.provides_key"
APPS_LIVE_NOT_SERVED: Final = "apps.live_not_served"
APPS_LIVE_ORDER: Final = "apps.live_order"
APPS_LIVE_REPEATED: Final = "apps.live_repeated"
APPS_LIVE_SORT: Final = "apps.live_sort"
APPS_LIVE_NO_METRIC: Final = "apps.live_no_metric"
# A view of an app as a block on a page.
APPS_UNKNOWN_VIEW: Final = "apps.unknown_view"
APPS_VIEW_ENTITY: Final = "apps.view_entity"
APPS_VIEW_KEY: Final = "apps.view_key"
APPS_VIEW_LIMIT: Final = "apps.view_limit"
APPS_VIEW_TAKES: Final = "apps.view_takes"
APPS_UNKNOWN_OPEN: Final = "apps.unknown_open"
# access/policies/assistant.yaml, the ceiling on what a person's assistant may do.
ASSISTANTS_ALLOW_WITHOUT_EFFECT: Final = "assistants.allow_without_effect"
ASSISTANTS_CLIENT_UNPROVEN: Final = "assistants.client_unproven"
ASSISTANTS_DENY_BY_ROLE: Final = "assistants.deny_by_role"
ASSISTANTS_HARD_TO_CHOOSE: Final = "assistants.hard_to_choose"
ASSISTANTS_LEVEL_NOT_FITTING: Final = "assistants.level_not_fitting"
ASSISTANTS_METRIC_BY_NAME: Final = "assistants.metric_by_name"
ASSISTANTS_NAME_TAKEN: Final = "assistants.name_taken"
ASSISTANTS_NEVER_ASKED: Final = "assistants.never_asked"
ASSISTANTS_POLICIES_OUTDATED: Final = "assistants.policies_outdated"
ASSISTANTS_RUN_NOT_ALLOWED: Final = "assistants.run_not_allowed"
ASSISTANTS_SENDS_OUT: Final = "assistants.sends_out"
ASSISTANTS_TOOL_UNKNOWN: Final = "assistants.tool_unknown"
ASSISTANTS_TRY_FAILED: Final = "assistants.try_failed"
APPS_OPEN_ENTITY: Final = "apps.open_entity"
APPS_OPEN_KEY: Final = "apps.open_key"
APPS_OPEN_CONFLICT: Final = "apps.open_conflict"

ACTION_NOT_FOUND: Final = "action_not_found"
ACTIONS_BATCH_DUPLICATE: Final = "actions.batch_duplicate"
ACTIONS_BATCH_SIZE: Final = "actions.batch_size"
ACTIONS_CONFIRM_REQUIRED: Final = "actions.confirm_required"
ACTIONS_FIELD_RESERVED: Final = "actions.field_reserved"
ACTIONS_FIELD_REQUIRED: Final = "actions.field_required"
ACTIONS_CHOICE_NOT_FETCHED: Final = "actions.choice_not_fetched"
ACTIONS_ROW_UNKNOWN: Final = "actions.row_unknown"
ACTIONS_PRESS_ID_REQUIRED: Final = "actions.press_id_required"
ACTIONS_PRESS_REUSED: Final = "actions.press_reused"
ACTIONS_NOT_APPROVED: Final = "actions.not_approved"
ACTIONS_NOT_CONTINUED: Final = "actions.not_continued"
ACTIONS_OUTCOME_UNKNOWN: Final = "actions.outcome_unknown"
ACTIONS_REFUSED: Final = "actions.refused"
ACTIONS_PAUSED: Final = "actions.paused"
ACTIONS_KEY_HELD: Final = "actions.key_held"
ACTIONS_OUTSIDE_WITHIN: Final = "actions.outside_within"
ACTIONS_ROW_CHANGED: Final = "actions.row_changed"
ACTIONS_ROW_HELD: Final = "actions.row_held"
ACTIONS_ROW_TOO_LARGE: Final = "actions.row_too_large"
ACTIONS_ROW_UNCONFIRMED: Final = "actions.row_unconfirmed"
ACTIONS_ROW_UNSENDABLE: Final = "actions.row_unsendable"
ACTIONS_UNCONFIRMED: Final = "actions.unconfirmed"
ACTIONS_CONNECTION_NOT_YET: Final = "actions.connection_not_yet"
RECORDS_FIELD_UNKNOWN: Final = "records.field_unknown"
RECORDS_FIELD_REQUIRED: Final = "records.field_required"
RECORDS_FIELD_TYPE: Final = "records.field_type"
RECORDS_FIELD_TOO_LONG: Final = "records.field_too_long"
RECORDS_FIELD_OUT_OF_RANGE: Final = "records.field_out_of_range"
RECORDS_FIELD_SCALE: Final = "records.field_scale"
RECORDS_DECLARATION_NARROWED: Final = "records.declaration_narrowed"
RECORDS_PUBLISH_INVARIANT: Final = "records.publish_invariant"
RECORDS_CHOICE_UNKNOWN: Final = "records.choice_unknown"
RECORDS_CHOICE_COUNT: Final = "records.choice_count"
RECORDS_CHOICE_REPEATED: Final = "records.choice_repeated"
RECORDS_PERSON_UNKNOWN: Final = "records.person_unknown"
RECORDS_TYPE_RETIRED: Final = "records.type_retired"
RECORDS_TYPE_UNKNOWN: Final = "records.type_unknown"
RECORDS_TARGET_INVALID: Final = "records.target_invalid"
RECORDS_RECORD_UNKNOWN: Final = "records.record_unknown"
RECORDS_EDIT_OWN: Final = "records.edit_own"
RECORDS_EDIT_NONE: Final = "records.edit_none"
RECORDS_FOLLOW_UP_ACTION_REQUIRED: Final = "records.follow_up_action_required"
RECORDS_PERIOD_TAKEN: Final = "records.period_taken"
RECORDS_PERIOD_OVERLAPS: Final = "records.period_overlaps"
RECORDS_PERIOD_CLOSED: Final = "records.period_closed"
RECORDS_PERIOD_CLOSED_HAS_TARGET: Final = "records.period_closed_has_target"
RECORDS_DAYS_INCOMPLETE: Final = "records.days_incomplete"
RECORDS_REPLACE_UNCOVERED: Final = "records.replace_uncovered"

RECORDS_SPLIT_AND_TOTAL: Final = "records.split_and_total"
RECORDS_SPLIT_CONFLICT: Final = "records.split_conflict"
RECORDS_SPLIT_VALUE_CASE: Final = "records.split_value_case"
RECORDS_METRIC_QUALIFIED: Final = "records.metric_qualified"
RECORDS_FILTER_FORM: Final = "records.filter_form"
RECORDS_FILTER_NOT_CHOICE: Final = "records.filter_not_choice"
RECORDS_FILTER_VALUE: Final = "records.filter_value"
RECORDS_FIND_PERIOD_TYPE: Final = "records.find_period_type"
RECORDS_FIND_NEEDS_METRIC: Final = "records.find_needs_metric"
RECORDS_CURSOR_INVALID: Final = "records.cursor_invalid"

ACTIONS_CODES: Final = (
    ACTIONS_BATCH_DUPLICATE,
    ACTIONS_BATCH_SIZE,
    ACTIONS_CHOICE_NOT_FETCHED,
    ACTIONS_ROW_UNKNOWN,
    ACTION_NOT_FOUND,
    ACTIONS_FIELD_UNKNOWN,
    ACTIONS_FIELD_REQUIRED,
    ACTIONS_CONNECTION_NOT_YET,
    ACTIONS_PRESS_ID_REQUIRED,
    ACTIONS_PRESS_REUSED,
    ACTIONS_NOT_APPROVED,
    ACTIONS_NOT_CONTINUED,
    ACTIONS_OUTCOME_UNKNOWN,
    ACTIONS_OUTSIDE_WITHIN,
    ACTIONS_PAUSED,
    ACTIONS_KEY_HELD,
    ACTIONS_ROW_CHANGED,
    ACTIONS_ROW_HELD,
    ACTIONS_ROW_TOO_LARGE,
    ACTIONS_ROW_UNCONFIRMED,
    ACTIONS_ROW_UNSENDABLE,
    ACTIONS_UNCONFIRMED,
    RECORDS_FIELD_UNKNOWN,
    RECORDS_FIELD_REQUIRED,
    RECORDS_FIELD_TYPE,
    RECORDS_FIELD_TOO_LONG,
    RECORDS_FIELD_OUT_OF_RANGE,
    RECORDS_FIELD_SCALE,
    RECORDS_CHOICE_UNKNOWN,
    RECORDS_CHOICE_COUNT,
    RECORDS_CHOICE_REPEATED,
    RECORDS_PERSON_UNKNOWN,
    RECORDS_TYPE_RETIRED,
    RECORDS_TYPE_UNKNOWN,
    RECORDS_TARGET_INVALID,
    RECORDS_RECORD_UNKNOWN,
    RECORDS_EDIT_OWN,
    RECORDS_EDIT_NONE,
    RECORDS_FOLLOW_UP_ACTION_REQUIRED,
    RECORDS_PERIOD_TAKEN,
    RECORDS_SPLIT_AND_TOTAL,
    RECORDS_SPLIT_CONFLICT,
    RECORDS_SPLIT_VALUE_CASE,
    RECORDS_METRIC_QUALIFIED,
    RECORDS_FILTER_FORM,
    RECORDS_FILTER_NOT_CHOICE,
    RECORDS_FILTER_VALUE,
    RECORDS_FIND_PERIOD_TYPE,
    RECORDS_FIND_NEEDS_METRIC,
    RECORDS_CURSOR_INVALID,
    RECORDS_PERIOD_OVERLAPS,
    RECORDS_DAYS_INCOMPLETE,
    RECORDS_REPLACE_UNCOVERED,
    RECORDS_PERIOD_CLOSED,
    RECORDS_PERIOD_CLOSED_HAS_TARGET,
)
SEMANTIC_IMPORTANCE_REQUIRED: Final = "semantic.importance_required"
SEMANTIC_TAG_COUNT: Final = "semantic.tag_count"
SEMANTIC_TAG_VALUE: Final = "semantic.tag_value"
SEMANTIC_SECTION_FORM: Final = "semantic.section_form"
SEMANTIC_SECTION_GENERATED: Final = "semantic.section_generated"
SEMANTIC_SECTION_ALIASES: Final = "semantic.section_aliases"
SEMANTIC_SECTION_SHORT_NAME: Final = "semantic.section_short_name"
SEMANTIC_NAME_SHARED: Final = "semantic.name_shared"
SEMANTIC_SECTION_COMPARISON: Final = "semantic.section_comparison"
SEMANTIC_LEFT_OUT_FORM: Final = "semantic.left_out_form"
SEMANTIC_SECTION_LINK_UNKNOWN: Final = "semantic.section_link_unknown"
SEMANTIC_METRIC_LINK_SPELLING: Final = "semantic.metric_link_spelling"
SEMANTIC_BRACKET_OPEN: Final = "semantic.bracket_open"
SEMANTIC_SECTION_MISSING: Final = "semantic.section_missing"
SEMANTIC_SECTION_WORDING: Final = "semantic.section_wording"
SEMANTIC_FORMULA_OTHER_DATASET: Final = "semantic.formula_other_dataset"
SEMANTIC_FILE_LINKED: Final = "semantic.file_linked"
SEMANTIC_BREAKDOWN_METRIC: Final = "semantic.breakdown_metric"
SEMANTIC_AVERAGE_OF_AVERAGES: Final = "semantic.average_of_averages"
SEMANTIC_AI_CONTEXT_UNREAD: Final = "semantic.ai_context_unread"
SEMANTIC_SQL_NOT_KEPT: Final = "semantic.sql_not_kept"
SEMANTIC_MOVES_WITH_FORM: Final = "semantic.moves_with_form"
SEMANTIC_MOVES_WITH_TWICE: Final = "semantic.moves_with_twice"
SEMANTIC_MOVES_WITH_REPEATED: Final = "semantic.moves_with_repeated"
SEMANTIC_READ_IT_BY_UNKNOWN: Final = "semantic.read_it_by_unknown"
SEMANTIC_FORMAT_INVALID: Final = "semantic.format_invalid"
SEMANTIC_UNIQUE_SOURCE_OTHER_FACT: Final = "semantic.unique_source_other_fact"
SEMANTIC_RAW_SQL_READS_BEYOND_ARGUMENTS: Final = (
    "semantic.raw_sql_reads_beyond_arguments"
)
AREAS_UNKNOWN_DOMAIN: Final = "areas.unknown_domain"
AREAS_UNKNOWN_METRIC: Final = "areas.unknown_metric"
AREAS_METRIC_DOMAIN: Final = "areas.metric_domain"

PAGES_EXPORT_NOT_YET: Final = "pages.export_not_yet"
PAGES_EXPORT_OFF: Final = "pages.export_off"
PAGES_EXPORT_TOO_MANY: Final = "pages.export_too_many"
# What the api refuses of a page's export: `mb page export` answers with its code.
PAGES_EXPORT_CODES: Final = (
    PAGES_EXPORT_NOT_YET,
    PAGES_EXPORT_OFF,
    PAGES_EXPORT_TOO_MANY,
)
PAGE_TOO_MANY_QUERIES: Final = "page.too_many_queries"
PAGE_MANY_QUERIES: Final = "page.many_queries"

# The columns metric_values.yml chooses for a list of rows: mb check and
# mb metric columns.
METRIC_VALUES_ROWS_UNKNOWN_MODEL: Final = "metric_values.rows_unknown_model"
METRIC_VALUES_ROWS_NO_KEY: Final = "metric_values.rows_no_key"
METRIC_VALUES_ROWS_REPEAT: Final = "metric_values.rows_repeat"
METRIC_VALUES_ROWS_UNREACHABLE: Final = "metric_values.rows_unreachable"
METRIC_VALUES_ROWS_TWO_WAY: Final = "metric_values.rows_two_way"
METRIC_VALUES_ROWS_UNUSED: Final = "metric_values.rows_unused"

NOTIFICATIONS_SECRET_MISSING: Final = "notifications.secret_missing"

# Column policy tags: mb check's policy_tags check and mb tags.
POLICY_TAGS_INVALID: Final = "policy_tags.invalid"
POLICY_TAGS_FIELD_MISSING: Final = "policy_tags.field_missing"
POLICY_TAGS_FIELD_INVALID: Final = "policy_tags.field_invalid"
POLICY_TAGS_UNDECLARED: Final = "policy_tags.undeclared"
POLICY_TAGS_MASK_TYPE: Final = "policy_tags.mask_type"
POLICY_TAGS_DECLASSIFY_REASON: Final = "policy_tags.declassify_reason"
POLICY_TAGS_DECLASSIFY_NOT_INHERITED: Final = "policy_tags.declassify_not_inherited"
POLICY_TAGS_DECLASSIFY_UNCHANGED: Final = "policy_tags.declassify_unchanged"
POLICY_TAGS_DECLASSIFIED: Final = "policy_tags.declassified"
POLICY_TAGS_NARROW_BY_TAGGED: Final = "policy_tags.narrow_by_tagged"
POLICY_TAGS_SPLIT_BY_TAGGED: Final = "policy_tags.split_by_tagged"
POLICY_TAGS_UNPLACED_DIMENSION: Final = "policy_tags.unplaced_dimension"
POLICY_TAGS_TARGET_UNTAGGED: Final = "policy_tags.target_untagged"
POLICY_TAGS_LATER_RUN_UNREAD: Final = "policy_tags.later_run_unread"
POLICY_TAGS_VALUE_NAMES_TAGGED: Final = "policy_tags.value_names_tagged"
POLICY_TAGS_ENTITY_KEY_TAGGED: Final = "policy_tags.entity_key_tagged"
ENTITY_KEYS_UNKNOWN_FIELD: Final = "entity_keys.unknown_field"
ENTITY_KEYS_UNKNOWN_PAGE: Final = "entity_keys.unknown_page"
ENTITY_KEYS_WORKED_OUT: Final = "entity_keys.worked_out"
ENTITY_KEYS_UNTESTED: Final = "entity_keys.untested"
VALUE_DESCRIPTIONS_SHAPE: Final = "value_descriptions.shape"
VALUE_DESCRIPTIONS_TEXT: Final = "value_descriptions.text"
VALUE_DESCRIPTIONS_LINK: Final = "value_descriptions.link"
VALUE_DESCRIPTIONS_UNKNOWN_FIELD: Final = "value_descriptions.unknown_field"
VALUE_DESCRIPTIONS_NOT_TEXT: Final = "value_descriptions.not_text"
VALUE_DESCRIPTIONS_TWO_SOURCES: Final = "value_descriptions.two_sources"
VALUE_DESCRIPTIONS_KEY_COLLISION: Final = "value_descriptions.key_collision"
VALUE_DESCRIPTIONS_HIDDEN: Final = "value_descriptions.hidden"
VALUE_DESCRIPTIONS_UNQUOTED_KEY: Final = "value_descriptions.unquoted_key"
POLICY_TAGS_VALUE_ORDER_TAGGED: Final = "policy_tags.value_order_tagged"
POLICY_TAGS_VALUE_TONES_TAGGED: Final = "policy_tags.value_tones_tagged"
POLICY_TAGS_VALUE_DESCRIPTIONS_TAGGED: Final = "policy_tags.value_descriptions_tagged"
POLICY_TAGS_UPSTREAM_UNTAGGED: Final = "policy_tags.upstream_untagged"
POLICY_TAGS_LINEAGE_UNTAGGED: Final = "policy_tags.lineage_untagged"
POLICY_TAGS_SOURCE_COLUMN_UNDECLARED: Final = "policy_tags.source_column_undeclared"
POLICY_TAGS_COLUMN_UNKNOWN: Final = "policy_tags.column_unknown"
POLICY_TAGS_EDIT_REFUSED: Final = "policy_tags.edit_refused"
POLICY_TAGS_PACKAGE_HOOK: Final = "policy_tags.package_hook"
POLICY_TAGS_QUERY_NAME_CAPITAL: Final = "policy_tags.query_name_capital"
POLICY_TAGS_NEW_LOCKS_HELD: Final = "policy_tags.new_locks_held"
POLICY_TAGS_ROLLBACK_UNRECORDED: Final = "policy_tags.rollback_unrecorded"

GOALS_INVALID: Final = "goals.invalid"
GOALS_YEAR_INVALID: Final = "goals.year_invalid"
GOALS_INVALID_TEAM: Final = "goals.invalid_team"
GOALS_UNKNOWN_TEAM: Final = "goals.unknown_team"
GOALS_NOT_CONNECTED: Final = "goals.not_connected"
GOALS_SHOWN_TWICE: Final = "goals.shown_twice"
GOALS_NOT_IN_TREE: Final = "goals.not_in_tree"
GOALS_UNKNOWN_METRIC: Final = "goals.unknown_metric"
GOALS_NO_TARGET: Final = "goals.no_target"
GOALS_TWO_TARGETS: Final = "goals.two_targets"
GOALS_LEVEL_ON_BUDGET: Final = "goals.level_on_budget"
GOALS_NOT_ADDITIVE: Final = "goals.not_additive"
GOALS_TARGET_NOT_SHOWN: Final = "goals.target_not_shown"
GOALS_NO_DIRECTION: Final = "goals.no_direction"
GOALS_STATUS_THRESHOLDS: Final = "goals.status_thresholds"
GOALS_INVALID_CHANGE: Final = "goals.invalid_change"
GOALS_TARGET_GAP: Final = "goals.target_gap"
GOALS_SPLIT_SORT: Final = "goals.split_sort"
BUDGETS_SPLIT_NOT_A_DIMENSION: Final = "budgets.split_not_a_dimension"
BUDGETS_SPLIT_UNLISTED: Final = "budgets.split_unlisted"
BUDGETS_SPLIT_NOT_IN_PLAN: Final = "budgets.split_not_in_plan"
BUDGETS_SPLIT_BINDING_CONFLICT: Final = "budgets.split_binding_conflict"

# The quality score (docs/specs/2026-11-30-quality-score.md). The four gap codes
# name the dimension a missing point belongs to in `mb quality`.
QUALITY_MANIFEST_UNAVAILABLE: Final = "quality.manifest_unavailable"
QUALITY_RESPONSE_INVALID: Final = "quality.response_invalid"
QUALITY_QUESTIONS_NOT_LOCAL: Final = "quality.questions_not_local"
QUALITY_QUESTIONS_NOT_ALL_SERVED: Final = "quality.questions_not_all_served"
QUALITY_DOCUMENTATION_MISSING: Final = "quality.documentation_missing"
QUALITY_OWNERSHIP_MISSING: Final = "quality.ownership_missing"
QUALITY_TESTS_MISSING: Final = "quality.tests_missing"
QUALITY_FRESHNESS_MISSING: Final = "quality.freshness_missing"
ALL: Final = tuple(
    sorted(
        value
        for name, value in dict(globals()).items()
        if name.isupper() and isinstance(value, str)
    )
)
STYLES: Final = tuple(
    code
    for code in ALL
    if code.startswith("styles.")
    and code not in (STYLES_CLASS_UNUSED, STYLES_OVERRIDES_KIT)
)
# What a layout file is refused for, wherever it is read; mb layouts add alone
# raises the other.
LAYOUTS: Final = tuple(
    code for code in ALL if code.startswith("layouts.") and code != LAYOUTS_EXISTS
)
BRAND: Final = tuple(
    code
    for code in ALL
    if code not in SHARED
    and not code.startswith(
        (
            "actions.",
            "scenarios.",
            "action_",
            "records.",
            "goals.",
            "connections.",
            "copy.",
            "alerts.",
            "check.",
            "pages.",
            "blocks.",
            "shell.",
            "styles.",
            "layouts.",
            "nav.",
            "codeowners.",
            "sync.",
            "report.",
            "anonymous_",
            "check_",
            "monitoring_",
            "warehouse_drops.",
            "python_packages.",
            "fmt.",
            "perf_rules_",
            "init.",
            "upgrade.",
            "verify.",
            "build.",
            "copy.",
            "host_metrics.",
            "sizing.",
            "release.",
            "dev.",
            "skills.",
            "template.",
            "staging_contract.",
            "secrets.",
            "usage.",
            "remote.",
            "auth.",
            "ops.",
            "access.",
            "curation.",
            "saved.",
            "pins.",
            "questions.",
            "question_",
            "policy_tags.",
            "conventions.",
            "perf_",
            "warehouse",
            "export_",
            "dbt_",
            "dialect_",
        )
    )
)
