import json
import os
import re
import selectors
import subprocess
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import cast

import psycopg
import pytest
import yaml
from jobs.backup_security_test import compare_schema, fresh_recovery_server
from psycopg.abc import PQGen
from restore_server_support import (
    assert_sandbox_clean,
    capped_sandbox,
    recovery_database,
    sandbox_admin_url,
    sandbox_logs,
    sandbox_memory,
    sandbox_state,
    worker_network,
    worker_state,
)
from restore_support import forge_body
from runner_support import REPOSITORY, clear_run_state
from testkit.compose_memory import memory_mib
from testkit.postgres import (
    PASSWORDS,
    Database,
    container_name,
    docker,
    joined,
    migrate,
)

from metrics_book.project import Project
from metrics_book_runner.context import JobContext
from metrics_book_runner.restore import (
    ACCESS_PREDICATES,
    ALERT_FILTER_PREDICATES,
    POLICY_TAG_PREDICATES,
    SYNC_PREDICATES,
)


def test_restore_access_predicates_match_migrated_functions(database: Database) -> None:
    query = """select proname, pg_get_functiondef(p.oid)
        from pg_proc p join pg_namespace n on n.oid=p.pronamespace
        where n.nspname='public' and proname = any(%s) order by proname"""
    names = [
        "access_fold",
        "access_has_space",
        "access_valid_roles",
        "access_valid_attributes",
        "access_valid_matcher",
    ]
    with psycopg.connect(database.url("migrator")) as connection:
        migrated = connection.execute(query, (names,)).fetchall()
        assert len(migrated) == 5
        try:
            connection.execute(
                """drop function public.access_fold(text),
                public.access_has_space(text), public.access_valid_roles(text[]),
                public.access_valid_attributes(jsonb),
                public.access_valid_matcher(text,text,text) cascade"""
            )
            connection.execute(ACCESS_PREDICATES)
            assert connection.execute(query, (names,)).fetchall() == migrated
            # A plausible locale-sensitive replacement must fail the same comparison.
            connection.execute(
                """create or replace function public.access_fold(value text)
                returns text
                language sql immutable strict set search_path = pg_catalog, public
                as $$ select lower(value) $$"""
            )
            with pytest.raises(AssertionError):
                assert connection.execute(query, (names,)).fetchall() == migrated
        finally:
            connection.rollback()


def test_restore_sync_predicates_match_migrated_functions(database: Database) -> None:
    query = """select proname, pg_get_functiondef(p.oid) from pg_proc p
        join pg_namespace n on n.oid=p.pronamespace where n.nspname='public'
        and proname in ('sync_limits_valid','sync_job_args_valid','sync_masks_valid')
        order by proname"""
    with psycopg.connect(database.url("migrator")) as connection:
        assert len(migrated := connection.execute(query).fetchall()) == 3
        connection.execute("""drop function public.sync_limits_valid(jsonb),
            public.sync_job_args_valid(jsonb,text),
            public.sync_masks_valid(jsonb,text[]) cascade""")
        connection.execute(SYNC_PREDICATES)
        assert connection.execute(query).fetchall() == migrated
        connection.rollback()


def test_restore_policy_tag_predicates_match_migrated_functions(
    database: Database,
) -> None:
    query = """select proname, pg_get_functiondef(p.oid) from pg_proc p
        join pg_namespace n on n.oid=p.pronamespace where n.nspname='public'
        and proname in ('catalog_policy_tag_names','catalog_policy_tag_maps',
            'catalog_policy_tag_keys') order by proname"""
    with psycopg.connect(database.url("migrator")) as connection:
        assert len(migrated := connection.execute(query).fetchall()) == 3
        connection.execute("""drop function public.catalog_policy_tag_names(jsonb),
            public.catalog_policy_tag_maps(jsonb),
            public.catalog_policy_tag_keys(jsonb) cascade""")
        connection.execute(POLICY_TAG_PREDICATES)
        assert connection.execute(query).fetchall() == migrated
        connection.rollback()


def test_restore_alert_filter_predicates_match_migrated_functions(
    database: Database,
) -> None:
    query = """select proname, pg_get_functiondef(p.oid) from pg_proc p
        join pg_namespace n on n.oid=p.pronamespace where n.nspname='public'
        and proname in ('alert_filters_valid','alert_field_valid',
            'alert_max_messages_valid') order by proname"""
    with psycopg.connect(database.url("migrator")) as connection:
        assert len(migrated := connection.execute(query).fetchall()) == 3
        connection.execute("""drop function public.alert_filters_valid(jsonb),
            public.alert_field_valid(text),
            public.alert_max_messages_valid(jsonb) cascade""")
        connection.execute(ALERT_FILTER_PREDICATES)
        assert connection.execute(query).fetchall() == migrated
        connection.rollback()


@pytest.fixture(scope="module")
def isolated_restore_server(server: Database) -> Iterator[Database]:
    # Other job suites intentionally leave extra archive tables in their source.
    # This fixture exercises the exact reviewed app archive on its own server.
    with fresh_recovery_server() as isolated:
        migrate(isolated)
        yield isolated


@pytest.fixture(scope="module")
def restore_server_on_worker_network(
    isolated_restore_server: Database, sandbox_server: Database
) -> Iterator[None]:
    with joined(worker_network(sandbox_server), isolated_restore_server):
        yield


@pytest.fixture
def database(
    isolated_restore_server: Database,
    sandbox_server: Database,
    restore_server_on_worker_network: None,
    monkeypatch: pytest.MonkeyPatch,
) -> Database:
    with psycopg.connect(isolated_restore_server.url("migrator")) as connection:
        connection.execute(
            "truncate action_send_grant,action_send_result,action_send_row,\n"
            "action_send_wait,\n"
            "assistant_request,action_send,\n"
            "sync_verification,audit_event,sync_authorization_request,\n"
            "sync_caller,sync_grant,sync_quota,alert_check,run,run_step,dbt_test_result,\n"
            "policy_tag_lineage,policy_tag_lineage_flag,\n"
            "policy_tag_lineage_column,publish_intent,\n"
            "catalog_dbt_test,catalog_dbt_test_sql,catalog_model_test_scope,\n"
            "job_request,report_preview,\n"
            "page_preview,map_tile,map_tile_set,\n"
            "catalog_model_preview,catalog_demo_profile_binding,\n"
            "catalog_sync, embedding_usage,team_home_item,team_home"
        )
    monkeypatch.setenv("DATABASE_URL", isolated_restore_server.url("jobs_rw"))
    return RestoreDatabase(
        isolated_restore_server.container,
        isolated_restore_server.port,
        isolated_restore_server.operator_port,
        sandbox=sandbox_server,
    )


@dataclass(frozen=True)
class RestoreDatabase(Database):
    sandbox: Database = field(kw_only=True)


@pytest.fixture(scope="module")
def sandbox_server(server: Database, restore_image: str) -> Iterator[Database]:
    with capped_sandbox(restore_image) as sandbox:
        yield sandbox


@pytest.fixture
def sandbox(sandbox_server: Database, monkeypatch: pytest.MonkeyPatch) -> Database:
    monkeypatch.setenv(
        "RESTORE_DATABASE_URL",
        sandbox_server.url("restore_owner").replace(
            "/metrics_book", "/restore_sandbox"
        ),
    )
    monkeypatch.setenv("RESTORE_ADMIN_DATABASE_URL", sandbox_admin_url(sandbox_server))
    return sandbox_server


@pytest.fixture
def sandbox_login(sandbox: Database, monkeypatch: pytest.MonkeyPatch) -> str:
    url = sandbox.url("restore_owner").replace("/metrics_book", "/restore_sandbox")
    monkeypatch.setenv("RESTORE_DATABASE_URL", url)
    return url


@pytest.fixture(scope="session")
def restore_image(runner_image: str) -> str:
    return runner_image


@pytest.mark.parametrize("refused", [True, False], ids=["restore_owner", "jobs_rw"])
def test_between_case_checks_detect_role_settings(
    sandbox: Database, refused: bool
) -> None:
    change = "alter role jobs_rw set work_mem='1MB'"
    reset = "alter role jobs_rw reset all"
    if refused:
        change = "alter role restore_owner set work_mem='1MB'"
        reset = "alter role restore_owner reset all"
    baseline = sandbox_state(sandbox)
    with psycopg.connect(sandbox_admin_url(sandbox), autocommit=True) as admin:
        try:
            admin.execute(change)
            with pytest.raises(AssertionError) if refused else nullcontext():
                assert_sandbox_clean(sandbox)
            assert sandbox_state(sandbox) != baseline
        finally:
            admin.execute(reset)
    assert_sandbox_clean(sandbox)
    assert sandbox_state(sandbox) == baseline


@pytest.mark.parametrize("case", ["worker-process", "worker-file"])
def test_shared_worker_refuses_case_residue(
    restore_image: str, database: Database, project: Project, case: str
) -> None:
    with pytest.raises(AssertionError, match=f"{case} left a dirty worker") as failure:
        scenario(restore_image, database, project, [case])
    assert "verified" not in str(failure.value)


@pytest.mark.parametrize("case", ["sandbox-residue", "sandbox-table-residue"])
def test_shared_family_refuses_sandbox_residue(
    restore_image: str,
    database: Database,
    project: Project,
    sandbox: Database,
    case: str,
) -> None:
    try:
        with pytest.raises(AssertionError) as failure:
            scenario(restore_image, database, project, [case])
        messages = str(failure.value).splitlines()
        assert messages[0].startswith(f"{case} left a dirty sandbox")
        assert "verified started with a dirty sandbox" in str(failure.value)
    finally:
        with psycopg.connect(
            sandbox_admin_url(sandbox), dbname="restore_sandbox", autocommit=True
        ) as admin:
            admin.execute("alter role jobs_rw reset all")
            admin.execute("drop table if exists public.residue_probe")


