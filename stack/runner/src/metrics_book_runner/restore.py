"""Restore local, unauthenticated archives on the sandbox server only.

Everything the sandbox answers is untrusted: a forged archive runs there.
"""

import errno
import math
import os
import re
import stat
import sys
import tempfile
import threading
import time
from collections.abc import Iterator, Mapping
from contextlib import contextmanager, suppress
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path

import psycopg
from psycopg.abc import PQGen
from psycopg.conninfo import conninfo_to_dict, make_conninfo

from metrics_book.output.refusal import Refusal
from metrics_book_runner.backup import (
    MAX_ARCHIVE_BYTES,
    SCHEMA_VERSION,
    SENTINEL_TABLES,
    BackupArchive,
    backup_root,
)
from metrics_book_runner.context import JobContext

TABLES = frozenset(
    [
        "ask_in_search_use",
        "ask_in_search_limit",
        "home_preference",
        "recent_visit",
        "record_type",
        "record",
        "record_version",
        "record_publish_change",
        "alert_check",
        "alert_follow_up",
        "notification",
        "notification_delivery",
        "notification_setting",
        "alert_message",
        "alert_message_event",
        "alert_channel_event",
        "alert_channel_refusal",
        "personal_alert_rule",
        "saved_view",
        # The quality score's 400 days of history cannot be recomputed.
        "quality_score",
        "quality_score_day",
        "quality_project_day",
        "pin",
        "saved_folder",
        "saved_item",
        "question",
        "answer",
        "usage_read",
        "usage_day",
        "usage_rollup_state",
        "search_miss",
        "team_alert_rule",
        "team_alert_change",
        "team_alert_mute",
        "team_alert_editor",
        "team_alert_editor_set",
        "action_send",
        "action_send_grant",
        "action_send_result",
        "action_send_row",
        "action_send_wait",
        "action_total",
        "app_visit",
        "assistant_choice",
        "assistant_request",
        "app_work",
        "paused",
        "sensitive_role",
        "sensitive_holder",
        "delivery_configuration",
        "sync_admission",
        "sync_authorization_request",
        "sync_caller",
        "sync_grant",
        "sync_quota",
        "sync_verification",
        "account",
        "access_assignment",
        "access_state",
        "access_impersonation",
        # Password sign-in's links and hashes are credentials: their rows are
        # never in an archive, so a person sets a password again after a restore.
        "password_link",
        "password_credential",
        "audit_event",
        "catalog_dbt_test",
        "catalog_edge",
        "catalog_label",
        "catalog_model_folder",
        "catalog_model_sql",
        "catalog_dbt_test_sql",
        "catalog_model_test_scope",
        "catalog_node",
        "catalog_sync",
        "change_horizon",
        "change_record",
        "dbt_test_result",
        "embedding_usage",
        "job_request",
        "chain_limit",
        "installation",
        "oauth_revocation",
        "query_rate",
        "run",
        "run_step",
        # A run's policy tag lineage keeps its rows like run_step, so the
        # restored served run is still masked or refused, never sent clear.
        "policy_tag_lineage",
        "policy_tag_lineage_column",
        "policy_tag_lineage_flag",
        # A pending switch keeps the union of its runs' tags in force.
        "publish_intent",
        "service_account",
        "service_account_api_key",
        "service_account_key",
        "metric_owner",
        "metric_follower",
        "person_title",
        "team_home",
        "team_home_item",
        "user",
        "oauth_client",
        "oauth_client_assertion",
        "oauth_client_resource",
        "oauth_consent",
        "oauth_resource",
        "rate_limit",
        "report_preview",
        "catalog_model_preview",
        "catalog_demo_profile_binding",
        "catalog_model_profile",
        "catalog_model_profile_history",
        "warehouse_resource_policy",
        "warehouse_resource_usage",
        "warehouse_resource_reservation",
        "warehouse_resource_pipeline",
        "warehouse_resource_pipeline_receipt",
        "page_preview",
        "page_preview_catalog_scope",
        "page_export",
        "compiled_sql",
        "kept_answer",
        "secret_report",
        "secret_report_item",
        # Public map tiles: the map_tiles job fetches them again.
        "map_tile",
        "map_tile_set",
        "query_execution",
        "query_result",
        "query_result_row",
        "query_result_link",
        "session",
        "verification",
        "oauth_access_token",
        "oauth_refresh_token",
        "device_code",
        "jwks",
    ]
)
FUNCTIONS = frozenset(
    [
        "ask_in_search_since",
        "ask_in_search_project_spent",
        "ask_in_search_search_spent",
        "ask_in_search_search_open",
        "ask_in_search_forget",
        "ask_in_search_reserve",
        "ask_in_search_settle",
        "ask_in_search_rate",
        "ask_in_search_limit_apply",
        "recent_visit_trim",
        "secret_report_write",
        "record_refuse",
        "catalog_model_profile_retain",
        "warehouse_resource_apply",
        "warehouse_resource_reserve",
        "warehouse_resource_pipeline_start",
        "warehouse_resource_pipeline_observe",
        "warehouse_resource_pipeline_pending",
        "warehouse_resource_pipeline_submission",
        "warehouse_resource_pipeline_submissions",
        "record_fields_problem",
        "record_version_check",
        "record_target_check",
        "record_days_complete",
        "record_insert_only",
        "record_audit_guard",
        "record_apply",
        "record_apply_unchecked",
        "record_budget_set",
        "alert_follow_up_explain",
        "declared_fields_problem",
        "alert_check_enqueue",
        "alert_check_restart",
        "alert_follow_up_apply",
        "notification_apply",
        "notification_attach_follow_up",
        "notification_read",
        "notification_timezone_valid",
        "notification_due",
        "notification_queue",
        "notification_question",
        "notification_delivery_take",
        "notification_delivery_finish",
        "notification_delivery_approve",
        "notification_delivery_release",
        "alert_message_queue",
        "alert_message_approve",
        "alert_message_take",
        "alert_message_release",
        "alert_message_finish",
        "alert_channel_notice",
        "alert_channel_refused",
        "alert_channel_current",
        "alert_channel_end",
        "alert_channel_told",
        "alert_channel_queue",
        "alert_channel_approve",
        "alert_channel_take",
        "alert_channel_release",
        "alert_channel_finish",
        "alert_rule_reset",
        "alert_max_messages_valid",
        "alert_message_limit_valid",
        "alert_limit_start",
        "alert_personal_limit",
        "alert_channel_unsent",
        "notification_settings_reschedule",
        "personal_alert_rule_enqueue",
        "personal_alert_rule_guard",
        "saved_view_guard",
        "pin_guard",
        "saved_folder_guard",
        "saved_item_guard",
        "question_guard",
        "answer_status",
        "question_docs_close_by_commit",
        "usage_rollup",
        "team_alert_snapshot",
        "team_alert_people",
        "team_alert_action",
        "team_alert_rule_guard",
        "team_alert_rule_enqueue",
        "team_alert_editor_cap",
        "team_alert_editor_departure",
        "alert_editors_apply",
        "team_alert_apply",
        "team_alert_mute_apply",
        "action_send_enqueue",
        "action_send_enqueue_guest",
        "action_send_continue",
        "action_send_continue_over",
        "action_send_continue_problem",
        "action_send_continue_row",
        "action_send_finish_kept",
        "action_send_goes_on",
        "action_send_held",
        "action_send_scope",
        "action_send_take",
        "action_send_takes_guests",
        "action_send_next",
        "action_send_release",
        "action_send_release_changed",
        "action_send_release_refuse",
        "action_send_release_wanted",
        "action_send_finish",
        "action_send_recover",
        "action_send_pause",
        "action_send_wait",
        "action_send_wait_drop",
        "action_send_waiting",
        "action_send_wake",
        "action_send_pressed",
        "action_send_result_read",
        "action_send_row_drop",
        "action_send_row_keep",
        "action_send_row_not_in_data",
        "action_send_row_read",
        "action_send_step",
        "action_send_steps_keep",
        "action_send_steps_read",
        "action_send_ended",
        "action_send_keep_effect",
        "action_send_list",
        "assistant_request_answer",
        "assistant_request_ask",
        "assistant_request_expire",
        "assistant_request_gone",
        "action_total_carried",
        "action_total_drop",
        "action_total_lock",
        "action_total_of_send",
        "action_total_reserve",
        "action_total_settle",
        "action_total_used",
        "app_visit_prune",
        "app_visit_record",
        "app_visit_record_guest",
        "app_work_end",
        "app_work_set",
        "app_work_tell",
        "app_work_waiting",
        "delivery_reconcile",
        "page_export_claim",
        "page_export_answer",
        "policy_tag_lineage_record",
        "publish_intent_record",
        "publish_intent_abandon",
        "page_export_finish",
        "page_export_fail",
        "page_preview_observe_catalog",
        "expire_page_exports",
        "sync_limits_valid",
        "sync_masks_valid",
        "sync_job_args_valid",
        "sync_job_enqueue_guard",
        "sync_audit_guard",
        "sync_lock",
        "sync_verify",
        "sync_admit",
        "sync_decide",
        "sync_current",
        "sync_commit_guard",
        "sync_consume",
        "sync_refusal",
        "sync_release_read",
        "sync_result",
        "sync_revoke",
        "sync_poll",
        "sync_generation_leased",
        "sync_quota_observation",
        "sync_enqueue_manual",
        "sync_caller_for",
        "sync_caller_decide",
        "sync_caller_prune",
        "access_fold",
        "access_has_space",
        "access_valid_roles",
        "access_valid_attributes",
        "access_valid_matcher",
        "lock_access_state",
        "access_write_lock",
        "access_has_anchor",
        "access_guard_admin",
        "access_keep_initialized",
        "access_assignment_guard",
        "access_audit_guard",
        "access_local_claim",
        "access_local_claim_guard",
        "access_accept_local_claim",
        "access_matches",
        "access_person",
        "access_event",
        "access_refusal",
        "access_apply",
        "access_read",
        "access_pause",
        "access_apply_answered",
        "access_apply_change",
        "access_change_before",
        "access_change_people",
        "access_change_preview",
        "access_change_standing",
        "access_other_admins",
        "access_standing",
        "access_suspended_admins",
        "access_admin_suspended_since",
        "access_sensitive_change",
        "access_sensitive_follow",
        "access_sensitive_gained",
        "access_sensitive_record",
        "access_sensitive_set",
        "access_sensitive_settle",
        "access_sensitive_tell",
        "access_admit_person",
        "access_preview",
        "password_link_issue",
        "password_link_issue_local",
        "password_link_email",
        "password_link_redeem",
        "password_link_live",
        "password_hash_of",
        "impersonation_event",
        "impersonation_start",
        "impersonation_end",
        "impersonation_record",
        "impersonation_refusal",
        "ops_job_args_valid",
        "service_account_key_stays_revoked",
        "service_account_key_client_enabled",
        "service_account_api_key_account_allowed",
        "service_account_api_key_stays_revoked",
        "service_account_enabled_at",
        "expire_query_results",
        "publish_query_result",
        "interrupt_overdue_query_result",
        "anonymize_refused_sign_ins",
        "prune_anonymous_history",
        "catalog_node_synced_at",
        "change_record_compact",
        "change_record_write",
        "catalog_change_notify",
        "catalog_policy_tag_names",
        "catalog_policy_tag_maps",
        "catalog_policy_tag_keys",
        "alert_filters_valid",
        "alert_field_valid",
        "curation_valid_heading",
        "curation_cap",
        "curation_snapshot",
        "metric_people_apply",
        "metric_people_read",
        "metric_people_refusal",
        "metric_person_erased",
        "curation_apply",
        "curation_read",
        "curation_refusal",
        "job_request_completion",
        "job_request_run_completion",
        "job_request_api_guard",
        "request_chain",
        "connector_grant_live",
        "page_export_note_masking",
        "record_publish_change_note",
    ]
)
# Like function bodies, these known view definitions are skipped, never run
# from an archive. An unknown view still refuses the entire restore.
VIEWS = frozenset({"action_send_pending", "record_published"})
MAX_TOC_BYTES = 4 * 1024**2
MAX_COUNT = 9_007_199_254_740_991
END_OTHER_SESSIONS = """select pg_catalog.pg_terminate_backend(pid)
    from pg_catalog.pg_stat_activity where usename=current_user
    and backend_type='client backend'
    and datname=current_database() and pid<>pg_catalog.pg_backend_pid()"""
OTHER_SESSIONS = """select count(*) from pg_catalog.pg_stat_activity
    where usesysid is not null
    and datname=current_database() and pid<>pg_catalog.pg_backend_pid()"""
SANDBOX_IS_CLEAN = """select d.datconnlimit=-1 and d.datallowconn
    and not d.datistemplate
    and not exists (select 1 from pg_catalog.pg_stat_activity
        where usesysid is not null
        and datname=d.datname and pid<>pg_catalog.pg_backend_pid())
    and not exists (select 1 from pg_catalog.pg_db_role_setting s
        where s.setdatabase=d.oid or s.setrole='restore_owner'::pg_catalog.regrole)
    and d.datacl @> array['restore_admin=CTc/restore_admin',
        'restore_sandbox_access=Tc/restore_admin']::pg_catalog.aclitem[]
    and pg_catalog.cardinality(d.datacl)=2
    and not exists (select 1 from pg_catalog.pg_shdepend s where
        (s.dbid=d.oid and not (s.classid='pg_catalog.pg_namespace'::pg_catalog.regclass
            and s.objid in ('public'::pg_catalog.regnamespace,
                'drizzle'::pg_catalog.regnamespace) and s.deptype in ('a','o')
            and s.refclassid='pg_catalog.pg_authid'::pg_catalog.regclass
            and s.refobjid in ('restore_sandbox_access'::pg_catalog.regrole,
                'restore_admin'::pg_catalog.regrole)))
        or (s.dbid=0 and s.objid=d.oid
            and s.classid='pg_catalog.pg_database'::pg_catalog.regclass
            and not (s.refclassid='pg_catalog.pg_authid'::pg_catalog.regclass
                and ((s.deptype='o' and s.refobjid=d.datdba)
                    or (s.deptype='a' and s.refobjid=
                        'restore_sandbox_access'::pg_catalog.regrole)))))
    and not exists (select 1 from pg_catalog.pg_namespace n
        where n.nspname !~ '^pg_'
        and n.nspname not in ('public','drizzle','information_schema'))
    and exists (select 1 from pg_catalog.pg_namespace n
        where n.nspname='public'
        and n.nspowner='pg_database_owner'::pg_catalog.regrole
        and n.nspacl @> array['pg_database_owner=UC/pg_database_owner',
            '=U/pg_database_owner',
            'restore_sandbox_access=C/pg_database_owner']::pg_catalog.aclitem[]
        and pg_catalog.cardinality(n.nspacl)=3)
    and not exists (select 1 from pg_catalog.pg_proc p
        where p.proacl=pg_catalog.acldefault('f',p.proowner))
    and not exists (select 1 from pg_catalog.pg_type t
        where t.typacl=pg_catalog.acldefault('T',t.typowner))
    and not exists (select 1 from pg_catalog.pg_language l
        where l.lanacl=pg_catalog.acldefault('l',l.lanowner))
    and exists (select 1 from pg_catalog.pg_namespace n where n.nspname='drizzle'
        and n.nspowner='restore_admin'::pg_catalog.regrole
        and n.nspacl=array['restore_admin=UC/restore_admin',
            'restore_sandbox_access=UC/restore_admin']::pg_catalog.aclitem[])
    from pg_catalog.pg_database d where d.datname=current_database()"""


# The initializer installs vector and pg_stat_statements as superuser. Their
# extension rows, members and internal row/array types are the only user-OID
# exceptions. The restore login cannot add members to either superuser extension.
USER_OBJECTS = """with recursive installed(classid,objid) as (
    select 'pg_catalog.pg_extension'::pg_catalog.regclass, e.oid
    from pg_catalog.pg_extension e join pg_catalog.pg_roles r on r.oid=e.extowner
    where e.extname in ('vector','pg_stat_statements') and r.rolsuper
        and e.extnamespace='public'::pg_catalog.regnamespace
    union
    select d.classid,d.objid from pg_catalog.pg_depend d join installed i
        on d.refclassid=i.classid and d.refobjid=i.objid
        where d.deptype in ('e','i')
), objects(classid,objid) as (
    select 'pg_catalog.pg_class'::pg_catalog.regclass, oid
        from pg_catalog.pg_class
        where oid>=16384
    union all
    select 'pg_catalog.pg_proc'::pg_catalog.regclass, oid
        from pg_catalog.pg_proc
        where oid>=16384
    union all
    select 'pg_catalog.pg_type'::pg_catalog.regclass, oid
        from pg_catalog.pg_type
        where oid>=16384
    union all
    select 'pg_catalog.pg_operator'::pg_catalog.regclass, oid
        from pg_catalog.pg_operator
        where oid>=16384
    union all
    select 'pg_catalog.pg_opclass'::pg_catalog.regclass, oid
        from pg_catalog.pg_opclass
        where oid>=16384
    union all
    select 'pg_catalog.pg_opfamily'::pg_catalog.regclass, oid
        from pg_catalog.pg_opfamily
        where oid>=16384
    union all
    select 'pg_catalog.pg_collation'::pg_catalog.regclass, oid
        from pg_catalog.pg_collation
        where oid>=16384
    union all
    select 'pg_catalog.pg_conversion'::pg_catalog.regclass, oid
        from pg_catalog.pg_conversion
        where oid>=16384
    union all
    select 'pg_catalog.pg_ts_config'::pg_catalog.regclass, oid
        from pg_catalog.pg_ts_config
        where oid>=16384
    union all
    select 'pg_catalog.pg_ts_dict'::pg_catalog.regclass, oid
        from pg_catalog.pg_ts_dict
        where oid>=16384
    union all
    select 'pg_catalog.pg_ts_parser'::pg_catalog.regclass, oid
        from pg_catalog.pg_ts_parser
        where oid>=16384
    union all
    select 'pg_catalog.pg_ts_template'::pg_catalog.regclass, oid
        from pg_catalog.pg_ts_template
        where oid>=16384
    union all
    select 'pg_catalog.pg_statistic_ext'::pg_catalog.regclass, oid
        from pg_catalog.pg_statistic_ext
        where oid>=16384
    union all
    select 'pg_catalog.pg_largeobject_metadata'::pg_catalog.regclass, oid
        from pg_catalog.pg_largeobject_metadata
    union all
    select 'pg_catalog.pg_default_acl'::pg_catalog.regclass, oid
        from pg_catalog.pg_default_acl
        where oid>=16384
    union all
    select 'pg_catalog.pg_cast'::pg_catalog.regclass, oid
        from pg_catalog.pg_cast
        where oid>=16384
    union all
    select 'pg_catalog.pg_transform'::pg_catalog.regclass, oid
        from pg_catalog.pg_transform
        where oid>=16384
    union all
    select 'pg_catalog.pg_language'::pg_catalog.regclass, oid
        from pg_catalog.pg_language
        where oid>=16384
    union all
    select 'pg_catalog.pg_am'::pg_catalog.regclass, oid
        from pg_catalog.pg_am
        where oid>=16384
    union all
    select 'pg_catalog.pg_extension'::pg_catalog.regclass, oid
        from pg_catalog.pg_extension
        where oid>=16384
    union all
    select 'pg_catalog.pg_foreign_data_wrapper'::pg_catalog.regclass, oid
        from pg_catalog.pg_foreign_data_wrapper
        where oid>=16384
    union all
    select 'pg_catalog.pg_foreign_server'::pg_catalog.regclass, oid
        from pg_catalog.pg_foreign_server
        where oid>=16384
    union all
    select 'pg_catalog.pg_event_trigger'::pg_catalog.regclass, oid
        from pg_catalog.pg_event_trigger
        where oid>=16384
    union all
    select 'pg_catalog.pg_publication'::pg_catalog.regclass, oid
        from pg_catalog.pg_publication
        where oid>=16384
    union all
    select 'pg_catalog.pg_subscription'::pg_catalog.regclass, oid
        from pg_catalog.pg_subscription
        where oid>=16384
    union all
    select 'pg_catalog.pg_namespace'::pg_catalog.regclass, oid
        from pg_catalog.pg_namespace
        where oid>=16384 and nspname<>'drizzle'
) select classid::pg_catalog.regclass::text,objid from objects o
    where not exists (select 1 from installed i
        where i.classid=o.classid and i.objid=o.objid) limit 256"""