def scenario(
    image: str,
    database: Database,
    project: Project,
    case: str | list[str],
    recovery: Database | None = None,
    worker: str | None = None,
) -> None:
    # Loopback is trusted by the image. A network route exercises SCRAM passwords.
    settings = {role: database.container_url(role) for role in PASSWORDS}
    assert isinstance(database, RestoreDatabase)
    if case in ("sandbox-residue", "sandbox-table-residue"):
        with psycopg.connect(
            sandbox_admin_url(database.sandbox), dbname="restore_sandbox"
        ) as admin:
            if case == "sandbox-residue":
                admin.execute("alter role jobs_rw set work_mem='1MB'")
            else:
                admin.execute("create table public.residue_probe (id integer)")
        return
    settings["restore_owner"] = database.sandbox.url("restore_owner").replace(
        "127.0.0.1:" + str(database.sandbox.port), "restore_sandbox:5432"
    )
    settings["sandbox_postgres"] = sandbox_admin_url(database.sandbox).replace(
        "127.0.0.1:" + str(database.sandbox.port), "restore_sandbox:5432"
    )
    if recovery is not None:
        settings["recovery"] = recovery.container_url("migrator")
    arguments = [
        "docker",
        "run",
        "--rm",
        "--interactive",
        "--name",
        container_name() + "_restore_case",
        "--network",
        worker_network(database.sandbox),
        "--network",
        database.sandbox.container + "_net",
        "--volumes-from",
        database.sandbox.container + ":ro",
        "--group-add=999",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--ulimit=core=1",
        "--memory=224m",
        # No swap, so the worker's bound is 224 MiB on every host.
        "--memory-swap=224m",
        "--user=1001:1000",
        "--tmpfs=/tmp:size=32m,uid=1001,gid=1000,mode=0700",
        "--mount",
        f"type=bind,source={project.root},target=/project,readonly",
        "--mount",
        f"type=bind,source={REPOSITORY / 'stack/runner/src'},target=/runner,readonly",
        "--mount",
        f"type=bind,source={REPOSITORY / 'apps/cli/src'},target=/cli,readonly",
        "--mount",
        "type=bind,source="
        f"{REPOSITORY / 'stack/runner/tests/restore_support.py'},"
        "target=/restore_support.py,readonly",
        "--mount",
        f"type=bind,source={REPOSITORY / 'docs/operations/backup-restore.md'},"
        "target=/recovery-doc.md,readonly",
        "--env=PYTHONPATH=/runner:/cli",
        "--entrypoint=/app/.venv/bin/python",
        image,
        "/restore_support.py",
        case if isinstance(case, str) else "family",
    ]
    if isinstance(case, list):
        name = container_name() + "_restore_case"
        failures = []
        remaining = iter([*case, "verified"])
        try:
            subprocess.run(
                launch := [
                    *arguments[:2],
                    "--detach",
                    *arguments[3:-2],
                    "-c",
                    "import time; time.sleep(86400)",
                ],
                capture_output=True,
                check=True,
            )
            worker_baseline = worker_state(name)
            baseline = sandbox_state(database.sandbox)
            for item in remaining:
                print(f"restore_case={item}", flush=True)
                proof = HOSTILE_LOG_PROOF.get(item, "")
                before = sandbox_logs(database.sandbox).count(proof) if proof else 0
                try:
                    assert_sandbox_clean(database.sandbox)
                    assert sandbox_state(database.sandbox) == baseline
                except Exception as error:
                    failures.append(f"{item} started with a dirty sandbox: {error}")
                try:
                    clear_run_state(database)
                    scenario(image, database, project, item, worker=name)
                    if proof:
                        assert sandbox_logs(database.sandbox).count(proof) > before
                except Exception as error:
                    failures.append(f"{item}: {error}")
                    if isinstance(error, subprocess.TimeoutExpired):
                        try:
                            docker("kill", name)
                        except Exception as cleanup:
                            failures.append(f"{item} worker kill: {cleanup}")
                try:
                    assert_sandbox_clean(database.sandbox)
                    assert sandbox_state(database.sandbox) == baseline
                except Exception as error:
                    failures.append(f"{item} left a dirty sandbox: {error}")
                try:
                    assert worker_state(name) == worker_baseline
                except Exception as error:
                    failures.append(f"{item} left a dirty worker: {error}")
                    subprocess.run(
                        ["docker", "rm", "--force", name],
                        capture_output=True,
                        check=True,
                    )
                    subprocess.run(launch, capture_output=True, check=True)
                    worker_baseline = worker_state(name)
        except Exception as error:
            failures.append(f"worker recovery: {error}")
            failures.extend(f"{item} not run: worker unavailable" for item in remaining)
        finally:
            try:
                docker("rm", "--force", name)
            except Exception as error:
                failures.append(f"worker cleanup: {error}")
        assert not failures, "\n".join(failures)
        return
    if worker is not None:
        arguments = [
            "docker",
            "exec",
            "--interactive",
            worker,
            "/app/.venv/bin/python",
            "/restore_support.py",
            case,
            "shared",
        ]
    if case == "startup-retry":
        docker("stop", "--time=2", database.sandbox.container)
        process = subprocess.Popen(
            arguments,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            assert process.stdin is not None and process.stdout is not None
            process.stdin.write(json.dumps(settings).encode())
            process.stdin.close()
            process.stdin = None
            with selectors.DefaultSelector() as selector:
                selector.register(process.stdout, selectors.EVENT_READ)
                assert selector.select(120), (
                    "worker did not observe the stopped sandbox"
                )
                assert process.stdout.readline().strip() == b"sandbox_down_seen"
            docker("start", database.sandbox.container)
            output, errors = process.communicate(timeout=120)
            result = subprocess.CompletedProcess(
                arguments, process.returncode, output, errors
            )
        finally:
            docker("start", database.sandbox.container)
            if process.poll() is None:
                docker("stop", "--time=2", container_name() + "_restore_case")
                process.communicate(timeout=120)
    else:
        result = subprocess.run(
            arguments,
            input=json.dumps(settings).encode(),
            capture_output=True,
            # Two inner 720-second runs plus archive setup must fit inside this.
            timeout=1680,
            check=False,
        )
    assert result.returncode == 0, result.stderr.decode(
        errors="replace"
    ) + result.stdout.decode(errors="replace")
    if case in {
        "restore",
        "schedule",
        "normal",
        "disk",
        "disk-floor",
        "killed-worker",
        "cleanup-locks",
    }:
        evidence = (
            REPOSITORY
            / ".metrics_book/state"
            / f"{container_name()}_restore-memory-{case}.txt"
        )
        evidence.parent.mkdir(parents=True, exist_ok=True)
        evidence.write_bytes(result.stdout)
        print(result.stdout.decode(errors="replace").strip())


def test_restore_refuses_live_targets_before_decryption(
    restore_image: str,
    database: Database,
    project: Project,
) -> None:
    scenario(restore_image, database, project, "live")


def test_current_access_schema_passes_the_trusted_restore_inventory(
    isolated_restore_server: Database,
) -> None:
    from metrics_book_runner.restore import selected_toc

    # Runner fixtures apply SQL directly; deployed API archives include Drizzle.
    with psycopg.connect(isolated_restore_server.url("migrator")) as connection:
        connection.execute("create schema if not exists drizzle")
        connection.execute("""create table if not exists drizzle.__drizzle_migrations
            (id serial primary key, hash text not null, created_at bigint)""")
        constraints = {
            row[0]
            for row in connection.execute("""select conname from pg_constraint
                where conrelid in ('public.team_home'::regclass,
                    'public.team_home_item'::regclass)""").fetchall()
        }
        assert {
            "team_home_role_check",
            "team_home_heading_check",
            "team_home_positive_revision_check",
            "team_home_item_position_check",
            "team_home_item_kind_check",
            "team_home_item_target_check",
            "team_home_item_home_role_team_home_role_fk",
            "team_home_item_position_key",
            "team_home_item_target_key",
        } <= constraints
    archive = subprocess.run(
        [
            "docker",
            "exec",
            isolated_restore_server.container,
            "pg_dump",
            "--username=postgres",
            "--format=custom",
            "--schema-only",
            "metrics_book",
        ],
        capture_output=True,
        check=True,
    ).stdout
    inventory = subprocess.run(
        [
            "docker",
            "exec",
            "-i",
            isolated_restore_server.container,
            "pg_restore",
            "--list",
        ],
        input=archive,
        capture_output=True,
        check=True,
    ).stdout
    access_functions = (
        b"sync_job_enqueue_guard",
        b"access_person",
        b"access_event",
        b"access_refusal",
        b"access_apply",
        b"access_read",
        b"access_pause",
        b"access_apply_answered",
        b"access_apply_change",
        b"access_change_before",
        b"access_change_people",
        b"access_change_preview",
        b"access_change_standing",
        b"access_other_admins",
        b"access_standing",
        b"access_suspended_admins",
        b"access_admin_suspended_since",
        b"access_sensitive_change",
        b"access_sensitive_follow",
        b"access_sensitive_gained",
        b"access_sensitive_record",
        b"access_sensitive_set",
        b"access_sensitive_settle",
        b"access_sensitive_tell",
        b"access_admit_person",
        b"access_preview",
        b"curation_valid_heading",
        b"curation_cap",
        b"curation_snapshot",
        b"curation_apply",
        b"curation_read",
        b"curation_refusal",
        b"record_apply",
        b"action_send_take",
        b"action_send_recover",
        b"notification_timezone_valid",
        b"notification_delivery_take",
        b"alert_message_take",
        b"alert_message_release",
        b"delivery_reconcile",
        b"page_export_claim",
    )
    for name in access_functions:
        assert b"FUNCTION public " + name + b"(" in inventory
    assert (
        sum(
            b"FUNCTION public access_person(" in line for line in inventory.splitlines()
        )
        == 2
    )
    selected = selected_toc(inventory)
    for name in access_functions:
        assert b"FUNCTION public " + name + b"(" not in selected
    for view in (b"record_published", b"action_send_pending"):
        entry = b"VIEW public " + view + b" migrator"
        assert entry in inventory
        assert entry not in selected
    # 0026 archives contain this function; the trusted list accepts and skips its body.
    assert b"FUNCTION public prune_anonymous_history()" in inventory
    assert b"FUNCTION public prune_anonymous_history()" not in selected
    for table, trigger in (
        (b"team_home", b"access_state_first"),
        (b"team_home_item", b"access_state_first"),
        (b"team_home_item", b"team_home_item_cap"),
    ):
        entry = b"TRIGGER public " + table + b" " + trigger + b" migrator"
        assert entry in inventory
        assert entry not in selected
    for table in (
        b"access_assignment",
        b"access_state",
        b"access_impersonation",
        b"team_home",
        b"team_home_item",
        b"record_type",
        b"record",
        b"record_version",
        b"alert_check",
        b"alert_follow_up",
        b"notification",
        b"notification_delivery",
        b"notification_setting",
        b"alert_message",
        b"alert_message_event",
        b"alert_channel_event",
        b"alert_channel_refusal",
        b"chain_limit",
        b"installation",
        b"action_send",
        b"action_send_grant",
        b"app_work",
        b"paused",
        b"sensitive_role",
        b"sensitive_holder",
        b"delivery_configuration",
    ):
        assert b"TABLE public " + table + b" migrator" in selected
    for name in (
        b"team_home_item_home_role_team_home_role_fk",
        b"team_home_item_position_key",
        b"team_home_item_target_key",
    ):
        assert name in selected


def test_access_restore_retains_assignments_and_state_without_impersonation(
    restore_image: str,
    project: Project,
    sandbox: Database,
) -> None:
    with fresh_recovery_server() as source:
        migrate(source)
        with psycopg.connect(source.url("migrator")) as connection:
            connection.execute("""insert into public."user"
                (id,name,email,provider,email_verified_at_sign_in,updated_at)
                values ('restore-actor','Actor','actor@example.com','oidc',true,now()),
                ('restore-target','Target','target@example.com','oidc',true,now())""")
            connection.execute("""insert into public.session
                (id,user_id,token,updated_at,expires_at) values
                ('restore-actor-session','restore-actor','synthetic-actor',
                 now(),now()+interval '1 day'),
                ('restore-target-session','restore-target','synthetic-target',
                 now(),now()+interval '1 day')""")
            connection.execute("""insert into public.access_assignment
                (email,provider,roles,attributes,created_by,accepted_user_id,accepted_at)
                values ('actor@example.com','oidc','{admin}','{"region":["DK"]}',
                'operator','restore-actor',now())""")
            connection.execute("""insert into public.access_impersonation
                (actor_person_id,target_person_id,actor_session_id,target_session_id,expires_at)
                values ('restore-actor','restore-target','restore-actor-session',
                'restore-target-session',now()+interval '15 minutes')""")
        restored = RestoreDatabase(
            source.container, source.port, source.operator_port, sandbox=sandbox
        )
        with joined(worker_network(sandbox), source):
            scenario(restore_image, restored, project, "access")


def test_real_restore_checks_sentinels_then_cleans_sandbox(
    restore_image: str,
    database: Database,
    project: Project,
    tmp_path: Path,
) -> None:
    # The restore scenario queues its own plain sync request
    # (restore_support.py), so this one run proves the ordinary form and the
    # discard preview's survival together.
    with psycopg.connect(database.url("migrator")) as connection:
        row = connection.execute("""insert into job_request(job,args,requested_by)
            values('sync',jsonb_build_object('sync_name','orders',
                'definition_digest',repeat('b',64),'source_run_id',gen_random_uuid(),
                'mode','discard','failed_run_id',gen_random_uuid(),'dry_run',true),
                'synthetic') returning id""").fetchone()
        assert row is not None
        request = row[0]
    assert isinstance(database, RestoreDatabase)
    with (
        fresh_recovery_server() as recovery,
        joined(worker_network(database.sandbox), recovery),
    ):
        scenario(restore_image, database, project, "restore", recovery)
        compared = compare_schema(database, recovery, tmp_path)
        assert compared.returncode == 0, compared.stdout + compared.stderr
        with psycopg.connect(recovery.url("migrator")) as connection:
            assert connection.execute(
                "select args->'dry_run' from job_request where id=%s", (request,)
            ).fetchone() == (True,)
            # pg_restore checks this row under an empty search_path.
            assert connection.execute(
                "select attrs->'measure_policy_tags' from catalog_node "
                "where id='model:restore_tagged'"
            ).fetchone() == ({"amount": ["pii"]},)
            for statement in (
                "update record set entity_key='changed'",
                "delete from record",
                "update record_version set hidden=true",
                "delete from record_version",
                # Include FK dependents so the append-only trigger, rather
                # than PostgreSQL's truncate dependency check, refuses this.
                "truncate record,record_version,alert_follow_up,"
                "notification,notification_delivery",
                "truncate record_type,record,record_version,alert_follow_up,"
                "notification,notification_delivery",
                "delete from record_type where name='restore_entity'",
            ):
                with (
                    pytest.raises(psycopg.errors.InsufficientPrivilege) as failure,
                    connection.transaction(),
                ):
                    connection.execute(statement)
                assert failure.value.diag.constraint_name == "record_insert_only"
            for statement in (
                """insert into record(type,entity_key,created_by,created_by_kind)
                    values ('restore_entity','new','operator','person')""",
                """insert into record_version(record_id,version,fields,author)
                    select id,99,'{}','operator' from record
                    where type='restore_attached'""",
            ):
                with (
                    pytest.raises(psycopg.Error) as validation_failure,
                    connection.transaction(),
                ):
                    connection.execute(statement)
                assert validation_failure.value.sqlstate == "MBR01"
        with (
            psycopg.connect(recovery.url("audit_writer")) as connection,
            pytest.raises(psycopg.errors.InsufficientPrivilege),
        ):
            connection.execute("""insert into audit_event(request_id,principal_kind,
                principal_id,action,resource_kind,resource_id,decision,via)
                values (gen_random_uuid(),'person','operator','record_create',
                'record','reserved','allow','api')""")


def test_schedule_selects_latest_complete_backup(
    restore_image: str,
    database: Database,
    project: Project,
) -> None:
    (project.root / "jobs").mkdir()
    (project.root / "jobs/restore_test.py").write_text(
        "raise RuntimeError('project job executed')"
    )
    scenario(restore_image, database, project, "schedule")


def test_restore_refuses_unsafe_work(
    restore_image: str, database: Database, project: Project
) -> None:
    scenario(
        restore_image,
        database,
        project,
        [
            "corrupt",
            "age-integrity",
            "hostile",
            "hostile-constraint",
            "symlink",
            "traversal",
            "wrong-role",
            "membership",
            "elevated",
            "ownership",
            "cross-connect",
            "missing",
            "counts",
            "timeout",
            "toc-bound",
            "input-bound",
            "identity",
            "queues",
        ],
    )


def test_forged_bodies_cannot_survive_into_the_next_restore(
    restore_image: str, database: Database, project: Project
) -> None:
    scenario(
        restore_image,
        database,
        project,
        [
            "forged-setting",
            "forged-grant",
            "forged-session",
            "forged-password",
            "forged-owner",
            "forged-dbo-table",
            "forged-dbo-function",
        ],
    )


@pytest.mark.parametrize("control", [b"\f", b"\r", b"\t", b"\x7f", b"\xc2\x85"])
def test_toc_refuses_control_characters(control: bytes) -> None:
    from metrics_book_runner.restore import RestoreError, selected_toc

    with pytest.raises(RestoreError, match="restore_toc_refused"):
        selected_toc(b"; comment" + control + b"1; 0 1 TABLE public run migrator\n")


def test_large_migration_hash_is_bounded(
    restore_image: str, database: Database, project: Project
) -> None:
    scenario(restore_image, database, project, "forged-hash")


def test_unconfigured_worker_leaves_restore_request_queued(
    restore_image: str, database: Database, project: Project
) -> None:
    scenario(restore_image, database, project, "unconfigured")


@pytest.mark.parametrize("provider", ["env", "sops", "infisical"])
def test_unconfigured_worker_waits_unhealthy_and_protects_its_environment(
    restore_image: str,
    provider: str,
) -> None:
    name = container_name() + "_unconfigured"
    process = subprocess.Popen(
        [
            "docker",
            "run",
            "--rm",
            "--name",
            name,
            "--network=none",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--ulimit=core=1",
            "--user=1001:1000",
            "--tmpfs=/tmp:size=32m,uid=1001,gid=1000,mode=0700",
            "--mount",
            f"type=bind,source={REPOSITORY / 'stack/runner/src'},"
            "target=/runner,readonly",
            "--env=PYTHONPATH=/runner",
            "--env=MB_SECRETS_PROVIDER=" + provider,
            "--env=PROJECT_ROOT=/missing-project",
            "--memory=128m",
            "--entrypoint=/usr/local/bin/with_secrets.sh",
            restore_image,
            "restore",
            "--",
            "mbr",
            "restore-worker",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    observed_errors = bytearray()
    try:
        assert process.stderr is not None
        with selectors.DefaultSelector() as ready:
            ready.register(process.stderr, selectors.EVENT_READ)
            deadline = time.monotonic() + 120
            while b"restore_configuration_required" not in observed_errors:
                assert process.poll() is None and time.monotonic() < deadline
                if ready.select(0.2):
                    message = process.stderr.read1(4096)
                    assert message
                    observed_errors.extend(message)
        # Staying alive while unconfigured is the subject of this hold.
        time.sleep(1)
        assert process.poll() is None
        protected = subprocess.run(
            [
                "docker",
                "exec",
                name,
                "python",
                "-c",
                "import pathlib,subprocess,sys; "
                "assert not pathlib.Path('/tmp/restore-ready').exists(); "
                "p=subprocess.run([sys.executable,'-c',"
                "\"open('/proc/1/environ','rb').read()\"],capture_output=True); "
                "assert p.returncode!=0 and b'PermissionError' in p.stderr",
            ],
            capture_output=True,
            check=False,
        )
        assert protected.returncode == 0, protected.stderr.decode()
        health = subprocess.run(
            ["docker", "exec", name, "test", "-f", "/tmp/restore-ready"],
            capture_output=True,
            check=False,
        )
        assert health.returncode == 1
    finally:
        if process.poll() is None:
            subprocess.run(
                ["docker", "stop", "--time=5", name], capture_output=True, check=True
            )
        output, errors = process.communicate(timeout=120)
        errors = bytes(observed_errors) + errors
    assert not output
    assert errors.count(b"restore_configuration_required") == 1
    assert b"restore" in errors and b"mb secrets init" in errors


def test_only_restore_holds_decryption_secrets_and_sandbox_mounts() -> None:
    services = yaml.safe_load((REPOSITORY / "stack/compose.yml").read_text())[
        "services"
    ]
    restore = services["restore"]
    assert restore["networks"] == ["data", "restore_sandbox"]
    assert restore["command"] == ["mbr", "restore-worker"]
    assert restore["entrypoint"] == ["with_secrets.sh", "restore", "--"]
    assert restore["healthcheck"]["test"] == ["CMD", "test", "-f", "/tmp/restore-ready"]
    assert restore["user"] == "1001:1000" and restore["read_only"]
    assert restore["group_add"] == ["999"]
    assert restore["depends_on"]["restore_sandbox"]["required"] is False
    assert restore["cap_drop"] == ["ALL"]
    assert restore["ulimits"]["core"] == 1
    assert restore["tmpfs"] == ["/tmp:size=32m,uid=1001,gid=1000,mode=0700"]
    limits = [
        service["deploy"]["resources"]["limits"]["memory"]
        for service in services.values()
    ]
    memory_total = sum(memory_mib(value) for value in limits)
    assert memory_total == 7968 and memory_total < 8192
    assert restore["deploy"]["resources"]["limits"]["memory"] == "320m"
    mounts = restore["volumes"]
    assert len(mounts) == 2
    assert mounts[1] == {
        "type": "volume",
        "source": "restore_pgdata",
        "target": "/sandbox",
        "read_only": True,
    }
    assert mounts[0]["target"] == "/data/backups" and mounts[0]["read_only"]
    core = yaml.safe_load(
        (REPOSITORY / "apps/cli/src/metrics_book/secrets/core.yml").read_text()
    )
    for name in (
        "BACKUP_AGE_IDENTITY",
        "RESTORE_DATABASE_URL",
        "RESTORE_ADMIN_DATABASE_URL",
        "RESTORE_REQUEST_DATABASE_URL",
    ):
        assert next(secret for secret in core if secret["name"] == name)["used_by"] == [
            "restore"
        ]
        assert all(
            name not in service.get("environment", {})
            for key, service in services.items()
            if key != "restore"
        )


def test_development_identity_belongs_only_to_restore(tmp_path: Path) -> None:
    from metrics_book.dev.stack import write_restore_identity

    path = write_restore_identity(tmp_path)
    before = path.read_bytes()
    assert write_restore_identity(tmp_path).read_bytes() == before
    names = {line.partition(b"=")[0] for line in before.splitlines()}
    assert {b"BACKUP_AGE_IDENTITY", b"BACKUP_AGE_RECIPIENT"} == names
    assert path.stat().st_mode & 0o777 == 0o600
    values = dict(line.split(b"=", 1) for line in before.splitlines())
    derived = subprocess.run(
        ["age-keygen", "-y"],
        input=values[b"BACKUP_AGE_IDENTITY"],
        capture_output=True,
        check=True,
    )
    assert derived.stdout.strip() == values[b"BACKUP_AGE_RECIPIENT"]
    overlay = yaml.safe_load((REPOSITORY / "stack/dev/compose.dev.yml").read_text())
    for name, service in overlay["services"].items():
        assert ("BACKUP_AGE_IDENTITY" in service.get("environment", {})) == (
            name == "restore"
        )


def test_sandbox_check_predicate_matches_the_core_migration() -> None:
    from metrics_book_runner.restore import OPS_ARGS_PREDICATE

    original = None
    for migration in sorted(
        (REPOSITORY / "apps/api/drizzle").glob("[0-9]*.sql"), reverse=True
    ):
        original = re.search(
            r"CREATE(?: OR REPLACE)? FUNCTION public.ops_job_args_valid.*?\$\$;",
            migration.read_text(),
            re.S,
        )
        if original is not None:
            break
    assert original is not None
    normalized = re.sub(r"'\s*\n\s*'", "", OPS_ARGS_PREDICATE)
    reviewed = original[0].replace("CREATE OR REPLACE FUNCTION", "CREATE FUNCTION", 1)
    assert "".join(normalized.split()) == "".join(reviewed.split())


def test_restore_predicate_accepts_current_rollback_and_refuses_malformed_args(
    database: Database, sandbox: Database
) -> None:
    from metrics_book_runner.restore import OPS_ARGS_PREDICATE

    expected = {"expected_run_id": "50f0d235-7495-4000-8000-000000000002"}
    with psycopg.connect(database.url("jobs_rw")) as source:
        source.execute(
            "insert into job_request(job,args,trigger,requested_by) "
            "values ('rollback',%s::jsonb,'manual','restore_fixture')",
            (json.dumps(expected),),
        )
        source.rollback()
    cases = [
        ({}, "manual"),
        (expected, "manual"),
        ({"expected_run_id": None}, "manual"),
        ({"expected_run_id": "invalid"}, "manual"),
        ({**expected, "extra": True}, "manual"),
        (expected, "schedule"),
    ]
    with psycopg.connect(
        sandbox.url("restore_owner"), dbname="restore_sandbox"
    ) as connection:
        connection.execute(OPS_ARGS_PREDICATE)
        results = [
            connection.execute(
                "select public.ops_job_args_valid('rollback',%s::jsonb,%s)",
                (json.dumps(args), trigger),
            ).fetchone()
            for args, trigger in cases
        ]
        connection.rollback()
    assert results == [(True,), (True,), (True,), (False,), (False,), (False,)]


# Real DDL leaves rows with owners DROP OWNED restore_owner cannot reach.
CATALOG_RESIDUES = {
    "pg_class": ("create table public.residue(x int)", "drop table public.residue"),
    "pg_proc": (
        "create function public.residue() returns int language sql as 'select 1'",
        "drop function public.residue()",
    ),
    "pg_type": (
        "create type public.residue as enum ('synthetic')",
        "drop type public.residue",
    ),
    "pg_operator": (
        "create operator public.=== (function=pg_catalog.int4eq, "
        "leftarg=int, rightarg=int)",
        "drop operator public.=== (int,int)",
    ),
    "pg_opclass": (
        "create operator class public.residue for type int using "
        "btree as operator 1 < (int,int), function 1 "
        "pg_catalog.btint4cmp(int,int)",
        "drop operator family public.residue using btree cascade",
    ),
    "pg_opfamily": (
        "create operator family public.residue using btree",
        "drop operator family public.residue using btree",
    ),
    "pg_collation": (
        'create collation public.residue from pg_catalog."C"',
        "drop collation public.residue",
    ),
    "pg_conversion": (
        "create conversion public.residue for 'UTF8' to 'LATIN1' from "
        "pg_catalog.utf8_to_iso8859_1",
        "drop conversion public.residue",
    ),
    "pg_ts_config": (
        "create text search configuration public.residue (copy=pg_catalog.simple)",
        "drop text search configuration public.residue",
    ),
    "pg_ts_dict": (
        "create text search dictionary public.residue (template=pg_catalog.simple)",
        "drop text search dictionary public.residue",
    ),
    "pg_ts_parser": (
        "create text search parser public.residue "
        "(start=pg_catalog.prsd_start, "
        "gettoken=pg_catalog.prsd_nexttoken, end=pg_catalog.prsd_end, "
        "lextypes=pg_catalog.prsd_lextype, "
        "headline=pg_catalog.prsd_headline)",
        "drop text search parser public.residue",
    ),
    "pg_ts_template": (
        "create text search template public.residue "
        "(init=pg_catalog.dsimple_init, "
        "lexize=pg_catalog.dsimple_lexize)",
        "drop text search template public.residue",
    ),
    "pg_statistic_ext": (
        "create table public.residue_input(x int,y int); create "
        "statistics public.residue on x,y from public.residue_input",
        "drop table public.residue_input cascade",
    ),
    "pg_largeobject_metadata": (
        "select pg_catalog.lo_create(424242); alter large object "
        "424242 owner to pg_database_owner",
        "select pg_catalog.lo_unlink(424242)",
    ),
    "pg_default_acl": (
        "alter default privileges for role pg_database_owner grant "
        "select on tables to public",
        "alter default privileges for role pg_database_owner revoke "
        "select on tables from public",
    ),
    "pg_cast": (
        "create cast (int as date) without function",
        "drop cast (int as date)",
    ),
    "pg_transform": (
        "create function public.residue(internal) returns internal "
        "language internal immutable as 'int4recv'; "
        "create transform for int language plpgsql "
        "(from sql with function public.residue(internal))",
        "drop transform for int language plpgsql; drop function "
        "public.residue(internal)",
    ),
    "pg_language": (
        "create language residue handler pg_catalog.plpgsql_call_handler",
        "drop language residue",
    ),
    "pg_am": (
        "create access method residue type index handler pg_catalog.bthandler",
        "drop access method residue",
    ),
    "pg_extension": ("create extension citext", "drop extension citext"),
    "pg_foreign_data_wrapper": (
        "create foreign data wrapper residue",
        "drop foreign data wrapper residue",
    ),
    "pg_foreign_server": (
        "create foreign data wrapper residue; create server residue "
        "foreign data wrapper residue",
        "drop foreign data wrapper residue cascade",
    ),
    "pg_event_trigger": (
        "create function public.residue() returns event_trigger "
        "language plpgsql as 'begin end'; create event trigger "
        "residue on ddl_command_end execute function public.residue()",
        "drop event trigger residue; drop function public.residue()",
    ),
    "pg_publication": ("create publication residue", "drop publication residue"),
    "pg_subscription": (
        "create subscription residue connection 'host=127.0.0.1 "
        "dbname=synthetic' publication residue with "
        "(connect=false,create_slot=false,slot_name=NONE)",
        "drop subscription residue",
    ),
    "pg_namespace": ("create schema residue", "drop schema residue"),
}


@pytest.mark.parametrize("catalog", CATALOG_RESIDUES)
def test_clean_refuses_user_objects_regardless_of_owner(
    sandbox: Database,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
    catalog: str,
) -> None:
    from metrics_book_runner.restore import USER_OBJECTS, RestoreError, clean, target

    sandbox_url = sandbox.url("restore_owner").replace(
        "/metrics_book", "/restore_sandbox"
    )
    monkeypatch.setenv("RESTORE_DATABASE_URL", sandbox_url)
    setup, teardown = CATALOG_RESIDUES[catalog]
    try:
        with psycopg.connect(
            sandbox.url("postgres"), dbname="restore_sandbox", autocommit=True
        ) as admin:
            admin.execute(setup)
            # Catalogs with owner fields can use another owner without a shared
            # dependency. This catches the actual pg_database_owner bypass.
            if catalog == "pg_class":
                admin.execute("alter table public.residue owner to pg_database_owner")
            elif catalog == "pg_proc":
                admin.execute(
                    "alter function public.residue() owner to pg_database_owner"
                )
        connection, _ = target()
        try:
            assert catalog in {
                row[0] for row in connection.execute(USER_OBJECTS).fetchall()
            }
            with pytest.raises(RestoreError, match="restore_target_refused"):
                clean(context, connection)
        finally:
            connection.close()
    finally:
        with psycopg.connect(
            sandbox.url("postgres"), dbname="restore_sandbox", autocommit=True
        ) as admin:
            admin.execute(teardown)


def test_worker_startup_ends_orphaned_restore_backend(
    restore_image: str, database: Database, project: Project
) -> None:
    scenario(restore_image, database, project, "startup")


def test_restore_fixture_has_no_tables_from_other_jobs(
    database: Database, server: Database
) -> None:
    with psycopg.connect(server.url("migrator"), autocommit=True) as shared:
        shared.execute("create table public.restore_other_job_fixture(value text)")
    try:
        with psycopg.connect(database.url("migrator")) as connection:
            assert connection.execute(
                "select to_regclass('public.restore_other_job_fixture')"
            ).fetchone() == (None,)
    finally:
        with psycopg.connect(server.url("migrator"), autocommit=True) as shared:
            shared.execute("drop table public.restore_other_job_fixture")


OWNER_OPERATIONS = [
    "alter table public.nonowner_probe owner to pg_database_owner",
    "alter large object 100 owner to pg_database_owner",
    "comment on schema public is 'synthetic residue'",
    "comment on database restore_sandbox is 'synthetic residue'",
    "select pg_catalog.pg_restore_relation_stats('schemaname','pg_catalog',"
    "'relname','pg_description','relpages',424242::integer)",
    "alter default privileges for role pg_database_owner "
    "grant select on tables to public",
    "alter database restore_sandbox set work_mem='1MB'",
    "set role pg_database_owner",
    "set role restore_sandbox_access",
    # DROP OWNED by the login cannot reach anything the group owns.
    "alter table public.nonowner_probe owner to restore_sandbox_access",
    "alter large object 100 owner to restore_sandbox_access",
    # Query text survives cleanup, so the next run's login must not read it.
    "select query from public.pg_stat_statements",
    "select query from public.pg_stat_statements(true)",
]


@pytest.mark.parametrize("statement", OWNER_OPERATIONS)
def test_initializer_denies_database_owner_operations(
    sandbox: Database, statement: str
) -> None:
    with psycopg.connect(
        sandbox.url("restore_owner"), dbname="restore_sandbox"
    ) as connection:
        connection.execute("create table public.nonowner_probe(x int)")
        connection.execute("select pg_catalog.lo_from_bytea(100,'synthetic')")
        try:
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                connection.execute(statement)
        finally:
            connection.rollback()


def test_clean_refuses_low_oid_large_object(
    sandbox: Database, context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book_runner.restore import RestoreError, clean, target

    monkeypatch.setenv(
        "RESTORE_DATABASE_URL",
        sandbox.url("restore_owner").replace("/metrics_book", "/restore_sandbox"),
    )
    with psycopg.connect(
        sandbox.url("postgres"), dbname="restore_sandbox", autocommit=True
    ) as admin:
        admin.execute("select pg_catalog.lo_from_bytea(100,'synthetic')")
    try:
        connection, _ = target()
        with connection, pytest.raises(RestoreError, match="restore_target_refused"):
            clean(context, connection)
    finally:
        with psycopg.connect(
            sandbox.url("postgres"), dbname="restore_sandbox", autocommit=True
        ) as admin:
            admin.execute("select pg_catalog.lo_unlink(100)")


def test_clean_refuses_other_roles_invisible_backend_type(
    sandbox: Database, context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book_runner.restore import RestoreError, clean, target

    monkeypatch.setenv(
        "RESTORE_DATABASE_URL",
        sandbox.url("restore_owner").replace("/metrics_book", "/restore_sandbox"),
    )
    with psycopg.connect(sandbox_admin_url(sandbox), autocommit=True) as admin:
        admin.execute("grant connect on database restore_sandbox to jobs_rw")
        other = psycopg.connect(
            sandbox.url("jobs_rw"), dbname="restore_sandbox", autocommit=True
        )
        admin.execute("revoke connect on database restore_sandbox from jobs_rw")
    try:
        connection, _ = target()
        with connection:
            assert connection.execute(
                "select backend_type,usesysid is not null "
                "from pg_catalog.pg_stat_activity where pid=%s",
                (other.info.backend_pid,),
            ).fetchone() == (None, True)
            with pytest.raises(RestoreError, match="restore_target_refused"):
                clean(context, connection)
        assert other.execute("select current_user").fetchone() == ("jobs_rw",)
    finally:
        other.close()


@pytest.mark.parametrize("case", ["startup-dirty", "startup-down"])
def test_unsafe_worker_waits_unhealthy_without_taking_a_request(
    restore_image: str, database: Database, project: Project, case: str
) -> None:
    scenario(restore_image, database, project, case)


def test_worker_restarts_after_an_interrupted_restore_and_cleanup_removes_it(
    restore_image: str,
    database: Database,
    project: Project,
    context: JobContext,
    sandbox_login: str,
) -> None:
    from metrics_book_runner.restore import clean, target

    # The worker dying midway leaves restored tables behind. That needs the next
    # locked cleanup, never an operator reset.
    scenario(restore_image, database, project, "startup-interrupted")
    connection, _ = target()
    with connection:
        assert connection.execute(
            "select to_regclass('public.interrupted') is not null"
        ).fetchone() == (True,)
        clean(context, connection)
        assert connection.execute(
            "select to_regclass('public.interrupted')"
        ).fetchone() == (None,)


def test_worker_restart_ends_a_running_archive_behind_a_moved_role_boundary(
    restore_image: str, database: Database, project: Project
) -> None:
    # The archive's backend outlives a SIGKILL and writes to the disk live Postgres
    # shares, and its ALTER ROLE makes target() refuse. Only the admin login ends it.
    scenario(restore_image, database, project, "killed-worker")


def test_honest_cleanup_stays_under_the_nominal_lock_budget(
    restore_image: str, database: Database, project: Project
) -> None:
    scenario(restore_image, database, project, "cleanup-locks")


def test_final_cleanup_accepts_the_connect_timeout_the_login_allows(
    sandbox: Database, context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book_runner.restore import final_cleanup

    monkeypatch.setenv(
        "RESTORE_ADMIN_DATABASE_URL", sandbox_admin_url(sandbox) + "?connect_timeout=5"
    )
    session = psycopg.connect(os.environ["RESTORE_DATABASE_URL"], autocommit=True)
    try:
        pid = session.info.backend_pid
        session.pgconn.send_query(b"select pg_catalog.pg_sleep(900)")
        session.pgconn.flush()
        final_cleanup(context, time.monotonic() + 120)
        with psycopg.connect(sandbox_admin_url(sandbox), autocommit=True) as admin:
            assert admin.execute(
                "select count(*) from pg_stat_activity where pid=%s", (pid,)
            ).fetchone() == (0,)
    finally:
        session.close()


def test_final_cleanup_keeps_time_to_confirm_sessions_ended_after_a_slow_clean(
    sandbox: Database, context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book_runner import restore

    clock = [0.0]
    monkeypatch.setattr(
        restore, "time", SimpleNamespace(monotonic=lambda: clock[0], sleep=time.sleep)
    )

    def slow_clean(context: JobContext, connection: psycopg.Connection) -> None:
        # Consume the allotted work window without depending on host scheduling.
        clock[0] += restore._within_job(60)

    confirmations: list[float] = []
    terminate = restore.terminate

    def recording_terminate() -> None:
        confirmations.append(restore._within_job(restore.FINAL_CONFIRM_SECONDS))
        terminate()

    monkeypatch.setattr(restore, "clean", slow_clean)
    monkeypatch.setattr(restore, "terminate", recording_terminate)
    restore.final_cleanup(context, 8)
    assert confirmations == [4, 4]


# The login's only way into the sandbox is one membership. Each change here moves
# that boundary, and target() must refuse it before any archive is decrypted.
ROLE_BOUNDARY = {
    "group-with-set": (
        "grant restore_sandbox_access to restore_owner with set true",
        "grant restore_sandbox_access to restore_owner with set false",
    ),
    "group-with-admin": (
        "grant restore_sandbox_access to restore_owner with admin true",
        "revoke admin option for restore_sandbox_access from restore_owner",
    ),
    "group-without-inherit": (
        "grant restore_sandbox_access to restore_owner with inherit false",
        "grant restore_sandbox_access to restore_owner with inherit true",
    ),
    # A direct grant lets this login connect, which only the membership check stops.
    "group-without-inherit-and-a-direct-grant": (
        "grant restore_sandbox_access to restore_owner with inherit false; "
        "grant connect on database restore_sandbox to restore_owner",
        "revoke connect on database restore_sandbox from restore_owner; "
        "grant restore_sandbox_access to restore_owner with inherit true",
    ),
    "group-can-log-in": (
        "alter role restore_sandbox_access login",
        "alter role restore_sandbox_access nologin",
    ),
    "group-elevated": (
        "alter role restore_sandbox_access createdb",
        "alter role restore_sandbox_access nocreatedb",
    ),
    "group-setting": (
        "alter role restore_sandbox_access set work_mem='1MB'",
        "alter role restore_sandbox_access reset all",
    ),
    "group-has-a-parent": (
        "grant pg_read_all_data to restore_sandbox_access",
        "revoke pg_read_all_data from restore_sandbox_access",
    ),
    "group-has-a-second-member": (
        "grant restore_sandbox_access to jobs_rw",
        "revoke restore_sandbox_access from jobs_rw",
    ),
    "login-has-a-second-membership": (
        "grant pg_read_all_data to restore_owner",
        "revoke pg_read_all_data from restore_owner",
    ),
    "admin-can-log-in": (
        "alter role restore_admin login",
        "alter role restore_admin nologin",
    ),
    "admin-elevated": (
        "alter role restore_admin createrole",
        "alter role restore_admin nocreaterole",
    ),
    "admin-has-a-member": (
        "grant restore_admin to jobs_rw",
        "revoke restore_admin from jobs_rw",
    ),
    "database-owned-by-login": (
        "alter database restore_sandbox owner to restore_owner",
        "alter database restore_sandbox owner to restore_admin",
    ),
    "database-owned-by-another-role": (
        "alter database restore_sandbox owner to migrator",
        "alter database restore_sandbox owner to restore_admin",
    ),
    # NOLOGIN and not elevated, so only the owner's name stops this one. The login
    # would inherit every owner right. Changing the owner merges the group's grant
    # into the owner's entry, so the undo has to grant it again.
    "database-owned-by-the-group": (
        "alter database restore_sandbox owner to restore_sandbox_access",
        "alter database restore_sandbox owner to restore_admin; "
        "grant connect, temporary on database restore_sandbox "
        "to restore_sandbox_access",
    ),
    "login-setting": (
        "alter role restore_owner set work_mem='1MB'",
        "alter role restore_owner reset all",
    ),
    "login-setting-in-database": (
        "alter role restore_owner in database restore_sandbox set work_mem='1MB'",
        "alter role restore_owner in database restore_sandbox reset all",
    ),
    "database-setting": (
        "alter database restore_sandbox set work_mem='1MB'",
        "alter database restore_sandbox reset all",
    ),
}


@pytest.mark.parametrize("case", ROLE_BOUNDARY)
def test_target_refuses_a_moved_role_boundary(
    sandbox: Database, sandbox_login: str, case: str
) -> None:
    from metrics_book_runner.restore import SANDBOX_IS_CLEAN, RestoreError, target

    change, undo = ROLE_BOUNDARY[case]
    with psycopg.connect(sandbox_admin_url(sandbox), autocommit=True) as admin:
        admin.execute(change)
        try:
            with pytest.raises(RestoreError, match="restore_target_refused"):
                target()
        finally:
            admin.execute(undo)
    connection, _ = target()
    with connection:
        assert connection.execute(SANDBOX_IS_CLEAN).fetchone() == (True,)


# State DROP OWNED cannot remove and no honest restore makes. A failed GRANT still
# rewrites its row, turning a NULL ACL into its explicit default, one readable bit
# per object. Each case's undo needs the administrator, as an operator reset does.
LEFT_BEHIND = {
    "function-acl-by-grant": (
        "restore_owner",
        "grant execute on function pg_catalog.now() to jobs_rw",
        "update pg_catalog.pg_proc set proacl=null "
        "where oid='pg_catalog.now()'::regprocedure",
    ),
    "function-acl-by-revoke": (
        "restore_owner",
        "revoke execute on function pg_catalog.now() from public",
        "update pg_catalog.pg_proc set proacl=null "
        "where oid='pg_catalog.now()'::regprocedure",
    ),
    "extension-function-acl": (
        "restore_owner",
        "revoke execute on function public.vector_dims(public.vector) from public",
        "update pg_catalog.pg_proc set proacl=null "
        "where oid='public.vector_dims(public.vector)'::regprocedure",
    ),
    "type-acl": (
        "restore_owner",
        "grant usage on type public.vector to jobs_rw",
        "update pg_catalog.pg_type set typacl=null where oid='public.vector'::regtype",
    ),
    "type-acl-by-revoke": (
        "restore_owner",
        "revoke usage on type pg_catalog.text from public",
        "update pg_catalog.pg_type set typacl=null "
        "where oid='pg_catalog.text'::regtype",
    ),
    "language-acl": (
        "restore_owner",
        "grant usage on language plpgsql to jobs_rw",
        "update pg_catalog.pg_language set lanacl=null where lanname='plpgsql'",
    ),
    "temporary-namespace": (
        "restore_owner",
        "create temp table synthetic_temp(value text)",
        "do $$ declare name text; begin for name in select nspname "
        "from pg_catalog.pg_namespace where nspname ~ '^pg_(toast_)?temp_[0-9]+$' "
        "loop execute format('drop schema %I', name); end loop; end $$",
    ),
    "database-acl-public": (
        "postgres",
        "grant connect on database restore_sandbox to public",
        "revoke connect on database restore_sandbox from public",
    ),
    "database-acl-group-loses-temp": (
        "postgres",
        "revoke temporary on database restore_sandbox from restore_sandbox_access",
        "grant temporary on database restore_sandbox to restore_sandbox_access",
    ),
    "public-acl-public-create": (
        "postgres",
        "grant create on schema public to public",
        "revoke create on schema public from public",
    ),
    "public-owner": (
        "postgres",
        "alter schema public owner to restore_owner",
        "alter schema public owner to pg_database_owner",
    ),
}


@pytest.mark.parametrize("case", LEFT_BEHIND)
def test_clean_refuses_state_drop_owned_cannot_remove(
    sandbox: Database, context: JobContext, sandbox_login: str, case: str
) -> None:
    from metrics_book_runner.restore import RestoreError, clean, target

    actor, leave, undo = LEFT_BEHIND[case]
    with psycopg.connect(
        sandbox.url(actor), dbname="restore_sandbox", autocommit=True
    ) as session:
        session.execute(leave)
    try:
        connection, _ = target()
        with connection, pytest.raises(RestoreError, match="restore_target_refused"):
            clean(context, connection)
    finally:
        with psycopg.connect(
            sandbox.url("postgres"), dbname="restore_sandbox", autocommit=True
        ) as admin:
            admin.execute(undo)
            assert admin.execute("select to_regtype('public.vector')").fetchone() == (
                "vector",
            )
    connection, _ = target()
    with connection:
        clean(context, connection)


def test_clean_fails_as_a_driver_error_on_a_cast_drop_owned_cannot_remove(
    sandbox: Database, context: JobContext, sandbox_login: str
) -> None:
    from metrics_book_runner.restore import clean, target

    # The job reports a driver error as restore_sandbox_failed, not as a refusal, and
    # the operations doc says so.
    with psycopg.connect(sandbox_login, autocommit=True) as session:
        session.execute("create type public.synthetic_cast as enum('a')")
        session.execute("create cast (public.synthetic_cast as text) with inout")
    try:
        connection, _ = target()
        with (
            connection,
            pytest.raises(psycopg.errors.DependentObjectsStillExist),
        ):
            clean(context, connection)
    finally:
        with psycopg.connect(
            sandbox.url("postgres"), dbname="restore_sandbox", autocommit=True
        ) as admin:
            admin.execute("drop cast (public.synthetic_cast as text)")
            admin.execute("drop type public.synthetic_cast")
    connection, _ = target()
    with connection:
        clean(context, connection)


def test_each_session_check_refuses_another_roles_session(
    sandbox: Database, sandbox_login: str
) -> None:
    from metrics_book_runner.restore import (
        SANDBOX_IS_CLEAN,
        RestoreError,
        end_other_sessions,
        target,
    )

    connection, _ = target()
    with connection:
        assert connection.execute(SANDBOX_IS_CLEAN).fetchone() == (True,)
        with psycopg.connect(
            sandbox_admin_url(sandbox),
            autocommit=True,
        ) as admin:
            admin.execute("grant connect on database restore_sandbox to jobs_rw")
            other = psycopg.connect(
                sandbox.url("jobs_rw"), dbname="restore_sandbox", autocommit=True
            )
            admin.execute("revoke connect on database restore_sandbox from jobs_rw")
        with other:
            assert connection.execute(SANDBOX_IS_CLEAN).fetchone() == (False,)
            with pytest.raises(RestoreError, match="restore_target_refused"):
                end_other_sessions(connection)
            assert other.execute("select current_user").fetchone() == ("jobs_rw",)


def test_clean_removes_the_statistics_and_comments_of_restored_rows(
    sandbox: Database, context: JobContext, sandbox_login: str
) -> None:
    from metrics_book_runner.restore import clean, target

    planted = """select
        (select count(*) from pg_catalog.pg_statistic where
            coalesce(stavalues1::text,'')||coalesce(stavalues2::text,'')||
            coalesce(stavalues3::text,'') ~ 'synthetic residue'),
        (select count(*) from pg_catalog.pg_description
            where description='synthetic residue')"""
    with psycopg.connect(sandbox_login, autocommit=True) as session:
        session.execute("create table public.statistics_probe(value text)")
        session.execute(
            "insert into public.statistics_probe "
            "select 'synthetic residue' from generate_series(1,100)"
        )
        session.execute("analyze public.statistics_probe")
        session.execute(
            "comment on table public.statistics_probe is 'synthetic residue'"
        )
    # The administrator's session must end first, or cleanup refuses it.
    with psycopg.connect(
        sandbox.url("postgres"), dbname="restore_sandbox", autocommit=True
    ) as admin:
        assert admin.execute(planted).fetchone() == (1, 1)
    connection, _ = target()
    with connection:
        clean(context, connection)
    with psycopg.connect(
        sandbox.url("postgres"), dbname="restore_sandbox", autocommit=True
    ) as admin:
        assert admin.execute(planted).fetchone() == (0, 0)


# These catalogs have no user OID census: compare their existing rows instead.
INERT_STATE = """select
    (select array_agg((objoid,classoid,objsubid,description)::text order by
        objoid,classoid,objsubid) from pg_catalog.pg_description),
    (select array_agg((objoid,classoid,description)::text order by objoid,classoid)
        from pg_catalog.pg_shdescription),
    (select array_agg((oid,proacl)::text order by oid) from pg_catalog.pg_proc),
    (select array_agg((oid,typacl)::text order by oid) from pg_catalog.pg_type),
    (select array_agg((oid,lanacl)::text order by oid) from pg_catalog.pg_language),
    (select datacl::text from pg_catalog.pg_database where datname=current_database())
"""
# Autoanalyze can rewrite catalog statistics at any moment, so these two compare
# what the login tried to plant rather than the whole row.
PLANTED_STATISTICS = """select
    (select count(*) from pg_catalog.pg_statistic where
        coalesce(stavalues1::text,'')||coalesce(stavalues2::text,'')||
        coalesce(stavalues3::text,'') ~ 'synthetic residue'),
    (select count(*) from pg_catalog.pg_class where relpages=424242)
"""
# Each of these runs and is refused or changes nothing, so cleanup must pass.
INERT_OPERATIONS = [
    "comment on role restore_owner is 'synthetic residue'",
    "comment on extension vector is 'synthetic residue'",
    "comment on function pg_catalog.now() is 'synthetic residue'",
    "comment on schema pg_catalog is 'synthetic residue'",
    "comment on language plpgsql is 'synthetic residue'",
    "grant temporary on database restore_sandbox to restore_owner",
    "revoke temporary on database restore_sandbox from restore_owner",
    "grant connect on database restore_sandbox to jobs_rw",
    "revoke connect on database restore_sandbox from restore_sandbox_access",
    "grant create on schema public to public",
    "revoke usage on schema public from public",
    "alter default privileges grant select on tables to public",
    "select pg_catalog.pg_restore_attribute_stats('schemaname','pg_catalog',"
    "'relname','pg_description','attname','description','inherited',false,"
    "'null_frac',0.125::real,'avg_width',7::integer,'n_distinct',-1::real,"
    "'most_common_vals','{synthetic residue}'::text,"
    "'most_common_freqs','{0.5}'::real[])",
    "select pg_catalog.pg_restore_relation_stats('schemaname','pg_catalog',"
    "'relname','pg_description','relpages',424242::integer)",
    "analyze pg_catalog.pg_description",
    "analyze pg_catalog.pg_class",
]


@pytest.mark.parametrize("statement", INERT_OPERATIONS)
def test_nonowner_catalog_census_leaves_no_archive_values(
    sandbox: Database,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
    statement: str,
) -> None:
    from metrics_book_runner.restore import clean, target

    monkeypatch.setenv(
        "RESTORE_DATABASE_URL",
        sandbox.url("restore_owner").replace("/metrics_book", "/restore_sandbox"),
    )
    with psycopg.connect(
        sandbox.url("postgres"),
        dbname="restore_sandbox",
    ) as admin:
        before = admin.execute(INERT_STATE).fetchone()
    notices: list[str] = []
    with psycopg.connect(
        sandbox.url("restore_owner"), dbname="restore_sandbox", autocommit=True
    ) as connection:
        connection.add_notice_handler(
            lambda notice: notices.append(notice.message_primary)
        )
        try:
            connection.execute(statement)
        except psycopg.errors.InsufficientPrivilege:
            assert not statement.startswith(("analyze", "alter default"))
        if statement.startswith("analyze"):
            assert any("permission denied" in notice for notice in notices)
    connection, _ = target()
    with connection:
        clean(context, connection)
    with psycopg.connect(
        sandbox.url("postgres"),
        dbname="restore_sandbox",
    ) as admin:
        assert admin.execute(INERT_STATE).fetchone() == before
        assert admin.execute(PLANTED_STATISTICS).fetchone() == (0, 0)


def documented_statements(name: str) -> list[str]:
    procedure = (REPOSITORY / "docs/operations/backup-restore.md").read_text()
    block = re.search(r"```sql " + name + r"\n(.*?)```", procedure, re.S)
    assert block is not None
    return [statement for statement in block[1].split(";\n") if statement.strip()]


def test_documented_reset_recovers_a_refused_sandbox_for_an_honest_restore(
    restore_image: str,
    database: Database,
    project: Project,
    sandbox_login: str,
    sandbox: Database,
) -> None:
    from metrics_book_runner.restore import RestoreError, target

    # Every kind of residue a forged archive can still reach, plus another role's
    # object, which only recreating the database can remove.
    with psycopg.connect(sandbox_login, autocommit=True) as session:
        session.execute("grant execute on function pg_catalog.now() to jobs_rw")
        session.execute("grant usage on type public.vector to jobs_rw")
        session.execute("create temp table synthetic_temp(value text)")
        session.execute(
            "alter role restore_owner in database restore_sandbox set work_mem='1MB'"
        )
        session.execute("alter role restore_owner set work_mem='1MB'")
    with psycopg.connect(
        sandbox.url("postgres"), dbname="restore_sandbox", autocommit=True
    ) as admin:
        admin.execute("select pg_catalog.lo_from_bytea(100,'synthetic')")
    with pytest.raises(RestoreError, match="restore_target_refused"):
        target()

    with psycopg.connect(sandbox_admin_url(sandbox), autocommit=True) as admin:
        for name in ("reset-roles", "reset-database"):
            for statement in documented_statements(name):
                admin.execute(statement)
    with psycopg.connect(
        sandbox.url("postgres"), dbname="restore_sandbox", autocommit=True
    ) as admin:
        for statement in documented_statements("reset-schema"):
            admin.execute(statement)

    # A real run cleans before and after restoring, so it passes only on a clean reset.
    scenario(restore_image, database, project, "schedule")


def test_restore_discards_login_and_impersonation_data_from_old_archives(
    isolated_restore_server: Database,
) -> None:
    from metrics_book_runner.restore import selected_toc

    with psycopg.connect(isolated_restore_server.url("migrator")) as connection:
        connection.execute("create schema if not exists drizzle")
        connection.execute("""create table if not exists drizzle.__drizzle_migrations
            (id serial primary key, hash text not null, created_at bigint)""")
    archive = subprocess.run(
        [
            "docker",
            "exec",
            isolated_restore_server.container,
            "pg_dump",
            "--username=postgres",
            "--format=custom",
            "metrics_book",
        ],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        check=True,
    ).stdout
    inventory = subprocess.run(
        [
            "docker",
            "exec",
            "-i",
            isolated_restore_server.container,
            "pg_restore",
            "--list",
        ],
        input=archive,
        capture_output=True,
        check=True,
    ).stdout
    from metrics_book_runner.restore import TABLES

    found = set(re.findall(rb"TABLE public ([a-z_]+) migrator", inventory))
    assert found == {name.encode() for name in TABLES}
    selected = selected_toc(inventory)
    for name in (
        "session",
        "verification",
        "oauth_access_token",
        "oauth_refresh_token",
        "device_code",
        "jwks",
        "access_impersonation",
    ):
        entry = f"TABLE DATA public {name} migrator".encode()
        assert entry in inventory
        assert entry not in selected
    for name in ("access_assignment", "access_state", "audit_event", "user", "account"):
        assert f"TABLE DATA public {name} migrator".encode() in selected


# Each statement runs as migrator, the role the runbook restores with. Each
# change names a diff line by its sign and a fragment it must contain.
FORGED_SCHEMA: dict[str, tuple[bytes, tuple[str, ...]]] = {
    "honest": (b"", ()),
    "check": (
        b"ALTER TABLE public.team_home_item "
        b"DROP CONSTRAINT team_home_item_target_check",
        ("-CONSTRAINT team_home_item_target_check",),
    ),
    "default": (
        b"ALTER TABLE public.team_home ALTER COLUMN revision DROP DEFAULT",
        ("-revision bigint DEFAULT",),
    ),
    "view": (
        b"CREATE OR REPLACE VIEW public.restore_inventory_view AS SELECT 2 AS value",
        ("+SELECT 2 AS value",),
    ),
    "function": (
        b"CREATE OR REPLACE FUNCTION public.curation_snapshot(team text) "
        b"RETURNS jsonb LANGUAGE sql STABLE AS $$ select '{}'::jsonb $$",
        ("+AS $$ select '{}'::jsonb $$",),
    ),
    "policy": (
        b"DROP POLICY restore_inventory_policy ON public.team_home",
        ("-CREATE POLICY restore_inventory_policy",),
    ),
    "policy_roles": (
        b"ALTER POLICY restore_inventory_policy ON public.team_home TO PUBLIC",
        ("-TO api_rw",),
    ),
    "policy_using": (
        b"ALTER POLICY restore_inventory_policy ON public.team_home USING (true)",
        ("+USING (true)",),
    ),
    "policy_check": (
        b"ALTER POLICY restore_inventory_policy ON public.team_home WITH CHECK (true)",
        ("+WITH CHECK (true)",),
    ),
    "rls_off": (
        b"ALTER TABLE public.team_home DISABLE ROW LEVEL SECURITY",
        ("-ENABLE ROW LEVEL SECURITY",),
    ),
    "rls_force": (
        b"ALTER TABLE public.team_home FORCE ROW LEVEL SECURITY",
        ("+FORCE ROW LEVEL SECURITY",),
    ),
    "shadow": (
        b"CREATE OR REPLACE VIEW public.restore_inventory_view AS SELECT 2 AS value; "
        b"CREATE SCHEMA restore_inventory_shadow; "
        b"GRANT USAGE ON SCHEMA restore_inventory_shadow TO PUBLIC; "
        b"CREATE FUNCTION restore_inventory_shadow.pg_get_viewdef(oid) "
        b"RETURNS text LANGUAGE sql AS $q$ SELECT ' SELECT 1 AS value;' $q$; "
        b"ALTER ROLE migrator IN DATABASE metrics_book SET search_path = "
        b"restore_inventory_shadow, pg_catalog, public",
        (
            "+SELECT 2 AS value",
            "+CREATE FUNCTION restore_inventory_shadow.pg_get_viewdef",
            "+ALTER ROLE migrator IN DATABASE metrics_book SET search_path",
        ),
    ),
    "schema": (
        b"CREATE SCHEMA restore_inventory_extra",
        ("+CREATE SCHEMA restore_inventory_extra",),
    ),
    "database_setting": (
        b"ALTER DATABASE metrics_book SET default_transaction_read_only = on",
        ("+ALTER DATABASE metrics_book SET default_transaction_read_only",),
    ),
    "role_setting": (
        b"ALTER ROLE migrator SET search_path = public, pg_catalog",
        ("+ALTER ROLE migrator SET search_path",),
    ),
    "index": (
        b"DROP INDEX public.jwks_one_live_key",
        ("-CREATE UNIQUE INDEX jwks_one_live_key",),
    ),
    "type": (
        b"ALTER TABLE public.team_home ALTER COLUMN updated_by TYPE varchar(64)",
        ("+updated_by character varying(64)",),
    ),
    "rule": (
        b"CREATE RULE restore_probe AS ON INSERT TO public.audit_event "
        b"DO INSTEAD NOTHING",
        ("+CREATE RULE restore_probe",),
    ),
    "default_privileges": (
        b"ALTER DEFAULT PRIVILEGES FOR ROLE migrator GRANT ALL ON TABLES TO PUBLIC",
        ("+ALTER DEFAULT PRIVILEGES FOR ROLE migrator GRANT ALL ON TABLES TO PUBLIC",),
    ),
    "role_database_setting": (
        b"ALTER ROLE migrator IN DATABASE metrics_book "
        b"SET default_transaction_read_only = on",
        ("+ALTER ROLE migrator IN DATABASE metrics_book SET default_transaction",),
    ),
    "large_object": (b"SELECT pg_catalog.lo_create(424242)", ("+ large_objects=1",)),
    # Cleanup deletes from jwks, so this would re-key and vanish after the check.
    "trigger": (
        b"CREATE FUNCTION public.rekey() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN "
        b"INSERT INTO jwks VALUES ('x','x','x',now()); DROP TRIGGER rekey ON jwks; "
        b"DROP FUNCTION rekey(); RETURN NULL; END $$; CREATE TRIGGER rekey AFTER "
        b"DELETE ON public.jwks FOR EACH STATEMENT EXECUTE FUNCTION public.rekey()",
        ("+CREATE TRIGGER rekey AFTER DELETE ON public.jwks",),
    ),
    "owner": (
        b"GRANT CREATE ON SCHEMA public TO access_owner; "
        b"ALTER TABLE public.team_home OWNER TO access_owner; "
        b"REVOKE CREATE ON SCHEMA public FROM access_owner",
        ("+ALTER TABLE public.team_home OWNER TO access_owner",),
    ),
    "honest_after": (b"", ()),
}


@pytest.fixture(scope="module")
def schema_recovery(server: Database) -> Iterator[Database]:
    with fresh_recovery_server() as recovery:
        with psycopg.connect(recovery.url("postgres"), autocommit=True) as admin:
            admin.execute(
                "create database restore_template template metrics_book "
                "allow_connections false"
            )
        yield recovery


def test_recovery_clone_discards_previous_archive(schema_recovery: Database) -> None:
    with (
        recovery_database(schema_recovery) as recovery,
        psycopg.connect(recovery.url("migrator")) as connection,
    ):
        connection.execute("create table public.restore_residue(value int)")
        connection.execute("alter role migrator set work_mem='1MB'")
    with (
        recovery_database(schema_recovery) as recovery,
        psycopg.connect(recovery.url("migrator")) as connection,
    ):
        assert connection.execute(
            "select to_regclass('public.restore_residue')"
        ).fetchone() == (None,)
        assert connection.execute(
            "select rolconfig from pg_roles where rolname='migrator'"
        ).fetchone() == (None,)


@pytest.mark.parametrize("case", list(FORGED_SCHEMA))
def test_schema_comparison_refuses_forged_archives(
    isolated_restore_server: Database,
    schema_recovery: Database,
    case: str,
    tmp_path: Path,
) -> None:
    statement, changes = FORGED_SCHEMA[case]
    with psycopg.connect(isolated_restore_server.url("migrator")) as source:
        # Extension-owned views are not dumped, so use a disposable trusted view.
        source.execute("create view public.restore_inventory_view as select 1 as value")
        # No app table uses RLS yet, so the archive attacks a synthetic policy.
        source.execute("""create policy restore_inventory_policy on team_home
            to api_rw using (revision > 0) with check (revision > 0);
            alter table team_home enable row level security""")
    try:
        archive = subprocess.run(
            [
                "docker",
                "exec",
                isolated_restore_server.container,
                "pg_dump",
                "--username=postgres",
                "--format=custom",
                "metrics_book",
            ],
            capture_output=True,
            check=True,
        ).stdout
        if statement:
            # Grants restore last, after every object exists with its owner.
            archive = forge_body(
                archive,
                b"SET ROLE migrator; " + statement + b"; RESET ROLE",
                b"TABLE team_home",
                b"ACL",
            )
        with recovery_database(schema_recovery) as recovery:
            subprocess.run(
                [
                    "docker",
                    "exec",
                    "-i",
                    recovery.container,
                    "pg_restore",
                    "--username=postgres",
                    "--exit-on-error",
                    "--no-comments",
                    "--dbname=metrics_book",
                ],
                input=archive,
                capture_output=True,
                check=True,
            )
            compared = compare_schema(isolated_restore_server, recovery, tmp_path)
        assert compared.returncode == (1 if changes else 0), compared.stderr
        changed = [
            line
            for line in compared.stdout.splitlines()
            if line[:1] in "+-" and line[:3] not in ("+++", "---")
        ]
        for change in changes:
            assert any(
                line[0] == change[0] and change[1:] in line for line in changed
            ), (change, changed)
    finally:
        with psycopg.connect(isolated_restore_server.url("migrator")) as source:
            source.execute("""drop view public.restore_inventory_view;
                drop policy restore_inventory_policy on team_home;
                alter table team_home disable row level security""")


def test_failed_dump_fails_the_comparison(tmp_path: Path) -> None:
    missing = Database(container_name() + "_missing", 0)
    compared = compare_schema(missing, missing, tmp_path)
    assert compared.returncode != 0 and not compared.stdout, compared.stdout


@pytest.fixture(scope="module")
def login_server(server: Database) -> Iterator[Database]:
    with fresh_recovery_server() as recovered:
        migrate(recovered)
        yield recovered


def test_clear_logins_fails_when_a_login_table_refills(
    login_server: Database, tmp_path: Path
) -> None:
    with psycopg.connect(login_server.url("migrator")) as connection:
        connection.execute(
            "CREATE FUNCTION public.rekey() RETURNS trigger LANGUAGE plpgsql AS $$ "
            "BEGIN INSERT INTO jwks VALUES ('x','x','x',now()); RETURN NULL; END $$; "
            "CREATE TRIGGER rekey AFTER DELETE ON public.jwks "
            "FOR EACH STATEMENT EXECUTE FUNCTION public.rekey()"
        )
        connection.execute("insert into jwks values ('old','old','old',now())")
    try:
        cleared = compare_schema(
            login_server, login_server, tmp_path, ("clear-logins",)
        )
        assert cleared.returncode != 0, cleared.stdout
        assert "a cleared login table holds rows" in cleared.stderr + cleared.stdout
    finally:
        with psycopg.connect(login_server.url("migrator")) as connection:
            connection.execute(
                "drop trigger rekey on public.jwks; drop function public.rekey(); "
                "delete from jwks"
            )


def test_clear_logins_removes_sessions_and_keys_of_an_old_archive(
    login_server: Database, tmp_path: Path
) -> None:
    with psycopg.connect(login_server.url("migrator")) as connection:
        connection.execute(
            'insert into "user"(id,name,email,provider) values '
            "('old_user','Old','old@test.invalid','dev')"
        )
        connection.execute(
            "insert into session(id,expires_at,token,updated_at,user_id) values "
            "('old_session',now()+interval '1 day','old_token',now(),'old_user')"
        )
        connection.execute("insert into jwks values ('old','old','old',now())")
        assert connection.execute(
            "select (select count(*) from session), (select count(*) from jwks)"
        ).fetchone() == (1, 1)
    try:
        cleared = compare_schema(
            login_server, login_server, tmp_path, ("clear-logins",)
        )
        assert cleared.returncode == 0, cleared.stderr
        with psycopg.connect(login_server.url("migrator")) as connection:
            assert connection.execute(
                "select (select count(*) from session), (select count(*) from jwks), "
                '(select count(*) from "user")'
            ).fetchone() == (0, 0, 1)
    finally:
        with psycopg.connect(login_server.url("migrator")) as connection:
            connection.execute(
                'delete from session; delete from jwks; delete from "user"'
            )


# A reading's mark and the question apps/api/src/services/change-marks.ts asks
# of it: the mark holds while the domain's horizon row is the one it saw and
# no committed record of the domain is missing from its snapshot.
CHANGE_MARK = """select pg_current_snapshot()::text,
    h.xmin::text || ':' || h.horizon::text
    from change_horizon h where h.domain = %s"""
CHANGE_MARK_HOLDS = """select coalesce(
    h.xmin::text || ':' || h.horizon::text = %(horizon)s
    and not exists (select from change_record r where r.domain = %(domain)s
        and r.xid >= pg_snapshot_xmin(%(snapshot)s::pg_snapshot)
        and not pg_visible_in_snapshot(r.xid, %(snapshot)s::pg_snapshot)), false)
    from (select) one left join change_horizon h on h.domain = %(domain)s"""


def test_clear_logins_makes_every_earlier_change_mark_stale(
    login_server: Database, tmp_path: Path
) -> None:
    def holds(
        reader: psycopg.Connection[tuple[object, ...]],
        domain: str,
        mark: tuple[object, ...],
    ) -> object:
        row = reader.execute(
            CHANGE_MARK_HOLDS,
            {"domain": domain, "snapshot": mark[0], "horizon": mark[1]},
        ).fetchone()
        assert row is not None
        return row[0]

    domains = ("auth", "catalog")
    with psycopg.connect(login_server.url("migrator")) as connection:
        # An archive taken before backups left change_record out restores
        # another cluster's ids.
        connection.execute(
            "insert into change_record(domain, xid) "
            "values ('auth', '3'), ('catalog', '3')"
        )
    with psycopg.connect(login_server.url("api_rw"), autocommit=True) as reader:
        # A reader that read the restored state before recovery finished.
        earlier = {}
        for domain in domains:
            mark = reader.execute(CHANGE_MARK, (domain,)).fetchone()
            assert mark is not None
            earlier[domain] = mark
            assert holds(reader, domain, mark) is True
        cleared = compare_schema(
            login_server, login_server, tmp_path, ("clear-logins",)
        )
        assert cleared.returncode == 0, cleared.stderr
        assert reader.execute(
            "select count(*) from change_record where xid = '3'"
        ).fetchone() == (0,)
        # Each horizon row is written at the id of the transaction that wrote
        # it, so its value is in this cluster's ids.
        assert reader.execute(
            """select count(*) from change_horizon
            where horizon::text::bigint %% 4294967296 = xmin::text::bigint
            and domain = any(%s)""",
            (list(domains),),
        ).fetchone() == (2,)
        # clear-logins writes no catalog table, so the catalog mark goes stale
        # only because its horizon row was written anew.
        for domain in domains:
            assert holds(reader, domain, earlier[domain]) is False, domain
            fresh = reader.execute(CHANGE_MARK, (domain,)).fetchone()
            assert fresh is not None
            assert holds(reader, domain, fresh) is True, domain


def test_missing_recovery_container_fails_the_comparison(
    isolated_restore_server: Database, tmp_path: Path
) -> None:
    missing = Database(container_name() + "_missing", 0)
    compared = compare_schema(isolated_restore_server, missing, tmp_path)
    assert compared.returncode != 0 and not compared.stdout, compared.stdout
    assert "diff" not in compared.stdout


def test_sandbox_has_its_own_capped_server_and_no_live_roles(
    database: Database,
) -> None:
    compose = yaml.safe_load((REPOSITORY / "stack/compose.yml").read_text())
    services = compose["services"]
    sandbox = services["restore_sandbox"]
    assert sandbox["image"] == services["postgres"]["image"]
    assert sandbox["networks"] == ["restore_sandbox"]
    assert compose["networks"]["restore_sandbox"]["internal"] is True
    assert {
        name
        for name, service in services.items()
        if "restore_sandbox" in service.get("networks", [])
    } == {"restore", "restore_sandbox"}
    assert sandbox["deploy"]["resources"]["limits"] == {
        "memory": "384m",
        "cpus": "0.5",
        "pids": 64,
    }
    assert sandbox["pids_limit"] == 64
    assert sandbox["cap_drop"] == ["ALL"] and sandbox["read_only"]
    assert sandbox["security_opt"] == ["no-new-privileges:true"]
    assert sandbox["logging"]["options"] == {"max-size": "10m", "max-file": "3"}
    assert "ports" not in sandbox
    # Only the sandbox writes its volume, and only restore can read it.
    assert {
        name: [
            mount.get("read_only", False)
            for mount in service.get("volumes", [])
            if isinstance(mount, dict) and mount.get("source") == "restore_pgdata"
        ]
        for name, service in services.items()
        if any(
            isinstance(mount, dict) and mount.get("source") == "restore_pgdata"
            for mount in service.get("volumes", [])
        )
    } == {"restore_sandbox": [False], "restore": [True]}
    initializer = REPOSITORY / "stack/postgres/init/01_roles_and_databases.sh"
    for role in ("restore_owner", "restore_admin", "restore_sandbox_access"):
        assert role not in initializer.read_text()
    with psycopg.connect(database.url("postgres")) as live:
        assert (
            live.execute(
                "select rolname from pg_roles where rolname in "
                "('restore_owner','restore_admin','restore_sandbox_access')"
            ).fetchall()
            == []
        )
        assert (
            live.execute(
                "select datname from pg_database where datname='restore_sandbox'"
            ).fetchall()
            == []
        )


def test_toc_requires_the_migrator_owner() -> None:
    from metrics_book_runner.restore import TABLES, RestoreError, selected_toc

    toc = b"".join(
        f"1; 0 1 TABLE public {table} migrator\n".encode() for table in TABLES
    )
    toc += b"2; 0 1 TABLE drizzle __drizzle_migrations migrator\n"
    assert selected_toc(toc)
    with pytest.raises(RestoreError, match="restore_toc_refused"):
        selected_toc(
            toc.replace(b"TABLE public run migrator", b"TABLE public run postgres")
        )


# What only the real attack writes in the sandbox's log. Without it, a hostile
# case that failed for an unrelated reason would still look like a refusal.
HOSTILE_LOG_PROOF = {
    "memory": "terminated by signal 9",
    "temp-file": 'temporary file size exceeds "temp_file_limit"',
}


def test_hostile_restore_ends_and_next_honest_run_passes(
    restore_image: str, database: Database, project: Project
) -> None:
    scenario(
        restore_image,
        database,
        project,
        [
            "ciphertext-hash",
            "admin-refused",
            "stopped",
            "sidecar-version",
            "result-version",
            "oversized-hash",
            "memory",
            "disk",
            "disk-floor",
            "disk-preflight",
            "temp-file",
            "policy-timeout",
            "server-cancel",
            "trapped-cancel",
            "killed-connection",
        ],
    )


def test_sandbox_client_deadline_cannot_be_disabled(
    sandbox: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book_runner.restore import RestoreError, SandboxConnection

    waits: list[float | None] = []
    original_wait = psycopg.Connection.wait

    def recording_wait[Result](
        session: psycopg.Connection,
        generator: PQGen[Result],
        interval: float = 0.1,
        timeout: float | None = None,
    ) -> Result:
        waits.append(timeout)
        return original_wait(session, generator, interval=interval, timeout=timeout)

    with SandboxConnection.connect(
        sandbox.url("postgres"), dbname="postgres", autocommit=True
    ) as session:
        session.execute("set statement_timeout=0")
        session.statement_seconds = 0.2
        monkeypatch.setattr(psycopg.Connection, "wait", recording_wait)
        with pytest.raises(RestoreError, match="restore_failed") as refused:
            session.execute("select pg_sleep(60)")
        assert waits == [0.2]
    assert refused.value.refusal.field == "statement_timeout_seconds"
    assert refused.value.refusal.value == 0.2
    assert session.closed


CLEAN_GUARDS = {
    "connections": (
        "postgres",
        "alter database restore_sandbox connection limit 9",
        "alter database restore_sandbox connection limit -1",
    ),
    "connections-disabled": (
        "postgres",
        "alter database restore_sandbox allow_connections false",
        "alter database restore_sandbox allow_connections true",
    ),
    "template": (
        "postgres",
        "alter database restore_sandbox is_template true",
        "alter database restore_sandbox is_template false",
    ),
    "role-config": (
        "postgres",
        "alter role restore_owner set work_mem='1MB'",
        "alter role restore_owner reset all",
    ),
    "database-config": (
        "postgres",
        "alter database restore_sandbox set work_mem='1MB'",
        "alter database restore_sandbox reset all",
    ),
    "database-role-config": (
        "postgres",
        "alter role migrator in database restore_sandbox set work_mem='1MB'",
        "alter role migrator in database restore_sandbox reset all",
    ),
    "shared-dependency": (
        "restore_sandbox",
        "grant select on pg_catalog.pg_class to restore_owner",
        "revoke select on pg_catalog.pg_class from restore_owner",
    ),
    "extra-schema": ("restore_sandbox", "create schema extra", "drop schema extra"),
}


@pytest.mark.parametrize("case", CLEAN_GUARDS)
def test_each_clean_guard_rejects_its_own_catalog_change(
    sandbox: Database, case: str
) -> None:
    from metrics_book_runner.restore import (
        OTHER_SESSIONS,
        SANDBOX_IS_CLEAN,
        USER_OBJECTS,
        target,
    )

    database, change, undo = CLEAN_GUARDS[case]

    def as_admin(statement: str) -> None:
        with psycopg.connect(
            sandbox.url("postgres"), dbname=database, autocommit=True
        ) as admin:
            admin.execute(statement)

    connection, _ = target()
    with connection:

        def clean_now() -> object:
            # An admin session that is still ending would fail the check by itself.
            for _ in range(100):
                if connection.execute(OTHER_SESSIONS).fetchone() == (0,):
                    break
                time.sleep(0.05)
            return connection.execute(SANDBOX_IS_CLEAN).fetchone()

        def evidence() -> object:
            return {
                "database": connection.execute(
                    "select datconnlimit,datallowconn,datistemplate "
                    "from pg_database where datname=current_database()"
                ).fetchone(),
                "objects": connection.execute(USER_OBJECTS).fetchall(),
                "role_settings": connection.execute(
                    "select count(*) from pg_db_role_setting "
                    "where setdatabase=(select oid from pg_database "
                    "where datname=current_database()) "
                    "or setrole='restore_owner'::regrole"
                ).fetchone(),
                "sessions": connection.execute(
                    "select pid,usename,state,wait_event_type,wait_event "
                    "from pg_stat_activity where datname=current_database() "
                    "and pid<>pg_backend_pid()"
                ).fetchall(),
            }

        assert clean_now() == (True,), evidence()
        as_admin(change)
        try:
            assert clean_now() == (False,)
        finally:
            as_admin(undo)
        assert clean_now() == (True,), evidence()


def test_only_superuser_extensions_are_exempt_from_the_census(
    sandbox: Database,
) -> None:
    from metrics_book_runner.restore import USER_OBJECTS

    with psycopg.connect(
        sandbox.url("postgres"), dbname="restore_sandbox", autocommit=True
    ) as admin:
        assert admin.execute(USER_OBJECTS).fetchall() == []
        admin.execute(
            "update pg_extension set extowner='restore_owner'::regrole "
            "where extname='vector'"
        )
        try:
            rows = admin.execute(USER_OBJECTS).fetchall()
            assert (
                admin.execute(
                    "select 'pg_extension',oid from pg_extension where extname='vector'"
                ).fetchone()
                in rows
            )
        finally:
            admin.execute(
                "update pg_extension set extowner='postgres'::regrole "
                "where extname='vector'"
            )


def test_connection_checks_both_session_identity_and_timeouts(
    sandbox: Database,
) -> None:
    from metrics_book_runner.restore import TARGET_IS_SAFE, target

    connection, environment = target()
    with connection:
        assert connection.execute(
            "select current_setting('statement_timeout'),"
            "current_setting('lock_timeout')"
        ).fetchone() == ("10s", "10s")
        assert "PGOPTIONS" not in environment
    with psycopg.connect(
        sandbox.url("postgres"), dbname="restore_sandbox", autocommit=True
    ) as admin:
        admin.execute("set role restore_owner")
        assert admin.execute(TARGET_IS_SAFE).fetchone() == (False,)


def test_owner_connection_limit_is_checked(sandbox: Database) -> None:
    from metrics_book_runner.restore import RestoreError, target

    with psycopg.connect(
        sandbox.url("postgres"), dbname="postgres", autocommit=True
    ) as admin:
        admin.execute("alter role restore_owner connection limit 4")
        try:
            with pytest.raises(RestoreError, match="restore_target_refused"):
                target()
        finally:
            admin.execute("alter role restore_owner connection limit 3")


@pytest.mark.parametrize(
    "statement", ["create extension hstore", "create schema archive_schema"]
)
def test_archive_has_no_database_create_privilege(
    sandbox: Database, statement: str
) -> None:
    with (
        psycopg.connect(
            sandbox.url("restore_owner"), dbname="restore_sandbox"
        ) as connection,
        pytest.raises(psycopg.errors.InsufficientPrivilege),
    ):
        connection.execute(statement)


def test_sandbox_cannot_route_to_live_postgres(database: Database) -> None:
    """Measured from inside the sandbox, with a control that the probe can connect."""
    assert isinstance(database, RestoreDatabase)
    sandbox = database.sandbox.container

    def connect(host: str, port: int) -> subprocess.CompletedProcess[bytes]:
        return subprocess.run(
            [
                "docker",
                "exec",
                sandbox,
                "psql",
                f"host={host} port={port} user=postgres dbname=postgres "
                "connect_timeout=2 sslmode=disable",
                "--no-password",
                "--command=select 1",
            ],
            check=False,
            capture_output=True,
            timeout=120,
        )

    # Over a socket this reaches the sandbox itself: the probe works.
    assert connect("/var/run/postgresql", 5432).returncode == 0
    routes = docker("exec", sandbox, "cat", "/proc/net/route").splitlines()[1:]
    assert routes and not any(line.split()[1] == "00000000" for line in routes)
    networks = json.loads(
        docker(
            "inspect",
            "--format",
            "{{json .NetworkSettings.Networks}}",
            database.container,
        )
    )
    assert database.sandbox.container + "_net" not in networks
    live_addresses = [settings["IPAddress"] for settings in networks.values()]
    assert live_addresses and all(live_addresses)
    for host, port in (
        *((address, 5432) for address in live_addresses),
        (database.network_alias, 5432),
        ("host.docker.internal", database.port),
        ("postgres", 5432),
    ):
        result = connect(host, port)
        assert result.returncode != 0
        assert re.search(
            rb"timeout expired|Network is unreachable|No route to host"
            rb"|could not translate host name",
            result.stderr,
        ), (host, result.stderr)


def test_sandbox_server_limits_cannot_be_changed_by_the_archive(
    sandbox: Database,
) -> None:
    expected = {
        "autovacuum": "off",
        "temp_file_limit": "65536",
        "wal_level": "minimal",
        "max_wal_senders": "0",
        "max_wal_size": "64",
        "max_connections": "8",
        "superuser_reserved_connections": "3",
        "max_locks_per_transaction": "512",
    }
    with psycopg.connect(
        sandbox.url("restore_owner"), dbname="restore_sandbox", autocommit=True
    ) as session:
        rows = session.execute(
            "select name,setting,context from pg_settings where name=any(%s)",
            (list(expected),),
        ).fetchall()
        assert {row[0]: row[1] for row in rows} == expected
        assert all(row[2] in {"superuser", "sighup", "postmaster"} for row in rows)
        for statement in (
            "set autovacuum=on",
            "set temp_file_limit=-1",
            "set max_wal_size='1GB'",
            "set wal_level=replica",
            "set max_wal_senders=5",
            "set max_connections=100",
            "set superuser_reserved_connections=0",
            "set max_locks_per_transaction=1024",
        ):
            with pytest.raises(psycopg.Error):
                session.execute(statement)
    with psycopg.connect(
        sandbox.url("postgres"), dbname="postgres", autocommit=True
    ) as admin:
        assert admin.execute(
            "select count(*) from pg_stat_activity "
            "where backend_type='autovacuum launcher'"
        ).fetchone() == (0,)


def test_worker_retries_a_stopped_sandbox_and_can_still_measure_it(
    restore_image: str, database: Database, project: Project
) -> None:
    scenario(restore_image, database, project, "startup-retry")


def test_normal_restore_fits_the_capped_sandbox(
    restore_image: str, database: Database, project: Project
) -> None:
    """Real indexes and rows. The numbers land in .metrics_book/state."""
    assert isinstance(database, RestoreDatabase)
    samples: list[dict[str, int]] = []
    stopped = threading.Event()

    def sample() -> None:
        while not stopped.wait(0.5):
            samples.append(sandbox_memory(database.sandbox))

    before = sandbox_memory(database.sandbox)
    thread = threading.Thread(target=sample, daemon=True)
    thread.start()
    started = time.monotonic()
    try:
        scenario(restore_image, database, project, "normal")
    finally:
        stopped.set()
        thread.join()
        with psycopg.connect(database.url("migrator")) as connection:
            connection.execute(
                "truncate action_send_grant,action_send_result,action_send_row,"
                "action_send_wait,"
                "assistant_request,action_send,"
                "sync_verification,audit_event,sync_grant,sync_quota"
            )
    after = sandbox_memory(database.sandbox)
    measured = {
        "wall_seconds": round(time.monotonic() - started, 1),
        "peak_bytes": after["peak"],
        "peak_non_file_bytes": max(
            sample_["anon"] + sample_["shmem"] for sample_ in samples
        ),
    }
    (
        REPOSITORY
        / ".metrics_book/state"
        / (container_name() + "_restore-sandbox-memory.json")
    ).write_text(json.dumps(measured))
    print(json.dumps(measured))
    assert after["oom_kill"] == before["oom_kill"]
    assert measured["peak_non_file_bytes"] < 256 * 1024**2


class LyingSandbox:
    """Answers as a poisoned server could, whatever it was asked."""

    def __init__(self, counts: list[tuple[object, object]]) -> None:
        self.counts = counts

    def execute(self, query: str, parameters: object = None) -> "LyingSandbox":
        self.query = query
        return self

    def fetchone(self) -> tuple[str]:
        return ("a" * 64,)

    def fetchall(self) -> list[tuple[object, object]]:
        return self.counts

    def __iter__(self) -> Iterator[tuple[str]]:
        return iter([("run",)])


@pytest.mark.parametrize(
    "counts",
    [
        [("public.run", 1)],
        [("chosen text", 1), ("public.audit_event", 1), ("public.catalog_node", 1)],
        [("public.run", "1"), ("public.audit_event", 1), ("public.catalog_node", 1)],
        [("public.run", 2**60), ("public.audit_event", 1), ("public.catalog_node", 1)],
        [("public.run", -1), ("public.audit_event", 1), ("public.catalog_node", 1)],
    ],
)
def test_a_lying_sandbox_is_refused_and_its_answers_are_not_echoed(
    monkeypatch: pytest.MonkeyPatch, counts: list[tuple[object, object]]
) -> None:
    from metrics_book_runner import restore
    from metrics_book_runner.backup import BackupArchive

    monkeypatch.setattr(restore, "decrypt", lambda *_, **__: b"")
    monkeypatch.setattr(restore, "selected_toc", lambda _: b"")
    archive = BackupArchive(
        id="backup",
        ciphertext=Path("/nonexistent"),
        created_at=datetime.now(UTC),
        schema_version="a" * 64,
        sentinels={"public.run": 1, "public.audit_event": 1, "public.catalog_node": 1},
        sha256="b" * 64,
    )
    with pytest.raises(restore.RestoreError) as refused:
        restore.restore(
            cast(JobContext, None),
            archive,
            "identity",
            cast(psycopg.Connection[tuple[object, ...]], LyingSandbox(counts)),
            {},
            time.monotonic() + 5,
        )
    assert refused.value.refusal.field == "sentinels"
    assert refused.value.measurements == {}
    assert refused.value.refusal.value is None


def test_disk_usage_counts_allocated_blocks_and_never_follows_a_link(
    tmp_path: Path,
) -> None:
    from metrics_book_runner.restore import sandbox_usage

    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "large").write_bytes(b"x" * 4 * 1024**2)
    root = tmp_path / "root"
    (root / "base").mkdir(parents=True)
    (root / "base" / "data").write_bytes(b"x" * 1024**2)
    with (root / "base" / "sparse").open("wb") as sparse:
        sparse.truncate(1024**3)
    (root / "link").symlink_to(outside)
    (root / "file_link").symlink_to(outside / "large")
    size, files = sandbox_usage(root)
    assert 1024**2 <= size < 2 * 1024**2
    assert files == 5


def test_disk_usage_never_enters_a_folder_swapped_for_a_link(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book_runner import restore

    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "large").write_bytes(b"x" * 4 * 1024**2)
    root = tmp_path / "root"
    (root / "data").mkdir(parents=True)
    (root / "data" / "inside").write_bytes(b"x" * 1024)
    listing = os.scandir

    @contextmanager
    def swapping(folder: int) -> Iterator[Iterator[os.DirEntry[str]]]:
        def entries() -> Iterator[os.DirEntry[str]]:
            with listing(folder) as found:
                for entry in found:
                    entry.stat(follow_symlinks=False)
                    if entry.name == "data":
                        # The walk saw a folder; it becomes a link before the open.
                        (root / "data").rename(tmp_path / "moved")
                        (root / "data").symlink_to(outside)
                    yield entry

        yield entries()

    monkeypatch.setattr(restore.os, "scandir", swapping)
    size, files = restore.sandbox_usage(root)
    assert files == 1
    assert size < 1024**2


def test_disk_usage_stops_inside_a_folder_at_the_file_cap(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book_runner import restore

    for index in range(10):
        (tmp_path / str(index)).write_bytes(b"x")
    monkeypatch.setattr(restore, "MAX_SANDBOX_FILES", 2)
    assert restore.sandbox_usage(tmp_path)[1] == 3


def test_disk_breach_names_the_field_value_rule_and_suggestion(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book_runner import restore
    from metrics_book_runner.restore import DiskLimits, disk_breach, free_space_breach

    (tmp_path / "data").write_bytes(b"x" * 1024**2)
    roomy = 1024**4
    limits = DiskLimits(tmp_path, 1024, roomy)
    stop_at = limits.floor + restore.STOP_MARGIN_BYTES
    assert free_space_breach(limits, stop_at) is None
    low = free_space_breach(limits, limits.floor - 1)
    assert low is not None and low.refusal.field == "free_bytes"
    assert low.measurements["free_bytes"] == low.refusal.value == limits.floor - 1
    # The unchanged margin refuses even while free space is above the floor.
    stop_margin = free_space_breach(limits, stop_at - 1)
    assert stop_margin is not None and stop_margin.refusal.field == "free_bytes"
    assert stop_margin.refusal.value == stop_at - 1
    full = disk_breach(DiskLimits(tmp_path, 1, 1024))
    assert full is not None and full.refusal.field == "sandbox_bytes"
    assert full.refusal.value >= 1024**2 and full.refusal.rule
    assert "docs/operations/backup-restore.md" in full.refusal.suggestion
    missing = disk_breach(DiskLimits(tmp_path / "gone", 1, roomy))
    assert missing is not None and missing.refusal.field == "RESTORE_SANDBOX_URI"
    monkeypatch.setattr(restore, "MAX_SANDBOX_FILES", 0)
    many = disk_breach(DiskLimits(tmp_path, 1, roomy))
    assert many is not None and many.refusal.field == "sandbox_files"


@pytest.mark.parametrize(
    "admin",
    [
        "postgresql://restore_owner:x@restore_sandbox:5432/postgres",
        "postgresql://postgres:x@restore_sandbox:5432/restore_sandbox",
        "postgresql://postgres:x@postgres:5432/postgres",
        "postgresql://postgres:x@restore_sandbox:15432/postgres",
    ],
)
def test_admin_login_is_the_superuser_of_the_owners_server_and_trusted_database(
    monkeypatch: pytest.MonkeyPatch, admin: str
) -> None:
    from metrics_book_runner.restore import RestoreError, terminate

    monkeypatch.setenv(
        "RESTORE_DATABASE_URL",
        "postgresql://restore_owner:x@restore_sandbox:5432/restore_sandbox",
    )
    monkeypatch.setenv("RESTORE_ADMIN_DATABASE_URL", admin)
    with pytest.raises(RestoreError, match="restore_target_refused") as refused:
        terminate()
    assert refused.value.refusal.field == "RESTORE_ADMIN_DATABASE_URL"


def test_a_failed_cleanup_names_the_reset_and_the_docs_describe_it() -> None:
    from metrics_book_runner.restore import RestoreError

    suggestion = RestoreError("restore_target_refused", "URL").refusal.suggestion
    assert "drop restore_sandbox as the sandbox admin" in suggestion
    assert "docs/operations/backup-restore.md" in suggestion
    guide = (REPOSITORY / "docs/operations/backup-restore.md").read_text()
    assert "restore_sandbox_refused" not in guide
    assert "cannot measure" not in guide
    assert "ptrace_scope" in guide and "raw bytes" in guide


@pytest.mark.parametrize("seconds", ["4", "601", "nan", "soon"])
def test_job_refuses_a_deadline_it_cannot_keep(
    monkeypatch: pytest.MonkeyPatch, seconds: str
) -> None:
    from metrics_book_runner.jobs.restore_test import job_seconds
    from metrics_book_runner.restore import RestoreError

    monkeypatch.setenv("RESTORE_TIMEOUT_SECONDS", seconds)
    with pytest.raises(RestoreError, match="restore_target_refused"):
        job_seconds()


def test_restore_job_reserves_half_its_sixteen_seconds_for_cleanup(
    context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book_runner.jobs import restore_test
    from metrics_book_runner.restore import RestoreError

    started = 100.0
    clock = [started]
    deadlines: list[tuple[str, float]] = []
    monkeypatch.setenv("RESTORE_TIMEOUT_SECONDS", "16")
    monkeypatch.setenv("BACKUP_AGE_IDENTITY", "synthetic-test-identity")
    monkeypatch.setattr(
        restore_test, "time", SimpleNamespace(monotonic=lambda: clock[0])
    )

    @contextmanager
    def watch(deadline: float, seconds: float) -> Iterator[None]:
        assert seconds == 16
        deadlines.append(("work", deadline))
        yield

    def refused_target() -> None:
        clock[0] = started + 12
        raise RestoreError("restore_target_refused", "RESTORE_DATABASE_URL")

    def cleanup(context: JobContext, deadline: float) -> None:
        deadlines.append(("cleanup", deadline))

    monkeypatch.setattr(restore_test, "watched_sandbox", watch)
    monkeypatch.setattr(restore_test, "target", refused_target)
    monkeypatch.setattr(restore_test, "final_cleanup", cleanup)
    with pytest.raises(RestoreError, match="restore_target_refused"):
        restore_test.run(context)
    assert deadlines == [("work", started + 8), ("cleanup", started + 16)]


def test_sandbox_watch_checks_the_exact_deadline_every_second(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book_runner import restore

    deadline = 108.0
    clock = [0.0]
    waits: list[float] = []
    measured: list[float] = []
    terminated: list[float] = []
    watch = restore.SandboxWatch(restore.DiskLimits(tmp_path, 0, 2**62), deadline, 16)

    class Ticks:
        def wait(self, seconds: float) -> bool:
            waits.append(seconds)
            if len(waits) == 1:
                clock[0] = deadline - 0.001
                return False
            if len(waits) == 2:
                assert watch.breach is None
                assert measured == [deadline - 0.001]
                clock[0] = deadline
                return False
            return True

    def disk_breach(limits: restore.DiskLimits) -> None:
        measured.append(clock[0])

    monkeypatch.setattr(restore, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    monkeypatch.setattr(restore, "disk_breach", disk_breach)
    monkeypatch.setattr(restore, "terminate", lambda: terminated.append(clock[0]))
    monkeypatch.setattr(watch, "stopped", Ticks())
    watch.run()
    assert restore.WATCH_SECONDS == 1.0
    assert waits == [1.0, 1.0, 1.0]
    assert terminated == [deadline]
    assert watch.breach is not None
    assert watch.breach.refusal == watch.timed_out().refusal
    assert watch.breach.refusal.field == "job_timeout_seconds"
    assert watch.breach.refusal.value == 16


def test_restore_worker_terminates_before_each_refused_pass_and_retries_in_two_seconds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book_runner import cli, restore

    events: list[tuple[str, float | None]] = []
    for name in (
        "BACKUP_AGE_IDENTITY",
        "RESTORE_DATABASE_URL",
        "RESTORE_REQUEST_DATABASE_URL",
        "RESTORE_ADMIN_DATABASE_URL",
    ):
        monkeypatch.setenv(name, "synthetic-test-configuration")

    class FinishedPassesError(Exception):
        pass

    def terminate() -> None:
        events.append(("terminate", None))

    def target() -> None:
        events.append(("target", None))
        if len(events) >= 6:
            raise FinishedPassesError
        raise restore.RestoreError("restore_target_refused", "RESTORE_DATABASE_URL")

    def sleep(seconds: float) -> None:
        events.append(("sleep", seconds))
        if len(events) == 6:
            raise FinishedPassesError
        assert len(events) < 6

    monkeypatch.setattr(cli, "Path", lambda _: tmp_path / "restore-ready")
    monkeypatch.setattr(cli, "stoppable", nullcontext)
    monkeypatch.setattr(cli, "time", SimpleNamespace(sleep=sleep))
    monkeypatch.setattr(restore, "terminate", terminate)
    monkeypatch.setattr(restore, "target", target)
    with pytest.raises(FinishedPassesError):
        cli.restore_worker()
    assert cli.IDLE_SECONDS == 2.0
    assert events == [("terminate", None), ("target", None), ("sleep", 2.0)] * 2


def test_disk_floor_counts_writes_between_crossing_samples() -> None:
    from restore_support import write_rate

    from metrics_book_runner.restore import STOP_MARGIN_BYTES

    measured = write_rate(
        [
            (0.0, STOP_MARGIN_BYTES + 1, 100),
            (1.0, STOP_MARGIN_BYTES - 1, 200),
            (2.0, STOP_MARGIN_BYTES - 2, 300),
        ],
        0,
    )
    assert measured["sandbox_bytes_after_stop_line"] == 200


def test_disk_floor_reraises_sampler_failures(monkeypatch: pytest.MonkeyPatch) -> None:
    import restore_support

    attempted = threading.Event()

    def unreadable_free_space() -> int:
        attempted.set()
        raise OSError("sample unavailable")

    monkeypatch.setattr(restore_support, "free_bytes", unreadable_free_space)
    with (
        pytest.raises(OSError, match="sample unavailable"),
        restore_support.sampled_free([]),
    ):
        assert attempted.wait(10), "sampler did not run"