RESET = (
    "Save the evidence, then drop restore_sandbox as the sandbox admin, or remove "
    "the stopped sandbox's volume: docs/operations/backup-restore.md."
)


class RestoreError(ValueError):
    def __init__(
        self,
        code: str,
        field: str,
        *,
        value: str | int | float | None = None,
        rule: str = "Restore only a complete local backup into "
        "restore_owner's isolated sandbox.",
        suggestion: str = "Check restore settings and the complete backup, then "
        "retry mb ops restore-test. If cleanup failed: " + RESET,
    ) -> None:
        self.measurements: dict[str, object] = {}
        self.refusal = Refusal(code, field, value, rule, suggestion)
        super().__init__(code)


STATEMENT_SECONDS = 10.0
ADMIN_STATEMENT_SECONDS = 3.0
WATCH_SECONDS = 1.0
# Sampling is once a second, so work stops this far above the floor: at the fastest
# rate in docs/decisions/runner.md, 1.8 seconds of a filling archive.
STOP_MARGIN_BYTES = 1024**3
# Bounds one walk of the volume to about a second under the worker's CPU cap.
MAX_SANDBOX_FILES = 100_000
JOB_DEADLINE: ContextVar[float | None] = ContextVar("restore_deadline", default=None)
# terminate() polls for this long at most, so cleanup reserves it for the last one.
FINAL_CONFIRM_SECONDS = 5.0


def _within_job(seconds: float) -> float:
    deadline = JOB_DEADLINE.get()
    if deadline is None:
        return seconds
    return min(seconds, max(0.001, deadline - time.monotonic()))


def statement_deadline(seconds: float) -> RestoreError:
    return RestoreError(
        "restore_failed",
        "statement_timeout_seconds",
        value=seconds,
        rule=f"A sandbox statement ends within {seconds} seconds, whatever its SQL "
        "sets.",
        suggestion="Treat the archive as hostile. Restore a known good backup. If "
        "cleanup failed: " + RESET,
    )


class SandboxConnection(psycopg.Connection[tuple[object, ...]]):
    """A client-side deadline on every statement, which no SQL can change."""

    statement_seconds = STATEMENT_SECONDS

    def wait[Result](
        self, gen: PQGen[Result], interval: float = 0.1, timeout: float | None = None
    ) -> Result:
        limit = _within_job(
            self.statement_seconds
            if timeout is None
            else min(timeout, self.statement_seconds)
        )
        try:
            return super().wait(gen, interval=interval, timeout=limit)
        except psycopg.errors._WaitTimeout:
            self.pgconn.finish()
            raise statement_deadline(self.statement_seconds) from None


def _login(name: str, user: str, database: str) -> dict[str, str]:
    """Raises KeyError or ValueError unless the URI is this login on this database."""
    parameters = {
        key: str(value)
        for key, value in conninfo_to_dict(os.environ[name]).items()
        if value is not None
    }
    if (
        parameters.get("user") != user
        or parameters.get("dbname") != database
        or set(parameters)
        - {
            "host",
            "port",
            "user",
            "password",
            "dbname",
            "sslmode",
            "sslrootcert",
            "connect_timeout",
        }
    ):
        raise ValueError(name)
    return parameters


def _admin_login() -> dict[str, str]:
    """The admin stays in the postgres database, which holds no archive code, and on
    the owner login's own server."""
    try:
        parameters = _login("RESTORE_ADMIN_DATABASE_URL", "postgres", "postgres")
        owner = _login("RESTORE_DATABASE_URL", "restore_owner", "restore_sandbox")
    except (KeyError, ValueError, psycopg.Error):
        raise RestoreError(
            "restore_target_refused", "RESTORE_ADMIN_DATABASE_URL"
        ) from None
    if any(parameters.get(key) != owner.get(key) for key in ("host", "port")):
        raise RestoreError("restore_target_refused", "RESTORE_ADMIN_DATABASE_URL")
    return parameters


def terminate() -> None:
    """End the archive's sessions from a fresh admin login: cancel can be trapped,
    and termination cannot."""
    parameters = _admin_login()
    deadline = time.monotonic() + _within_job(5)
    with SandboxConnection.connect(
        make_conninfo(**parameters),
        autocommit=True,
        connect_timeout=math.ceil(_within_job(5)),
        options="-c statement_timeout=3000 -c search_path=pg_catalog,pg_temp",
    ) as admin:
        admin.statement_seconds = ADMIN_STATEMENT_SECONDS
        admin.execute("""select pg_catalog.pg_terminate_backend(pid)
            from pg_catalog.pg_stat_activity where usename='restore_owner'
            and pid<>pg_catalog.pg_backend_pid()""")
        # pg_terminate_backend without a timeout only acknowledges the signal.
        while admin.execute("""select count(*) from pg_catalog.pg_stat_activity
            where usename='restore_owner'""").fetchone() != (0,):
            if time.monotonic() >= deadline:
                raise RestoreError(
                    "restore_target_refused", "RESTORE_ADMIN_DATABASE_URL"
                )
            time.sleep(0.1)


@dataclass(frozen=True)
class DiskLimits:
    root: Path
    floor: int
    ceiling: int


def disk_limits() -> DiskLimits:
    try:
        limits = DiskLimits(
            backup_root(os.environ["RESTORE_SANDBOX_URI"]),
            int(os.environ["RESTORE_DISK_FLOOR_BYTES"]),
            int(os.environ["RESTORE_DATA_CEILING_BYTES"]),
        )
    except (KeyError, ValueError):
        raise RestoreError("restore_target_refused", "RESTORE_SANDBOX_URI") from None
    if limits.floor <= 0 or limits.ceiling <= 0:
        raise RestoreError("restore_target_refused", "RESTORE_DISK_FLOOR_BYTES")
    return limits


def sandbox_usage(root: Path) -> tuple[int, int]:
    """Allocated bytes and entries under root, never following a link.

    Each folder is opened by descriptor, relative to its parent, without
    following a link and only on root's filesystem, so a folder swapped for a
    link mid-walk cannot lead it outside the volume. Stops at the first entry
    past MAX_SANDBOX_FILES. Postgres removes files during the walk.
    """
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    changed = (errno.ENOENT, errno.ENOTDIR, errno.ELOOP)
    size, files = 0, 0
    top = os.open(root, flags)
    pending = [top]
    try:
        device = os.fstat(top).st_dev
        while pending:
            folder = pending.pop()
            try:
                with os.scandir(folder) as entries:
                    for entry in entries:
                        if files > MAX_SANDBOX_FILES:
                            return size, files
                        try:
                            information = entry.stat(follow_symlinks=False)
                        except FileNotFoundError:
                            continue
                        size += information.st_blocks * 512
                        files += 1
                        if not stat.S_ISDIR(information.st_mode):
                            continue
                        try:
                            child = os.open(entry.name, flags, dir_fd=folder)
                        except OSError as error:
                            # Removed, or swapped for a file or a link since the stat.
                            if error.errno in changed:
                                continue
                            raise
                        pending.append(child)
                        if os.fstat(child).st_dev != device:
                            os.close(pending.pop())
            finally:
                os.close(folder)
    finally:
        for folder in pending:
            os.close(folder)
    return size, files


def _disk_refusal(field: str, value: int, rule: str, **measured: int) -> RestoreError:
    error = RestoreError(
        "restore_failed",
        field,
        value=value,
        rule=rule,
        suggestion="Free disk on the sandbox volume's filesystem or raise the "
        "limit in config, then retry mb ops restore-test. If cleanup failed: " + RESET,
    )
    error.measurements.update(measured)
    return error


def free_space_breach(limits: DiskLimits, free: int) -> RestoreError | None:
    """Evaluate the stop line independently of a changing host filesystem."""
    stop_at = limits.floor + STOP_MARGIN_BYTES
    if free < stop_at:
        return _disk_refusal(
            "free_bytes",
            free,
            f"Free space stays at or above {stop_at} bytes: the "
            f"{limits.floor}-byte floor plus a {STOP_MARGIN_BYTES}-byte margin.",
            free_bytes=free,
        )
    return None


def disk_breach(limits: DiskLimits) -> RestoreError | None:
    """The refusal when the shared disk or the sandbox's data is over a limit.

    A volume it cannot measure is a breach too: this is what protects live Postgres.
    """
    try:
        information = os.statvfs(limits.root)
        free = information.f_bavail * information.f_frsize
        if (breach := free_space_breach(limits, free)) is not None:
            return breach
        size, files = sandbox_usage(limits.root)
    except OSError as error:
        return RestoreError(
            "restore_failed",
            "RESTORE_SANDBOX_URI",
            value=type(error).__name__,
            rule="The worker can measure the sandbox's read-only volume.",
            suggestion="Mount restore_pgdata read-only in restore with the "
            "sandbox's group, then retry mb ops restore-test.",
        )
    if files > MAX_SANDBOX_FILES:
        return _disk_refusal(
            "sandbox_files",
            files,
            f"The sandbox's volume holds at most {MAX_SANDBOX_FILES} files.",
            free_bytes=free,
            sandbox_files=files,
        )
    if size > limits.ceiling:
        return _disk_refusal(
            "sandbox_bytes",
            size,
            f"The sandbox's data stays at or below {limits.ceiling} bytes.",
            free_bytes=free,
            sandbox_bytes=size,
        )
    return None


class SandboxWatch(threading.Thread):
    """Once a second, measure the disk and the deadline; on a breach, keep
    terminating until the job has stopped.

    A thread, so a measurement never interrupts the job mid-statement on its queue
    connection, and the job's blocking calls never delay a measurement.
    """

    def __init__(self, limits: DiskLimits, deadline: float, seconds: float) -> None:
        super().__init__(name="restore-sandbox-watch", daemon=True)
        self.breach: RestoreError | None = None
        self.limits, self.deadline, self.seconds = limits, deadline, seconds
        self.stopped = threading.Event()

    def timed_out(self) -> RestoreError:
        return RestoreError(
            "restore_failed",
            "job_timeout_seconds",
            value=self.seconds,
            rule=f"Restoring and checking end within {self.seconds} seconds.",
            suggestion="Treat the archive as hostile, or raise "
            "RESTORE_TIMEOUT_SECONDS up to 600 for a large honest one. "
            "If cleanup failed: " + RESET,
        )

    def run(self) -> None:
        while not self.stopped.wait(WATCH_SECONDS):
            if self.breach is None:
                self.breach = (
                    self.timed_out()
                    if time.monotonic() >= self.deadline
                    else disk_breach(self.limits)
                )
            if self.breach is not None:
                try:
                    terminate()
                except (psycopg.Error, RestoreError):
                    # A restarting server has ended the sessions; the next tick retries.
                    continue


@contextmanager
def watched_sandbox(deadline: float, seconds: float) -> Iterator[None]:
    """Refuse before the work starts, then end it at a breach or the deadline.

    An archive never starts unless the admin login that can end it works now.
    """
    limits = disk_limits()
    if (breach := disk_breach(limits)) is not None:
        raise breach
    try:
        terminate()
    except psycopg.Error:
        raise RestoreError(
            "restore_target_refused", "RESTORE_ADMIN_DATABASE_URL"
        ) from None
    watch = SandboxWatch(limits, deadline, seconds)
    watch.start()
    token = JOB_DEADLINE.set(deadline)
    try:
        yield
    except Exception:
        # Whatever the termination broke, the reason to report is the breach.
        if watch.breach is None and time.monotonic() < deadline:
            raise
    except BaseException:
        # A stop or a lost lock skips cleanup. The archive must not outlive the watch.
        with suppress(psycopg.Error, RestoreError):
            terminate()
        raise
    finally:
        JOB_DEADLINE.reset(token)
        watch.stopped.set()
        watch.join()
    if watch.breach is not None:
        raise watch.breach
    if time.monotonic() >= deadline:
        raise watch.timed_out()


def final_cleanup(context: JobContext, deadline: float) -> None:
    """Fresh logins, because the archive can kill or trap any earlier one.

    An out-of-memory kill restarts the server, so this first waits until it takes
    connections. A ping sends no password; a refused login fails at once below.

    The last confirmation that every archive session ended keeps its own share
    of the window: on a busy host, cleaning can use all of it, and a
    confirmation left a millisecond refuses while the session is still exiting.
    """
    work = deadline - min(FINAL_CONFIRM_SECONDS, (deadline - time.monotonic()) / 2)
    token = JOB_DEADLINE.set(work)
    try:
        address = make_conninfo(**{**_admin_login(), "connect_timeout": "2"}).encode()
        while psycopg.pq.PGconn.ping(address) != psycopg.pq.Ping.OK:
            if time.monotonic() >= work:
                raise RestoreError(
                    "restore_target_refused", "RESTORE_ADMIN_DATABASE_URL"
                )
            time.sleep(0.2)
        try:
            terminate()
        except psycopg.OperationalError:
            raise RestoreError(
                "restore_target_refused", "RESTORE_ADMIN_DATABASE_URL"
            ) from None
        try:
            connection, _ = target()
            try:
                clean(context, connection)
            finally:
                connection.close()
        finally:
            # Closing libpq does not acknowledge backend exit, including clean's
            # fresh-login probe or a rejected target login.
            confirm = JOB_DEADLINE.set(deadline)
            try:
                terminate()
            finally:
                JOB_DEADLINE.reset(confirm)
    finally:
        JOB_DEADLINE.reset(token)


TARGET_IS_SAFE = """select current_database()='restore_sandbox'
            and current_user='restore_owner' and session_user=current_user
            and rolcanlogin and rolconnlimit=3 and not (rolsuper or rolcreatedb
                or rolcreaterole or rolreplication or rolbypassrls)
            and exists (select 1 from pg_catalog.pg_auth_members m
                join pg_catalog.pg_roles g on g.oid=m.roleid
                where m.member=r.oid and g.rolname='restore_sandbox_access'
                and m.inherit_option and not m.set_option and not m.admin_option
                and not (g.rolcanlogin or g.rolsuper or g.rolcreatedb
                    or g.rolcreaterole or g.rolreplication or g.rolbypassrls)
                and g.rolconfig is null)
            and (select count(*) from pg_catalog.pg_auth_members
                where member in (r.oid,'restore_sandbox_access'::regrole,
                        'restore_admin'::regrole)
                    or roleid in (r.oid,'restore_sandbox_access'::regrole,
                        'restore_admin'::regrole))=1
            and exists (select 1 from pg_catalog.pg_database d
                join pg_catalog.pg_roles a on a.oid=d.datdba
                where d.datname=current_database() and a.rolname='restore_admin'
                and not (a.rolcanlogin or a.rolsuper or a.rolcreatedb
                    or a.rolcreaterole or a.rolreplication or a.rolbypassrls))
            and not exists (select 1 from pg_catalog.pg_db_role_setting s
                where s.setrole=r.oid or s.setdatabase=(select oid
                    from pg_catalog.pg_database where datname=current_database()))
            and not exists (select 1 from pg_catalog.pg_database
                where datname != current_database() and datallowconn
                and (datdba=r.oid
                    or has_database_privilege(current_user,oid,'CONNECT')))
            and exists (select 1 from pg_catalog.pg_extension where extname='vector'
                and extowner != r.oid and extnamespace='public'::regnamespace)
            from pg_catalog.pg_roles r where rolname=current_user"""


def target() -> tuple[psycopg.Connection[tuple[object, ...]], dict[str, str]]:
    try:
        parameters = _login("RESTORE_DATABASE_URL", "restore_owner", "restore_sandbox")
        connection = SandboxConnection.connect(
            make_conninfo(**parameters),
            connect_timeout=math.ceil(_within_job(10)),
            options="-c statement_timeout=10000 -c lock_timeout=10000 "
            "-c search_path=pg_catalog,pg_temp",
            autocommit=True,
        )
    except (KeyError, ValueError, psycopg.Error):
        raise RestoreError("restore_target_refused", "RESTORE_DATABASE_URL") from None
    try:
        safe = connection.execute(TARGET_IS_SAFE).fetchone()
        if safe != (True,):
            raise RestoreError("restore_target_refused", "RESTORE_DATABASE_URL")
    except psycopg.Error:
        connection.close()
        raise RestoreError("restore_target_refused", "RESTORE_DATABASE_URL") from None
    except BaseException:
        connection.close()
        raise
    environment = {"PG" + key.upper(): value for key, value in parameters.items()}
    environment["PGDATABASE"] = environment.pop("PGDBNAME")
    environment["PGCONNECT_TIMEOUT"] = "10"
    return connection, environment


def end_other_sessions(connection: psycopg.Connection[tuple[object, ...]]) -> None:
    connection.execute(END_OTHER_SESSIONS)
    for _ in range(50):
        if connection.execute(OTHER_SESSIONS).fetchone() == (0,):
            return
        time.sleep(0.1)
    raise RestoreError("restore_target_refused", "RESTORE_DATABASE_URL")


def clean(
    context: JobContext, connection: psycopg.Connection[tuple[object, ...]]
) -> None:
    context._confirm_locks("restore_cleanup")
    # Forged bodies run without database ownership. Stop their sessions, remove
    # their objects and refuse residue even when another role owns it.
    end_other_sessions(connection)
    # DROP OWNED must never cascade through public into the preinstalled vector.
    if connection.execute("""select nspowner='pg_database_owner'::pg_catalog.regrole
        from pg_catalog.pg_namespace where nspname='public'""").fetchone() != (True,):
        raise RestoreError("restore_target_refused", "RESTORE_DATABASE_URL")
    connection.execute("drop owned by restore_owner")
    if connection.execute(USER_OBJECTS).fetchone() is not None:
        raise RestoreError("restore_target_refused", "RESTORE_DATABASE_URL")
    if connection.execute(SANDBOX_IS_CLEAN).fetchone() != (True,):
        raise RestoreError("restore_target_refused", "RESTORE_DATABASE_URL")
    # This connection survives ALTER ROLE PASSWORD; a new login must still work.
    probe, _ = target()
    probe.close()


def selected_toc(data: bytes) -> bytes:
    selected: list[str] = []
    tables: set[tuple[str, str]] = set()
    for line in data.decode("utf-8", errors="strict").split("\n"):
        if any(
            ord(character) < 32 or 127 <= ord(character) < 160 for character in line
        ):
            raise RestoreError("restore_toc_refused", "backup_id")
        if not line or line.startswith(";"):
            continue
        entry = re.fullmatch(r"[0-9]+; [0-9]+ [0-9]+ (.+)", line)
        if entry is None:
            raise RestoreError("restore_toc_refused", "backup_id")
        description = entry[1]
        if re.match(r"(?:ACL|DEFAULT ACL|COMMENT|EXTENSION) ", description):
            continue
        if re.fullmatch(r"SCHEMA - (?:public|drizzle) [a-z_]+", description):
            continue
        if re.match(
            r"FUNCTION public (?:" + "|".join(sorted(FUNCTIONS)) + r")\(", description
        ):
            continue
        if re.fullmatch(
            r"VIEW public (?:" + "|".join(sorted(VIEWS)) + r") migrator", description
        ):
            continue
        if description.startswith("TRIGGER public "):
            continue
        match = re.fullmatch(
            r"(TABLE DATA|TABLE|SEQUENCE OWNED BY|SEQUENCE SET|SEQUENCE|DEFAULT|"
            r"CONSTRAINT|FK CONSTRAINT|CHECK CONSTRAINT|INDEX) (public|drizzle) "
            r"([A-Za-z_][A-Za-z0-9_]*)(?: ([A-Za-z_][A-Za-z0-9_]*))? ([a-z_]+)",
            description,
        )
        if match is None:
            raise RestoreError("restore_toc_refused", "backup_id")
        kind, schema, name, child, owner = match.groups()
        if owner != "migrator" or (
            schema == "drizzle"
            and name
            not in {
                "__drizzle_migrations",
                "__drizzle_migrations_id_seq",
                "__drizzle_migrations_pkey",
            }
        ):
            raise RestoreError("restore_toc_refused", "backup_id")
        if schema == "public":
            if kind == "INDEX":
                allowed = name in INDEXES
            elif kind in {"CONSTRAINT", "FK CONSTRAINT", "CHECK CONSTRAINT"}:
                # pg_dump writes a NOT VALID check as its own entry; a valid
                # check stays inside its table's definition.
                allowed = name in TABLES and child in CONSTRAINTS
            elif kind.startswith("SEQUENCE"):
                allowed = name in SEQUENCES
            elif kind == "DEFAULT":
                allowed = (
                    name in {"run_step", "audit_event", "embedding_usage"}
                    and child == "id"
                )
            else:
                allowed = name in TABLES
            if not allowed:
                raise RestoreError("restore_toc_refused", "backup_id")
        if schema == "drizzle" and (
            (
                kind in {"CONSTRAINT", "FK CONSTRAINT"}
                and child != "__drizzle_migrations_pkey"
            )
            or kind == "CHECK CONSTRAINT"
            or (kind == "DEFAULT" and child != "id")
        ):
            raise RestoreError("restore_toc_refused", "backup_id")
        if kind == "TABLE":
            tables.add((schema, name))
        # Old archives must not resurrect credentials or an impersonation lease.
        if (
            kind == "TABLE DATA"
            and schema == "public"
            and name
            in {
                "session",
                "verification",
                "oauth_access_token",
                "oauth_refresh_token",
                "device_code",
                "jwks",
                "access_impersonation",
                "catalog_model_sql",
                "catalog_dbt_test_sql",
                "catalog_model_preview",
                "catalog_demo_profile_binding",
                "catalog_model_profile",
                "catalog_model_profile_history",
                # A caller names a credential and lives 20 minutes.
                "sync_caller",
                # A set-password link's digest and a password's hash.
                "password_link",
                "password_credential",
                # Transaction ids of another cluster mean nothing here. The
                # restored horizon rows make every earlier mark stale, and
                # every later fold writes them anew.
                "change_record",
                # Counts of a warehouse this restore does not bring back; an
                # archive from 0.5.31 still holds them.
                "record_publish_change",
            }
        ):
            continue
        selected.append(line)
    if tables != {("public", table) for table in TABLES} | {
        ("drizzle", "__drizzle_migrations")
    }:
        raise RestoreError("restore_tables_missing", "backup_id")
    return ("\n".join(selected) + "\n").encode()


def decrypt(
    context: JobContext,
    archive: BackupArchive,
    identity: str,
    environment: Mapping[str, str],
    *,
    toc: Path | None,
    deadline: float,
) -> bytes:
    directory = os.open(
        archive.ciphertext.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    )
    try:
        encrypted = os.open(
            archive.ciphertext.name,
            os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
            dir_fd=directory,
        )
    finally:
        os.close(directory)
    key_read = key_write = -1
    try:
        key_read, key_write = os.pipe()
        information = os.fstat(encrypted)
        if (
            not stat.S_ISREG(information.st_mode)
            or information.st_nlink != 1
            or not 0 < information.st_size <= MAX_ARCHIVE_BYTES
        ):
            raise RestoreError("restore_archive_refused", "backup_id")
        os.lseek(encrypted, 0, os.SEEK_SET)
        os.write(key_write, identity.encode())
        os.close(key_write)
        key_write = -1
        output = bytearray()
        context.run_pipeline(
            "restore_toc" if toc is None else "restore_archive",
            "restore",
            [
                [
                    sys.executable,
                    "-I",
                    "-c",
                    BOUNDED_CIPHERTEXT,
                    str(encrypted),
                    archive.sha256,
                    str(MAX_ARCHIVE_BYTES),
                ],
                [
                    "/usr/local/bin/age",
                    "--decrypt",
                    "--identity",
                    f"/dev/fd/{key_read}",
                ],
                ["/usr/local/bin/pg_restore", "--list"]
                if toc is None
                else [
                    "/usr/local/bin/pg_restore",
                    "--no-owner",
                    "--no-privileges",
                    "--no-comments",
                    "--exit-on-error",
                    "--use-list=" + str(toc),
                    "--dbname=restore_sandbox",
                ],
            ],
            [{}, {}, dict(environment) if toc is not None else {}],
            timeout_seconds=max(0.001, deadline - time.monotonic()),
            inherited_fds=[(encrypted,), (key_read,), ()],
            output=output if toc is None else None,
            drain_last_input=True,
        )
        return bytes(output)
    finally:
        os.close(encrypted)
        if key_read != -1:
            os.close(key_read)
        if key_write != -1:
            os.close(key_write)


def restore(
    context: JobContext,
    archive: BackupArchive,
    identity: str,
    connection: psycopg.Connection[tuple[object, ...]],
    environment: Mapping[str, str],
    deadline: float,
) -> dict[str, object]:
    toc = selected_toc(
        decrypt(context, archive, identity, environment, toc=None, deadline=deadline)
    )
    descriptor, name = tempfile.mkstemp(prefix="restore-toc-")
    path = Path(name)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(toc)
        connection.execute(OPS_ARGS_PREDICATE)
        connection.execute(ACCESS_PREDICATES)
        connection.execute(CURATION_HEADING_PREDICATE)
        connection.execute(SYNC_PREDICATES)
        connection.execute(NOTIFICATION_TIMEZONE_PREDICATE)
        connection.execute(POLICY_TAG_PREDICATES)
        connection.execute(ALERT_FILTER_PREDICATES)
        decrypt(context, archive, identity, environment, toc=path, deadline=deadline)
        version = connection.execute(
            "select left(hash,256) from drizzle.__drizzle_migrations "
            "order by created_at desc,id desc limit 1"
        ).fetchone()
        answered = connection.execute("""
            select 'public.run',count(*) from public.run
            union all
            select 'public.audit_event',count(*) from public.audit_event
            union all
            select 'public.catalog_node',count(*)
                from public.catalog_node""").fetchall()
        # One row past the expected tables is enough to see an extra one.
        tables = {
            str(row[0])
            for row in connection.execute(
                "select relname from pg_class "
                "where relnamespace='public'::regnamespace "
                "and relkind in ('r','p') limit %s",
                (len(TABLES) + 1,),
            )
        }
        counts = {str(row[0]): row[1] for row in answered}
        if set(counts) != SENTINEL_TABLES or any(
            type(value) is not int or not 0 <= value <= MAX_COUNT
            for value in counts.values()
        ):
            raise RestoreError("restore_sentinels_failed", "sentinels")
        if version is not None and not SCHEMA_VERSION.fullmatch(str(version[0])):
            raise RestoreError(
                "restore_sentinels_failed",
                "schema_version",
                rule="A restored migration hash is 64 lowercase hexadecimal "
                "characters. Its text is not echoed.",
            )
        if (
            version != (archive.schema_version,)
            or counts != dict(archive.sentinels)
            or tables != TABLES
        ):
            error = RestoreError("restore_sentinels_failed", "backup_id")
            error.measurements.update(counts)
            error.measurements["schema_version"] = (
                None if version is None else str(version[0])
            )
            raise error
        return {**counts, "schema_version": archive.schema_version}
    finally:
        path.unlink()


INDEXES = frozenset(
    [
        "ask_in_search_limit_default_key",
        "ask_in_search_limit_person_key",
        "ask_in_search_use_at_idx",
        "ask_in_search_use_person_at_idx",
        "recent_visit_user_at_idx",
        "warehouse_resource_reservation_day_idx",
        "warehouse_resource_pipeline_day_idx",
        "warehouse_resource_pipeline_pending_idx",
        "action_send_pending_idx",
        "action_send_waiting_idx",
        "action_send_requested_idx",
        "action_send_requester_idx",
        "action_send_effect_idx",
        "action_send_press_idx",
        "action_send_continues_idx",
        "action_send_continue_until_idx",
        "action_send_guest_idx",
        "assistant_request_waiting_idx",
        "assistant_request_press_idx",
        "assistant_request_send_idx",
        "assistant_request_expires_idx",
        "assistant_request_client_idx",
        "action_total_press_idx",
        "action_total_window_idx",
        "action_total_send_idx",
        "app_visit_opened_idx",
        "app_work_open_idx",
        "app_work_permission_idx",
        "app_work_people_idx",
        "app_work_ended_idx",
        "quality_score_day_resource_idx",
        "notification_delivery_due",
        "personal_alert_rule_owner",
        "team_alert_rule_role",
        "team_alert_change_rule",
        "notification_delivery_batch",
        "notification_delivery_review",
        "alert_message_period",
        "alert_message_event_due",
        "alert_message_event_review",
        "alert_message_event_handle",
        "alert_message_event_pending",
        "alert_message_event_fired",
        "alert_message_event_email_day_once",
        "alert_channel_event_due",
        "alert_channel_event_handle",
        "alert_channel_event_open",
        "page_preview_catalog_scope_expiry",
        "record_type_attach_idx",
        "record_type_entity_key_idx",
        "sync_request_active_uidx",
        "sync_grant_ordinal_uidx",
        "sync_quota_window_idx",
        "sync_verification_current_uidx",
        "audit_event_sync_result_uidx",
        "job_request_sync_dispatch_uidx",
        "sync_caller_invocation_uidx",
        "access_assignment_live_matcher_key",
        "access_assignment_pending_recovery_key",
        "password_link_token_digest_key",
        "password_link_live_email_key",
        "account_userId_idx",
        "audit_event_action_status_dataset_at_idx",
        "audit_event_assistant_idx",
        "audit_event_at_id_idx",
        "audit_event_guest_visit_uidx",
        "audit_event_open_prefetch_uidx",
        "audit_event_prefetch_id_idx",
        "audit_event_request_id_idx",
        "audit_event_security_totals_idx",
        "catalog_dbt_test_model_id_idx",
        "catalog_edge_model_reads_idx",
        "catalog_edge_parent_id_idx",
        "catalog_node_dataset_idx",
        "catalog_sync_latest_passed_idx",
        "catalog_node_datasets_idx",
        "catalog_node_kind_idx",
        "catalog_node_masking_idx",
        "catalog_node_metric_name_uidx",
        "catalog_node_search_tsv_idx",
        "dbt_test_result_model_id_recorded_at_idx",
        "dbt_test_result_test_id_recorded_at_idx",
        "deviceCode_expiresAt_idx",
        "embedding_usage_at_idx",
        "job_request_pending_chain_uidx",
        "job_request_chain_requested_idx",
        "job_request_chain_run_idx",
        "job_request_pending_maintenance_uidx",
        "job_request_pending_model_profile_uidx",
        "job_request_pending_rollback_uidx",
        "jwks_one_live_key",
        "oauthAccessToken_authorizationCodeId_idx",
        "oauthAccessToken_clientId_idx",
        "oauthAccessToken_refreshId_idx",
        "oauthAccessToken_sessionId_idx",
        "oauthAccessToken_userId_idx",
        "oauthClientResource_clientId_idx",
        "oauthClientResource_clientId_resourceId_uidx",
        "oauthClientResource_resourceId_idx",
        "oauthClient_userId_idx",
        "oauthConsent_clientId_idx",
        "oauthConsent_userId_idx",
        "oauthRefreshToken_authorizationCodeId_idx",
        "oauthRefreshToken_clientId_idx",
        "oauthRefreshToken_sessionId_idx",
        "oauthRefreshToken_userId_idx",
        "oauth_revocation_lookup_idx",
        "query_rate_window_start_idx",
        "query_result_expiry_idx",
        "query_result_link_result_idx",
        "query_result_owner_idx",
        "query_result_pending_idx",
        "compiled_sql_used_at_idx",
        "kept_answer_used_at_idx",
        "map_tile_set_one_uidx",
        "rate_limit_last_request_idx",
        "run_chain_started_idx",
        "run_running_idx",
        "run_started_at_idx",
        "run_step_kind_name_run_idx",
        "run_step_served_idx",
        "publish_intent_requested_at_idx",
        "answer_question_idx",
        "answer_verified_uidx",
        "pin_saved_view_idx",
        "question_asked_by_idx",
        "question_assignee_idx",
        "question_resource_idx",
        "question_status_idx",
        "notification_question_idx",
        "notification_work_idx",
        "saved_folder_parent_idx",
        "saved_item_folder_idx",
        "usage_day_resource_idx",
        "usage_read_resource_idx",
        "service_account_api_key_account_idx",
        "service_account_api_key_live_slot_uidx",
        "service_account_key_kid_uidx",
        "service_account_key_live_slot_uidx",
        "session_userId_idx",
        "verification_identifier_idx",
    ]
)
SEQUENCES = frozenset(
    [
        "audit_event_id_seq",
        "embedding_usage_id_seq",
        "run_step_id_seq",
        "team_alert_change_id_seq",
    ]
)


CONSTRAINTS = frozenset(
    {
        "audit_event_open_prefetch_check",
        "compiled_sql_key_compiler_pk",
        "kept_answer_kind_key_compiler_pk",
        "secret_report_pkey",
        "secret_report_item_container_name_pk",
        "secret_report_item_container_secret_report_container_fk",
        "map_tile_version_z_x_y_pk",
        "map_tile_version_map_tile_set_version_fk",
        "map_tile_set_pkey",
        "map_tile_set_run_id_run_id_fk",
        "password_credential_user_id_user_id_fk",
        "app_visit_pk",
        "app_visit_person_id_user_id_fk",
        "assistant_choice_pk",
        "assistant_choice_consent_id_oauth_consent_id_fk",
        "assistant_request_pkey",
        "assistant_request_person_id_user_id_fk",
        "assistant_request_send_id_action_send_id_fk",
        "sensitive_role_app_permission_role_pk",
        "sensitive_holder_person_id_app_permission_pk",
        "sensitive_holder_person_id_user_id_fk",
        "home_preference_user_id_user_id_fk",
        "recent_visit_user_id_user_id_fk",
        "action_send_binding_unique",
        "action_send_chain_id_fk",
        "action_send_continues_fk",
        "action_send_grant_audit_id_audit_event_id_fk",
        "action_send_grant_binding_fk",
        "action_send_result_pkey",
        "action_send_result_send_id_action_send_id_fk",
        "action_send_row_pkey",
        "action_send_row_send_id_action_send_id_fk",
        "action_send_wait_pkey",
        "action_send_wait_send_id_action_send_id_fk",
        "alert_check_run_id_run_id_fk",
        "alert_check_personal_rule_id_personal_alert_rule_id_fk",
        "alert_check_personal_rule_id_unique",
        "personal_alert_rule_user_id_user_id_fk",
        "saved_view_owner_page_name",
        "saved_view_user_id_user_id_fk",
        "quality_score_pkey",
        "quality_score_day_pkey",
        "quality_project_day_pkey",
        "answer_author_user_id_fk",
        "answer_question_id_question_id_fk",
        "answer_verified_by_user_id_fk",
        "pin_position_key",
        "pin_saved_view_id_saved_view_id_fk",
        "pin_user_id_user_id_fk",
        "question_asked_by_user_id_fk",
        "saved_folder_name_key",
        "saved_folder_parent_id_saved_folder_id_fk",
        "saved_folder_user_id_user_id_fk",
        "saved_item_folder_id_saved_folder_id_fk",
        "saved_item_user_id_user_id_fk",
        "alert_check_team_rule_id_team_alert_rule_id_fk",
        "alert_check_team_rule_id_unique",
        "team_alert_mute_rule_id_user_id_pk",
        "team_alert_editor_role_user_id_pk",
        "team_alert_mute_rule_id_team_alert_rule_id_fk",
        "team_alert_mute_user_id_user_id_fk",
        "team_alert_editor_user_id_user_id_fk",
        "alert_check_run_id_unique",
        "alert_follow_up_annotation_id_record_id_fk",
        "alert_follow_up_record_id_record_id_fk",
        "alert_follow_up_rule_period_group_pk",
        "audit_event_preview_actor_id_user_id_fk",
        "notification_delivery_notification_id_channel_pk",
        "notification_delivery_notification_id_notification_id_fk",
        "alert_message_pkey",
        "alert_message_recipient_user_id_user_id_fk",
        "alert_message_target",
        "alert_message_scope",
        "alert_message_event_message_id_sequence_pk",
        "alert_message_event_message_fk",
        "alert_channel_event_pk",
        "alert_channel_refusal_pk",
        "notification_follow_up_record_id_fk",
        "notification_once",
        "notification_question_id_question_id_fk",
        "notification_work_id_app_work_id_fk",
        "notification_recipient_user_id_user_id_fk",
        "notification_setting_user_id_user_id_fk",
        "record_type_record_type_name_fk",
        "record_version_record_id_record_id_fk",
        "record_version_record_id_version_pk",
        "sync_grant_request_id_unique",
        "sync_grant_audit_id_unique",
        "sync_quota_read_grant_id_unique",
        "sync_verification_audit_id_unique",
        "sync_authorization_request_source_run_id_run_id_fk",
        "sync_authorization_request_invocation_run_id_run_id_fk",
        "sync_caller_job_request_id_job_request_id_fk",
        "sync_caller_source_run_id_run_id_fk",
        "sync_caller_invocation_run_id_run_id_fk",
        "sync_grant_request_id_sync_authorization_request_id_fk",
        "sync_grant_verification_id_sync_verification_id_fk",
        "sync_grant_audit_id_audit_event_id_fk",
        "sync_quota_invocation_run_id_run_id_fk",
        "sync_quota_read_grant_id_sync_grant_id_fk",
        "sync_verification_audit_id_audit_event_id_fk",
        "audit_event_sync_grant_id_sync_grant_id_fk",
        "access_assignment_accepted_user_id_user_id_fk",
        "access_assignment_accepted_assignment_id_fk",
        "access_impersonation_actor_person_id_user_id_fk",
        "access_impersonation_target_person_id_user_id_fk",
        "access_impersonation_target_session_id_unique",
        "account_user_id_user_id_fk",
        "catalog_edge_child_id_catalog_node_id_fk",
        "catalog_edge_child_id_parent_id_edge_type_pk",
        "catalog_edge_child_id_parent_id_pk",
        "catalog_edge_parent_id_catalog_node_id_fk",
        "catalog_sync_run_id_run_id_fk",
        "dbt_test_result_run_id_run_id_fk",
        "catalog_model_test_scope_pkey",
        "catalog_model_test_scope_model_id_catalog_node_id_fk",
        "catalog_model_test_scope_sync_id_catalog_sync_id_fk",
        "catalog_model_sql_model_id_catalog_node_id_fk",
        "catalog_model_sql_pkey",
        "change_horizon_pkey",
        "change_record_pkey",
        "catalog_dbt_test_sql_test_id_catalog_dbt_test_id_fk",
        "catalog_dbt_test_sql_pkey",
        "device_code_device_code_unique",
        "device_code_oauth_client_id_oauth_client_client_id_fk",
        "device_code_session_id_session_id_fk",
        "device_code_user_code_unique",
        "device_code_user_id_user_id_fk",
        "embedding_usage_run_id_run_id_fk",
        "job_request_run_id_run_id_fk",
        "chain_limit_pkey",
        "installation_pkey",
        "oauth_access_token_client_id_oauth_client_client_id_fk",
        "oauth_access_token_refresh_id_oauth_refresh_token_id_fk",
        "oauth_access_token_session_id_session_id_fk",
        "oauth_access_token_token_unique",
        "oauth_access_token_user_id_user_id_fk",
        "oauth_client_client_id_unique",
        "oauth_client_resource_client_id_oauth_client_client_id_fk",
        "oauth_client_resource_resource_id_oauth_resource_identifier_fk",
        "oauth_client_user_id_user_id_fk",
        "oauth_consent_client_id_oauth_client_client_id_fk",
        "oauth_consent_user_id_user_id_fk",
        "oauth_refresh_token_client_id_oauth_client_client_id_fk",
        "oauth_refresh_token_session_id_session_id_fk",
        "oauth_refresh_token_token_unique",
        "oauth_refresh_token_user_id_user_id_fk",
        "oauth_resource_identifier_unique",
        "oauth_revocation_client_id_oauth_client_client_id_fk",
        "oauth_revocation_user_id_user_id_fk",
        "query_rate_bucket_principal_kind_principal_id_window_start_pk",
        "query_rate_principal_kind_principal_id_window_start_pk",
        "query_result_link_principal_fk",
        "query_result_principal_unique",
        "query_result_row_principal_fk",
        "query_result_page_export_id_page_export_id_fk",
        "query_result_row_result_id_ordinal_pk",
        "rate_limit_key_unique",
        "report_preview_report_path_role_theme_pk",
        "report_preview_run_id_run_id_fk",
        "catalog_demo_profile_binding_pkey",
        "catalog_demo_profile_binding_model_id_catalog_node_id_fk",
        "catalog_demo_profile_binding_sync_id_catalog_sync_id_fk",
        "catalog_demo_profile_binding_publication_run_id_run_id_fk",
        "catalog_model_preview_pkey",
        "catalog_model_profile_pkey",
        "catalog_model_profile_history_pkey",
        "warehouse_resource_policy_pkey",
        "warehouse_resource_usage_pkey",
        "warehouse_resource_reservation_pkey",
        "warehouse_resource_pipeline_pkey",
        "warehouse_resource_pipeline_receipt_pkey",
        "warehouse_resource_pipeline_receipt_invocation_fk",
        "catalog_model_preview_model_id_catalog_node_id_fk",
        "catalog_model_preview_sync_id_catalog_sync_id_fk",
        "catalog_model_preview_publication_run_id_run_id_fk",
        "page_preview_page_path_role_theme_pk",
        "page_preview_run_id_run_id_fk",
        "page_preview_catalog_scope_pkey",
        "page_export_requested_by_user_id_fk",
        "run_step_run_id_run_id_fk",
        "policy_tag_lineage_run_id_run_id_fk",
        "policy_tag_lineage_column_run_id_policy_tag_lineage_run_id_fk",
        "policy_tag_lineage_flag_run_id_policy_tag_lineage_run_id_fk",
        "publish_intent_run_id_run_id_fk",
        "service_account_api_key_account_service_account_name_fk",
        "service_account_api_key_key_digest_unique",
        "service_account_key_client_id_oauth_client_client_id_fk",
        "session_token_unique",
        "session_user_id_user_id_fk",
        "metric_owner_key_check",
        "metric_owner_email_check",
        "metric_owner_revision_check",
        "metric_follower_key_check",
        "metric_follower_user_id_user_id_fk",
        "metric_follower_user_id_metric_key_pk",
        "person_title_email_check",
        "person_title_title_check",
        "person_title_revision_check",
        "team_home_heading_check",
        "team_home_item_home_role_team_home_role_fk",
        "team_home_item_kind_check",
        "team_home_item_position_check",
        "team_home_item_position_key",
        "team_home_item_target_check",
        "team_home_item_target_key",
        "team_home_positive_revision_check",
        "team_home_role_check",
        "user_email_unique",
        "ask_in_search_use_provider_check",
        "ask_in_search_use_purpose_check",
        "ask_in_search_use_money_check",
        "ask_in_search_use_tokens_check",
        "ask_in_search_use_outcome_check",
        "ask_in_search_limit_scope_check",
        "ask_in_search_limit_person_check",
        "ask_in_search_limit_amount_check",
        "ask_in_search_limit_person_id_user_id_fk",
    }
) | {f"{table}_pkey" for table in TABLES}

# This predicate comes from the current core migrations, never from an archive.
OPS_ARGS_PREDICATE = r"""
CREATE FUNCTION public.ops_job_args_valid("job" text,"args" jsonb,"trigger" text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
SELECT coalesce(case when "job" in ('ops_explain','ops_disk','bench','rollback',
    'restore_test','backup','kit_preview') and jsonb_typeof("args") <> 'object'
    then false else case "job"
        when 'ops_explain' then "trigger" = 'manual'
          and jsonb_typeof("args") = 'object'
          and char_length("args"->>'target') <= 256 and (
            ("args"->>'target' ~
            '^query:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a'
            '-f]{12}$'
              and "args" ?& array['target','dataset']
              and "args" - array['target','dataset'] = '{}'::jsonb
              and jsonb_typeof("args"->'dataset') = 'string'
              and "args"->>'dataset' ~ '^(?!\.+$)[A-Za-z0-9_.-]{1,128}$')
            or ("args"->>'target' ~
            '^model:model\.[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*'
            '(\.v[0-9]+)?$'
              and "args" ? 'target' and "args" - 'target' = '{}'::jsonb))
        when 'ops_disk' then "trigger" = 'manual' and "args" = '{}'::jsonb
        when 'rollback' then "trigger" = 'manual' and ("args" = '{}'::jsonb or (
          "args" ? 'expected_run_id' and "args" - 'expected_run_id' = '{}'::jsonb
          and ("args"->'expected_run_id' = 'null'::jsonb or (
            jsonb_typeof("args"->'expected_run_id') = 'string'
            and "args"->>'expected_run_id' ~
            '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'))))
        when 'bench' then "trigger" = 'bench' and "args" ? 'scale'
          and "args" - 'scale' = '{}'::jsonb
          and case when jsonb_typeof("args"->'scale') = 'number'
            then ("args"->>'scale')::numeric > 0
                and ("args"->>'scale')::numeric <= 10 else false end
        when 'backup' then "trigger" in ('manual','schedule') and "args" = '{}'::jsonb
        when 'restore_test' then "trigger" in ('manual','schedule') and (
          ("trigger" = 'schedule' and "args" = '{}'::jsonb) or (
            "args" ? 'backup_id' and "args" - 'backup_id' = '{}'::jsonb
            and jsonb_typeof("args"->'backup_id') = 'string'
            and char_length("args"->>'backup_id') <= 80
            and "args"->>'backup_id' ~
            '^(latest|([0-9]{4}((0[13578]|1[02])(0[1-9]|[12][0-9]|3[01])|'
            '(0[469]|11)(0[1-9]|[12][0-9]|30)|02(0[1-9]|1[0-9]|2[0-8]))|('
            '[0-9]{2}(0[48]|[2468][048]|[13579][26])|([02468][048]|[13579'
            '][26])00)0229)T([01][0-9]|2[0-3])[0-5][0-9][0-5][0-9]Z-[0-9a'
            '-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'))
        when 'kit_preview' then "trigger" = 'manual' and "args" ? 'target'
          and "args" - array['target','sizes'] = '{}'::jsonb
          and jsonb_typeof("args"->'target') = 'string'
          and char_length("args"->>'target') <= 200
          and "args"->>'target' ~ '^[A-Za-z0-9_][A-Za-z0-9_./\[\]-]{0,199}$'
          and "args"->>'target' !~ '(^|/)(\.{1,2})?(/|$)'
          and (not "args" ? 'sizes' or (
            jsonb_typeof("args"->'sizes') = 'array'
            and jsonb_array_length("args"->'sizes') between 1 and 4
            and "args"->'sizes' <@
            '["1920x1080","1280x800","768x1024","375x812"]'::jsonb))
        else true end end, false);
$$;
"""


# A pipe bounds actual input even when the jobs-owned file grows after fstat.
BOUNDED_CIPHERTEXT = """
import hashlib, os, sys
remaining = int(sys.argv[3])
digest = hashlib.sha256()
with os.fdopen(int(sys.argv[1]), "rb") as source:
    while block := source.read(min(65536, remaining + 1)):
        if len(block) > remaining:
            sys.exit(1)
        remaining -= len(block)
        digest.update(block)
        sys.stdout.buffer.write(block)
if digest.hexdigest() != sys.argv[2]:
    sys.exit(1)
"""

# CHECK helpers come from reviewed core SQL, never the archive.
ACCESS_PREDICATES = r"""
-- Immutable shape helpers keep element validation in the database.
create function public.access_fold(value text) returns text
language sql immutable strict set search_path = pg_catalog, public
as $$ select translate(value,
  'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') $$;
-- PostgreSQL's locale whitespace differs from the project format's JavaScript regex.
create function public.access_has_space(value text) returns boolean
language sql immutable strict set search_path = pg_catalog, public
as $$ select value ~
  U&'[\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]' $$;
create function public.access_valid_roles(value text[]) returns boolean
language sql immutable strict set search_path = pg_catalog, public
as $$ select coalesce(array_ndims(value) = 1 and cardinality(value) > 0
  and not exists (select from unnest(value) role
    where role is null or role !~ '^[a-z][a-z0-9_]*$'), false) $$;
create function public.access_valid_attributes(value jsonb) returns boolean
language plpgsql immutable strict set search_path = pg_catalog, public as $$
declare item jsonb;
begin
  if jsonb_typeof(value) <> 'object' then return false; end if;
  for item in select v from jsonb_each(value) entry(k,v) loop
    if jsonb_typeof(item) = 'number' then
      if abs(item::numeric) > 9007199254740991 then return false; end if;
    elsif jsonb_typeof(item) <> 'array' then return false;
    elsif exists(select from jsonb_array_elements(item) element
      where jsonb_typeof(element) <> 'string') then return false; end if;
  end loop;
  return true;
end $$;
create function public.access_valid_matcher(
  email text, domain text, idp_group text) returns boolean
language sql immutable set search_path = pg_catalog, public as $$
  select num_nonnulls(email, domain, idp_group) = 1
    and (email is null or (email ~ '^[^@]+@[^@]+\.[^@]+$'
      and not public.access_has_space(email)))
    and (domain is null or (domain ~ '^[a-z0-9-]+(\.[a-z0-9-]+)+$'
      and domain not in ('gmail.com','googlemail.com','outlook.com','hotmail.com',
        'live.com','msn.com','yahoo.com','icloud.com','me.com','aol.com','proton.me',
        'protonmail.com','gmx.com','gmx.de','web.de','mail.com','yandex.com',
        'qq.com','163.com')))
    and (idp_group is null or (idp_group <> ''
      and not public.access_has_space(left(idp_group,1))
      and not public.access_has_space(right(idp_group,1))
      and idp_group !~ U&'[\000A\000D\2028\2029]'))
$$;
"""

# The curation table CHECK must exist before pg_restore adds its constraints.
CURATION_HEADING_PREDICATE = r"""
create function public.curation_valid_heading(value text) returns boolean
language sql immutable strict set search_path = pg_catalog, public as $$
  select length(value) between 1 and 80 and value !~ '[[:cntrl:]]' and exists(
    select from pg_catalog.regexp_split_to_table(value,'') as letters(letter)
    where not public.access_has_space(letter))
$$;
"""

NOTIFICATION_TIMEZONE_PREDICATE = (
    "create function public.notification_timezone_valid(zone text) returns boolean\n"
    """\
language sql stable set search_path=pg_catalog as $$
  select case when zone='UTC' then true
    else exists(select from pg_timezone_names where name=zone) end
$$;"""
)


SYNC_PREDICATES = """create function public.sync_limits_valid(limits jsonb) returns bool
language sql immutable set search_path=pg_catalog,pg_temp as $$
  select coalesce(case when jsonb_typeof(limits)='object' then case when
    limits ?& array['max_rows','max_bytes','max_requests','max_attempts_24h','min_int\
erval_seconds','max_bytes_24h','timeout_seconds']
    and limits - array['max_rows','max_bytes','max_requests','max_attempts_24h','min_\
interval_seconds','max_bytes_24h','timeout_seconds']='{}'::jsonb
    and not exists(select from jsonb_each(limits) as entry where jsonb_typeof(entry.v\
alue)!='number' or entry.value::text !~ '^[0-9]{1,9}$')
    then (limits->>'max_rows')::numeric between 1 and 2000
    and (limits->>'max_bytes')::numeric between 1 and 524288
    and (limits->>'max_requests')::numeric between 1 and 32
    and (limits->>'max_attempts_24h')::numeric between 1 and 96
    and (limits->>'min_interval_seconds')::numeric between 900 and 86400
    and (limits->>'max_bytes_24h')::numeric between 1 and 67108864
    and (limits->>'timeout_seconds')::numeric between 1 and 600
    else false end else false end,false)
$$;
create function public.sync_job_args_valid(args jsonb, cause text) returns boolean
language sql immutable set search_path=pg_catalog,pg_temp as $$
  select coalesce(jsonb_typeof(args)='object' and octet_length(args::text)<=16384
    and cause in ('manual','schedule')
    and (not (args ? 'dry_run') or (args->'dry_run'='true'::jsonb and args->>'mode'='d\
iscard'))
    and args ?& array['sync_name','definition_digest','source_run_id']
    and args - array['sync_name','definition_digest','source_run_id','mode','failed_ru\
n_id','dry_run']='{}'::jsonb
    and jsonb_typeof(args->'sync_name')='string' and args->>'sync_name' ~ '^[a-z][a-z0\
-9_]{0,62}$'
    and jsonb_typeof(args->'definition_digest')='string' and args->>'definition_digest\
' ~ '^[0-9a-f]{64}$'
    and jsonb_typeof(args->'source_run_id')='string' and args->>'source_run_id' ~ '^[0\
-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and (not (args ? 'mode') or (jsonb_typeof(args->'mode')='string' and args->>'mode'\
 in ('run','resume','discard','preview')))
    and case coalesce(args->>'mode','run') when 'run' then not (args ? 'failed_run_id'\
)
      when 'preview' then true else args ? 'failed_run_id' end
    and (not (args ? 'failed_run_id') or (jsonb_typeof(args->'failed_run_id')='string'
      and args->>'failed_run_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[\
0-9a-f]{12}$'))
    and (cause!='schedule' or args - array['sync_name','definition_digest','source_run\
_id']='{}'::jsonb),false)
$$;
create function public.sync_masks_valid(masks jsonb, granted text[]) returns boolean
language sql immutable set search_path=pg_catalog,pg_temp as $$
  select coalesce(jsonb_typeof(masks)='object' and octet_length(masks::text)<=32768
    and not exists(select from jsonb_each(masks) as entry(column_name,spec)
      where not (entry.column_name=any(granted))
        or jsonb_typeof(entry.spec)!='object'
        or entry.spec - array['mask','round_step'] != '{}'::jsonb
        or coalesce(entry.spec->>'mask','') not in ('sha256','sha256_number','round','n\
ull','constant','last4','year')
        or case when entry.spec->>'mask'='round'
          then jsonb_typeof(entry.spec->'round_step') is distinct from 'number'
            or (entry.spec->>'round_step') !~ '^[1-9][0-9]{0,30}$'
          else entry.spec ? 'round_step' end),false)
$$;"""

# catalog_node_policy_tags_check calls these, so they precede its table. Like
# the migration each pins its search_path and names its peer by schema, so the
# check resolves under pg_restore's empty search_path.
POLICY_TAG_PREDICATES = """\
create function public.catalog_policy_tag_names(tags jsonb) returns boolean
  language sql immutable strict parallel safe
  set search_path = pg_catalog, public as $$
  select case when jsonb_typeof(tags) <> 'array' then false else not exists (
    select 1 from jsonb_array_elements(tags) as tag
     where case when jsonb_typeof(tag) = 'string'
       then (tag #>> '{}') !~ '^[a-z][a-z0-9_]{0,62}$' else true end
  ) end
$$;
create function public.catalog_policy_tag_maps(tags jsonb) returns boolean
  language sql immutable strict parallel safe
  set search_path = pg_catalog, public as $$
  select case when jsonb_typeof(tags) <> 'object' then false else not exists (
    select 1 from jsonb_each(tags) as entry(measure, names)
     where not public.catalog_policy_tag_names(names)
  ) end
$$;
create function public.catalog_policy_tag_keys(tags jsonb) returns boolean
  language sql immutable strict parallel safe
  set search_path = pg_catalog, public as $$
  select case when jsonb_typeof(tags) <> 'object' then false else not exists (
    select 1 from jsonb_object_keys(tags) as tag where tag !~ '^[a-z][a-z0-9_]{0,62}$'
  ) end
$$;"""

# personal_alert_rule and team_alert_rule check their filters, breakdown and limit of
# messages with these, so they precede both tables. The text is the migrations' own
# (0143 and 0150).
ALERT_FILTER_PREDICATES = r"""create function public.alert_filters_valid(filters jsonb) returns boolean
language sql immutable parallel safe set search_path=pg_catalog as $$
  select case
    when jsonb_typeof(filters) is distinct from 'array' or jsonb_array_length(filters)>5 or octet_length(filters::text)>4096
      or jsonb_array_length(jsonb_path_query_array(filters,'strict $[*] ? (@.type() == "object" && @.field.type() == "string" && @.field like_regex "^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$" && !(@.field like_regex "^.{201}") && @.values.type() == "array" && @.values.size() >= 1 && @.values.size() <= 20 && !exists(@.values[*] ? (!(@.type() == "string" || @.type() == "boolean" || (@.type() == "number" && @ <= 1e308 && @ >= -1e308)))) && !exists(@.values[*] ? (@.type() == "string" && (@ == "" || @ like_regex "^.{201}" flag "s" || @ like_regex "[\\x01-\\x1f\\x7f-\\x9f]"))) && !exists(@.keyvalue() ? (@.key != "field" && @.key != "values")))'::jsonpath))<>jsonb_array_length(filters)
      then false
    -- A text value refuses, anywhere in it, what a budget split value refuses
    -- that renders as nothing or reorders the text around it: general
    -- categories Cf and Co, fillers, braille blank and variation selectors
    -- (the ranges of 0107, Unicode 16.0.0). A value that looks like "DK" is "DK".
    -- Spaces stay: a stored value may hold one, and a filter must match it.
    else coalesce((select count(distinct entry->>'field')=count(*) and bool_and((select count(distinct value)=count(*)
          and not bool_or(jsonb_typeof(value)='string' and (value#>>'{}') collate pg_catalog.pg_unicode_fast ~ U&'[\00AD\034F\0600-\0605\061C\06DD\070F\0890-\0891\08E2\115F-\1160\17B4-\17B5\180B-\180F\200B-\200F\202A-\202E\2060-\206F\2800\3164\E000-\F8FF\FE00-\FE0F\FEFF\FFA0\FFF9-\FFFB\+0110BD\+0110CD\+013430-\+01343F\+01BCA0-\+01BCA3\+01D173-\+01D17A\+0E0000-\+0E007F\+0E0100-\+0E01EF\+0F0000-\+0FFFFD\+100000-\+10FFFD]')
        from jsonb_array_elements(entry->'values') value))
      from jsonb_array_elements(filters) entry),true)
  end
$$;
create function public.alert_field_valid(field text) returns boolean
language sql immutable parallel safe set search_path=pg_catalog as $$
  select field ~ '^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$' and length(field)<=200
$$;
create function public.alert_max_messages_valid(max_messages jsonb) returns boolean
language sql immutable parallel safe set search_path=pg_catalog as $$
  select coalesce(case when jsonb_typeof(max_messages)='object' then
    jsonb_typeof(max_messages->'count')='number' and max_messages->>'count' ~ '^([1-9][0-9]?|100)$'
      and jsonb_typeof(max_messages->'per')='string' and max_messages->>'per' in ('day','week','month')
      and (max_messages - array['count','per'])='{}'::jsonb end,false)
$$;"""  # noqa: E501 - the migration's own text, byte for byte
