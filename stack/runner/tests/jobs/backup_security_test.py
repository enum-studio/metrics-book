"""Exercise the shipped backup tools and producer against the real app roles."""

import hashlib
import io
import json
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from types import ModuleType
from uuid import uuid4

import psycopg
import pytest
import testkit
import yaml
from docker_test_support import record_resource
from restore_server_support import PROXY_PORT, capped_sandbox, worker_network
from runner_support import REPOSITORY, local_operator_endpoint, wait_until
from testkit.cerbos import Cerbos
from testkit.postgres import (
    INIT_SCRIPTS,
    PASSWORDS,
    PRIVATE_NETWORK_ATTEMPTS,
    PRIVATE_NETWORK_OVERLAP,
    Database,
    container_name,
    docker,
    joined,
    private_network_subnet,
    published_port,
    wait_for,
)

from metrics_book.dev.brand_image import stage_brand
from metrics_book.dev.test_resources import owned_arguments, resource_labels
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import Project

PHASE_8 = Path(__file__).parent / "fixtures/phase_8_volume"

# Every new app table needs an explicit backup decision here. report_preview
# is classified ahead of Phase 8 so rendered restricted results never persist.
BACKUP_IN = frozenset(
    {
        "action_send",
        "action_send_grant",
        # What counts against a limit. Restored without it, a limit starts from zero.
        "action_total",
        "app_work",
        # Without it a restore starts what a person paused.
        "paused",
        # Without them a restore tells an app's owner again who may see what, and
        # guards nothing until the api has read the policies.
        "sensitive_role",
        "sensitive_holder",
        "alert_check",
        "alert_follow_up",
        "notification",
        "notification_delivery",
        "notification_setting",
        "alert_message",
        "alert_message_event",
        # What a Slack channel was told, or a restored alert tells it all again.
        "alert_channel_event",
        "alert_channel_refusal",
        "delivery_configuration",
        "sync_admission",
        "sync_authorization_request",
        "sync_grant",
        "sync_quota",
        "sync_verification",
        "metric_owner",
        "metric_follower",
        "person_title",
        "personal_alert_rule",
        "saved_view",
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
        "team_home",
        "team_home_item",
        "home_preference",
        "recent_visit",
        "access_assignment",
        "access_state",
        "audit_event",
        "catalog_dbt_test",
        "catalog_edge",
        "catalog_label",
        "catalog_model_folder",
        "catalog_model_test_scope",
        "catalog_node",
        "catalog_sync",
        "chain_limit",
        "change_horizon",
        "dbt_test_result",
        "embedding_usage",
        "installation",
        # The limits an admin set, and what is held against them: a restore
        # that lost either would open spending again.
        "ask_in_search_limit",
        "ask_in_search_use",
        "job_request",
        "oauth_revocation",
        "query_rate",
        "record",
        "record_type",
        "record_version",
        "run",
        "run_step",
        "service_account",
        "service_account_api_key",
        "service_account_key",
        "account",
        "oauth_client",
        "oauth_client_assertion",
        "oauth_client_resource",
        "oauth_consent",
        "oauth_resource",
        "rate_limit",
        "user",
        "warehouse_resource_pipeline",
        "warehouse_resource_pipeline_receipt",
        "warehouse_resource_policy",
        "warehouse_resource_reservation",
        "warehouse_resource_usage",
        "policy_tag_lineage",
        "policy_tag_lineage_column",
        "policy_tag_lineage_flag",
        "publish_intent",
    }
)
BACKUP_OUT = frozenset(
    {
        "access_impersonation",
        "action_send_result",
        "action_send_row",
        "action_send_wait",
        "app_visit",
        "assistant_choice",
        "assistant_request",
        "catalog_demo_profile_binding",
        "catalog_model_sql",
        "catalog_dbt_test_sql",
        "catalog_model_preview",
        "catalog_model_profile",
        "catalog_model_profile_history",
        "compiled_sql",
        "kept_answer",
        "secret_report",
        "secret_report_item",
        "map_tile",
        "map_tile_set",
        "query_execution",
        "query_result",
        "query_result_row",
        "query_result_link",
        "session",
        "sync_caller",
        "verification",
        "oauth_access_token",
        "oauth_refresh_token",
        "device_code",
        "jwks",
        "report_preview",
        "page_preview",
        "page_preview_catalog_scope",
        "page_export",
        "password_link",
        "password_credential",
        "change_record",
        # Which saves the worker asked for and the served generation holds:
        # app backups leave the marts out, so restored counts would say that
        # another warehouse serves a save. The next save starts the type again,
        # and the next chain serves every save from before the restore.
        "record_publish_change",
    }
)


@pytest.fixture(autouse=True)
def backup_cerbos(testkit_cerbos: Cerbos, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CERBOS_URL", testkit_cerbos.url)


def test_existing_phase_8_volume_migrates_and_serves(subprocess: ModuleType) -> None:
    temporary = Path(
        tempfile.mkdtemp(
            prefix=container_name() + "_old-volume-",
            dir=REPOSITORY / ".metrics_book/state",
        )
    )
    baseline = temporary / "before_access"
    # A Phase 8 volume, before access ownership: that version's init script and
    # migration journal. Its migrations are the first ones of today's, unchanged.
    init = baseline / "stack/postgres/init"
    init.mkdir(parents=True)
    shutil.copy2(PHASE_8 / "01_roles_and_databases.sh", init)
    drizzle = baseline / "apps/api/drizzle"
    (drizzle / "meta").mkdir(parents=True)
    journal = PHASE_8 / "_journal.json"
    shutil.copy2(journal, drizzle / "meta/_journal.json")
    pinned = dict(
        line.split("  ", 1)[::-1]
        for line in (PHASE_8 / "migrations.sha256").read_text().splitlines()
    )
    for entry in json.loads(journal.read_text())["entries"]:
        name = f"{entry['tag']}.sql"
        source = REPOSITORY / "apps/api/drizzle" / name
        actual = hashlib.sha256(source.read_bytes()).hexdigest()
        assert actual == pinned.get(name), (
            f"{name} changed in place (sha256 {actual}, baseline "
            f"{pinned.get(name)}). A migration a Phase 8 volume already ran "
            "must never be edited; add a new migration instead."
        )
        shutil.copy2(source, drizzle)
    current = yaml.safe_load((REPOSITORY / "stack/compose.yml").read_text())[
        "services"
    ]["postgres"]
    name = container_name() + "_old_volume"
    volume = name + "_data"
    docker("volume", "create", volume)

    def start(
        initializers: Path, health: list[str], command: Sequence[str] = ()
    ) -> Database:
        check = health[1] if health[0] == "CMD-SHELL" else shlex.join(health[1:])
        docker(
            "run",
            "--detach",
            "--name",
            name,
            "--network=bridge",
            "--publish=127.0.0.1::5432",
            "--memory=512m",
            "--cpus=1",
            "--cap-drop=ALL",
            "--cap-add=CHOWN",
            "--cap-add=DAC_OVERRIDE",
            "--cap-add=FOWNER",
            "--cap-add=SETGID",
            "--cap-add=SETUID",
            "--security-opt=no-new-privileges",
            "--env=POSTGRES_PASSWORD=old_volume_test",
            *(
                f"--env={role.upper()}_PASSWORD=old_volume_test"
                for role in (
                    "migrator",
                    "api_rw",
                    "audit_writer",
                    "jobs_rw",
                    "warehouse",
                    "warehouse_reader",
                    "warehouse_diagnostics",
                    "benchmark_owner",
                    "restore_owner",
                    "backup_reader",
                    "postgres_exporter",
                )
            ),
            f"--volume={volume}:/var/lib/postgresql",
            f"--volume={initializers}:/docker-entrypoint-initdb.d:ro",
            "--health-cmd",
            check,
            "--health-interval=1s",
            "--health-timeout=5s",
            "--health-start-period=10s",
            "--health-retries=10",
            current["image"],
            *command,
        )
        port = published_port(name)
        target = Database(name, port)
        wait_for(target)
        return target

    def application(target: Database, mode: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [
                "pnpm",
                "--filter",
                "@metrics-book/api",
                "exec",
                "tsx",
                "test/access-volume.ts",
            ],
            cwd=REPOSITORY,
            input=json.dumps(
                {
                    "mode": mode,
                    "port": target.port,
                    "migrations": str(baseline / "apps/api/drizzle"),
                }
            ),
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )

    def restart(command: Sequence[str] = ()) -> Database:
        docker("stop", name)
        docker("rm", name)
        target = start(INIT_SCRIPTS, current["healthcheck"]["test"], command)
        deadline = time.monotonic() + 30
        while docker("inspect", "--format={{.State.Health.Status}}", name) != "healthy":
            assert time.monotonic() < deadline, (
                "Existing-volume provisioning did not become healthy"
            )
            time.sleep(0.2)
        return target

    try:
        old = start(
            baseline / "stack/postgres/init", ["CMD", "pg_isready", "-h", "127.0.0.1"]
        )
        with psycopg.connect(
            host="127.0.0.1",
            port=old.port,
            user="postgres",
            password="old_volume_test",
            dbname="metrics_book",
        ) as connection:
            assert connection.execute(
                "select count(*) from pg_roles where rolname='access_owner'"
            ).fetchone() == (0,)
            # As a postgres project's volume had it: an operator gave the export
            # reader and the publisher their logins.
            connection.execute(
                "create role warehouse_export_reader login noinherit "
                "password 'old_volume_test'"
            )
            connection.execute(
                "create role warehouse_publisher login password 'old_volume_test'"
            )
            connection.execute(
                "grant connect on database warehouse "
                "to warehouse_export_reader, warehouse_publisher"
            )
        prepared = application(old, "prepare")
        assert prepared.returncode == 0, prepared.stderr
        upgraded = restart()
        with psycopg.connect(
            host="127.0.0.1",
            port=upgraded.port,
            user="postgres",
            password="old_volume_test",
            dbname="metrics_book",
        ) as connection:
            assert connection.execute(
                "select to_regrole('sync_owner') is not null"
                " and to_regrole('chain_owner') is not null"
            ).fetchone() == (True,)
            # The first start of this version takes the login and the password.
            assert connection.execute(
                "select rolcanlogin, rolpassword is null from pg_authid "
                "where rolname='warehouse_export_reader'"
            ).fetchone() == (False, True)
        served = application(upgraded, "serve")
        assert served.returncode == 0, served.stderr
        assert "served HTTP sign-in: 200" in served.stdout
        with psycopg.connect(
            host="127.0.0.1",
            port=upgraded.port,
            user="postgres",
            password="old_volume_test",
            dbname="metrics_book",
        ) as connection:
            assert connection.execute(
                """select rolcanlogin,rolinherit,rolsuper,rolcreaterole,
                rolcreatedb,rolreplication,rolbypassrls from pg_roles
                where rolname='access_owner'"""
            ).fetchall() == [(False,) * 7]
            assert connection.execute(
                """select member::regrole::text,admin_option,inherit_option,
                set_option from pg_auth_members
                where roleid='access_owner'::regrole"""
            ).fetchall() == [("migrator", False, False, True)]
        provision = [
            "docker",
            "exec",
            upgraded.container,
            "sh",
            "-c",
            current["healthcheck"]["test"][1],
        ]
        # Readiness repeats safely and refuses incompatible ownership.
        subprocess.run(provision, capture_output=True, check=True)
        with psycopg.connect(
            host="127.0.0.1",
            port=upgraded.port,
            user="postgres",
            password="old_volume_test",
            dbname="metrics_book",
            autocommit=True,
        ) as connection:
            for change, undo in (
                ("alter role access_owner login", "alter role access_owner nologin"),
                (
                    "alter role access_owner set search_path=public",
                    "alter role access_owner reset search_path",
                ),
                (
                    "alter role access_owner in database warehouse set search_path=''",
                    "alter role access_owner in database warehouse reset search_path",
                ),
                ("grant access_owner to api_rw", "revoke access_owner from api_rw"),
                ("grant api_rw to access_owner", "revoke api_rw from access_owner"),
                (
                    "grant access_owner to migrator with admin true",
                    "grant access_owner to migrator with admin false",
                ),
                (
                    "grant access_owner to migrator with inherit true",
                    "grant access_owner to migrator with inherit false",
                ),
                (
                    "grant access_owner to migrator with set false",
                    "grant access_owner to migrator with set true",
                ),
            ):
                connection.execute(change)
                try:
                    refused = subprocess.run(
                        provision, capture_output=True, text=True, check=False
                    )
                    assert refused.returncode != 0
                    assert "Incompatible access_owner" in refused.stderr
                finally:
                    connection.execute(undo)
            connection.execute("grant sync_owner to api_rw")
            try:
                refused = subprocess.run(
                    provision, capture_output=True, text=True, check=False
                )
                assert refused.returncode != 0
                assert "Incompatible sync_owner" in refused.stderr
            finally:
                connection.execute("revoke sync_owner from api_rw")
            subprocess.run(provision, capture_output=True, check=True)

        # An old volume keeps the databases, logins and passwords of the removed
        # warehouse. They still work under the image's own authentication file, so
        # it is the stack's that keeps them out.
        def login(target: Database, role: str, database: str) -> str:
            with psycopg.connect(
                host="127.0.0.1",
                port=target.port,
                user=role,
                password="old_volume_test",
                dbname=database,
            ) as connection:
                return connection.info.user

        retired = {
            "warehouse": "warehouse",
            "warehouse_publisher": "warehouse",
            "warehouse_reader": "warehouse",
            "warehouse_diagnostics": "warehouse",
            "benchmark_owner": "warehouse_benchmark",
        }
        for role, database in retired.items():
            assert login(upgraded, role, database) == role
        # Compose fills in each setting's default; docker run would hand Postgres
        # the variable's text, which it refuses to start with.
        confined = restart(
            [re.sub(r"\$\{\w+:-([^}]*)\}", r"\1", part) for part in current["command"]]
        )
        assert login(confined, "api_rw", "metrics_book") == "api_rw"
        for role, database in retired.items():
            for target in (database, "metrics_book"):
                with pytest.raises(
                    psycopg.OperationalError, match=r"pg_hba\.conf rejects"
                ):
                    login(confined, role, target)
    finally:
        docker("rm", "--force", "--volumes", name)
        docker("volume", "rm", volume)
        shutil.rmtree(temporary)


def assert_backup_classification(
    connection: psycopg.Connection[tuple[object, ...]],
) -> None:
    tables = {
        (row[0], row[1])
        for row in connection.execute("""select n.nspname,c.relname
        from pg_class c join pg_namespace n on n.oid=c.relnamespace
        where n.nspname not in ('pg_catalog','information_schema','drizzle')
        and n.nspname not like 'pg_toast%' and c.relkind in ('r','p','m')
        and not exists (select 1 from pg_depend d where d.objid=c.oid
            and d.classid='pg_class'::regclass and d.deptype='e')""")
    }
    known = {
        (name.rpartition(".")[0] or "public", name.rpartition(".")[2])
        for name in BACKUP_IN | BACKUP_OUT
    }
    unknown = tables - known
    assert not unknown, (
        f"Classify {sorted(unknown)} in "
        "stack/runner/tests/jobs/backup_security_test.py BACKUP_IN or BACKUP_OUT"
    )


def test_every_migrated_public_table_has_a_backup_classification(
    database: Database,
) -> None:
    import re

    with psycopg.connect(database.url("migrator")) as connection:
        assert_backup_classification(connection)
    assert not BACKUP_IN & BACKUP_OUT
    producer = (
        REPOSITORY / "stack/runner/src/metrics_book_runner/jobs/backup.py"
    ).read_text()
    exclusions = set(re.findall(r'"--exclude-table-data=([^"\n]+)"', producer))
    assert exclusions == BACKUP_OUT


@pytest.mark.parametrize("relation", ["schema", "materialized"])
def test_classification_refuses_new_schemas_and_materialized_views(
    database: Database, relation: str
) -> None:
    with psycopg.connect(database.url("migrator")) as connection:
        if relation == "schema":
            connection.execute("create schema classification_probe")
            connection.execute(
                "create table classification_probe.secret_rows (value text)"
            )
            name = "secret_rows"
        else:
            connection.execute(
                "create materialized view classification_probe as select 1 as value"
            )
            name = "classification_probe"
        try:
            with pytest.raises(AssertionError, match=name) as error:
                assert_backup_classification(connection)
            assert "backup_security_test.py" in str(error.value)
        finally:
            connection.rollback()


@contextmanager
def fresh_recovery_server() -> Iterator[Database]:
    import os
    import re

    name = container_name() + "_recovery_" + uuid4().hex[:8]
    record_resource("container", name)
    procedure = (REPOSITORY / "docs/operations/backup-restore.md").read_text()
    commands = re.search(r"```bash create-target\n(.*?)```", procedure, re.S)
    assert commands is not None
    try:
        # The runbook's docker run goes through the labelling wrapper; no
        # argument equals the sentinel, so no cidfile is written.
        with tempfile.TemporaryDirectory() as wrappers:
            path = recovery_docker_path(Path(wrappers) / "docker", os.environ["PATH"])
            subprocess.run(
                ["/bin/bash", "-c", commands[1]],
                check=True,
                stdout=subprocess.DEVNULL,
                env={
                    **os.environ,
                    "PATH": path,
                    "RECOVERY_API": name + "-no-api",
                    "RECOVERY_TEST_CIDFILE": os.devnull,
                    "RECOVERY_SERVER": name,
                    "RECOVERY_DATA_NAME": container_name()
                    + "_recovery_"
                    + uuid4().hex[:8],
                    "RECOVERY_PORT": "0",
                    "POSTGRES_INIT_DIR": str(INIT_SCRIPTS),
                    **{
                        role.upper() + "_PASSWORD": password
                        for role, password in PASSWORDS.items()
                    },
                },
            )
        target = Database(name, published_port(name))
        wait_for(target)
        local = ["psql", "-Upostgres", "-dmetrics_book", "-Atc"]
        assert (
            docker("exec", name, *local, "show hba_file")
            == "/docker-entrypoint-initdb.d/pg_hba.conf"
        )
        for role, database in (
            ("postgres", "metrics_book"),
            ("api_rw", "restore_sandbox"),
        ):
            with pytest.raises(psycopg.OperationalError, match=r"pg_hba\.conf rejects"):
                psycopg.connect(target.url(role), dbname=database)
        with local_operator_endpoint(target) as port:
            yield Database(name, target.port, operator_port=port)
    finally:
        # The harness owns this server and its anonymous volumes.
        if docker("ps", "--all", "--quiet", "--filter", f"name=^{name}$"):
            docker("rm", "--force", "--volumes", name)


def compare_schema(
    reference: Database,
    recovery: Database,
    directory: Path,
    run: tuple[str, ...] = ("compare-schema", "clear-logins"),
) -> subprocess.CompletedProcess[str]:
    """Run the runbook's compare-schema, then its clear-logins if that passed.

    `run` names the blocks to run, in runbook order, to try one on its own."""
    import os
    import re

    procedure = (REPOSITORY / "docs/operations/backup-restore.md").read_text()
    names = re.findall(r"```bash ([a-z-]+)", procedure)
    order = ["restore-app", "migrate-reference", "compare-schema", "clear-logins"]
    startup = [*order, "create-recovery-network", "start-api"]
    assert [name for name in names if name in startup] == startup
    assert [n for n in order[2:] if n in run] == list(run)
    blocks = [re.search(f"```bash {n}\n(.*?)```", procedure, re.S) for n in run]
    return subprocess.run(
        ["/bin/bash", "-c", "".join(block[1] for block in blocks if block)],
        env={
            **os.environ,
            "REFERENCE_SERVER": reference.container,
            "RECOVERY_SERVER": recovery.container,
            "RECOVERY_DIR": str(directory),
            "PGHOST": "127.0.0.1",
            "PGPORT": str(recovery.port),
            "PGDATABASE": "metrics_book",
            "PGUSER": "migrator",
            "PGPASSWORD": PASSWORDS["migrator"],
        },
        capture_output=True,
        text=True,
        check=False,
    )


@pytest.fixture
def recovery_target(server: Database) -> Iterator[Database]:
    with fresh_recovery_server() as target:
        yield target


@pytest.fixture
def reference_target(server: Database) -> Iterator[Database]:
    with fresh_recovery_server() as target:
        yield target


@pytest.fixture(scope="session")
def backup_image(runner_image: str) -> str:
    return runner_image


@pytest.fixture(scope="module")
def backup_sandbox(backup_image: str, server: Database) -> Iterator[Database]:
    # The backup container shares the server's network namespace. A Linux
    # engine has no host.docker.internal, so the server joins the sandbox's
    # worker network and the container reaches the sandbox's proxy there.
    with (
        capped_sandbox(backup_image) as sandbox,
        joined(worker_network(sandbox), server),
    ):
        yield sandbox


@pytest.fixture(scope="module")
def sandbox_proxy_address(backup_sandbox: Database) -> str:
    """The sandbox proxy's IPv4 address on the sandbox's worker network."""
    import ipaddress

    address = docker(
        "inspect",
        "--format",
        '{{(index .NetworkSettings.Networks "'
        + worker_network(backup_sandbox)
        + '").IPAddress}}',
        backup_sandbox.container + "_probe",
    )
    # An empty address would send libpq to a local socket instead.
    return str(ipaddress.IPv4Address(address))


def evidence_folder(tmp_path: "Path") -> "Path":
    """What a direct backup case writes, bound at /evidence."""
    return tmp_path / "evidence"


def own_evidence(backup_image: str, tmp_path: "Path", owner: str) -> None:
    docker(
        "run",
        "--rm",
        f"--name={container_name()}_backup_owner",
        "--user=0:0",
        "--network=none",
        "--read-only",
        "--security-opt=no-new-privileges",
        "--pids-limit=16",
        "--cap-drop=ALL",
        "--cap-add=CHOWN",
        # Root needs it to list the worker's 0700 folders on a Linux engine.
        "--cap-add=DAC_READ_SEARCH",
        f"--volume={evidence_folder(tmp_path)}:/evidence",
        "--entrypoint=chown",
        backup_image,
        "-R",
        owner,
        "/evidence",
    )


@pytest.fixture
def backup_case(
    backup_image: str,
    database: Database,
    project: Project,
    tmp_path: "Path",
    sandbox_proxy_address: str,
    request: pytest.FixtureRequest,
) -> tuple[list[str], bytes]:
    import json
    import os

    worker = (
        request.getfixturevalue("backup_worker")
        if getattr(request, "param", None) == "exec"
        else None
    )
    original_hba = docker(
        "exec",
        "--user=postgres",
        database.container,
        "sh",
        "-c",
        'cat "$PGDATA/pg_hba.conf"',
    )

    def restore_hba() -> None:
        subprocess.run(
            [
                "docker",
                "exec",
                "--interactive",
                "--user=postgres",
                database.container,
                "sh",
                "-c",
                'cat > "$PGDATA/pg_hba.conf"; pg_ctl reload -D "$PGDATA"',
            ],
            input=original_hba,
            text=True,
            check=True,
            capture_output=True,
        )

    request.addfinalizer(restore_hba)
    # The shipped image trusts loopback by default. This test must exercise
    # libpq password authentication over TCP, including its refusal path.
    docker(
        "exec",
        "--user=postgres",
        database.container,
        "sh",
        "-c",
        'sed -i s/trust/scram-sha-256/g "$PGDATA/pg_hba.conf" && '
        'pg_ctl reload -D "$PGDATA"',
    )
    # Only credentials generated by this session's fixture cross this boundary.
    if worker is None:
        # Its own folder: on a Linux engine the chown is real, and owning
        # tmp_path would lock the test user out of the project beside it.
        evidence_folder(tmp_path).mkdir()
        own_evidence(backup_image, tmp_path, "1001:1000")
        # pytest cannot remove a worker-owned 0700 folder on a Linux engine.
        test_user = f"{os.getuid()}:{os.getgid()}"
        request.addfinalizer(lambda: own_evidence(backup_image, tmp_path, test_user))
    settings = {
        "DATABASE_URL": database.url("jobs_rw").replace(
            f"127.0.0.1:{database.port}", "127.0.0.1:5432"
        ),
        "BACKUP_DATABASE_URL": database.url("backup_reader").replace(
            f"127.0.0.1:{database.port}", "127.0.0.1:5432"
        ),
        "TEST_EVIDENCE": "/evidence",
        "TEST_MIGRATOR": PASSWORDS["migrator"],
        "TEST_RESTORE": PASSWORDS["restore_owner"],
        "TEST_RESTORE_HOST": sandbox_proxy_address,
        "TEST_RESTORE_PORT": str(PROXY_PORT),
        "TEST_ROLES": {
            role: PASSWORDS[role]
            for role in ("api_rw", "audit_writer", "jobs_rw", "backup_reader")
        },
    }
    if worker is not None:
        root = "/test/" + uuid4().hex
        docker("exec", worker, "mkdir", root)
        store = "/project-store/" + uuid4().hex
        docker("exec", "--user=0:0", worker, "mkdir", store)
        # docker cp cannot write into a tmpfs mount, so the project arrives as a
        # tar stream. root owns it and removes every write bit, so the case user
        # cannot restore them, as with the read-only bind mount it replaces.
        archive = io.BytesIO()

        def owned_by_root(member: tarfile.TarInfo) -> tarfile.TarInfo:
            member.uid = member.gid = 0
            member.uname = member.gname = "root"
            return member

        with tarfile.open(fileobj=archive, mode="w") as tar:
            tar.add(project.root, arcname="project", filter=owned_by_root)
        subprocess.run(
            [
                "docker",
                "exec",
                "--interactive",
                "--user=0:0",
                worker,
                "/app/.venv/bin/python",
                "-c",
                "import sys, tarfile; tarfile.open(fileobj=sys.stdin.buffer, "
                "mode='r|').extractall(sys.argv[1], filter='data')",
                store,
            ],
            input=archive.getvalue(),
            check=True,
            timeout=60,
        )
        docker(
            "exec",
            "--user=0:0",
            f"--workdir={store}",
            worker,
            "chmod",
            "-R",
            "a-w",
            "project",
        )
        script = SCENARIO.replace('Path("/test")', f"Path({root!r})").replace(
            'Path("/project")', f"Path({(store + '/project')!r})"
        )
        return [
            "docker",
            "exec",
            "--interactive",
            worker,
            "/app/.venv/bin/python",
            "-c",
            script,
        ], json.dumps(settings).encode()
    # Test the current producer source, including mutation probes, using the
    # actual shipped tools and installed dependencies from the built image.
    command = [
        "docker",
        "run",
        "--rm",
        "--interactive",
        "--name",
        container_name() + "_backup_" + uuid4().hex[:8],
        "--network",
        f"container:{database.container}",
        "--read-only",
        # As stack/compose.yml runs the worker: it refuses a hard core limit of 0.
        "--ulimit=core=1",
        "--cap-drop=ALL",
        "--user=1001:1000",
        "--security-opt=no-new-privileges",
        "--tmpfs=/test:rw,uid=1001,gid=1000,mode=0700",
        "--tmpfs=/tmp:rw",
        "--mount",
        f"type=bind,source={evidence_folder(tmp_path)},target=/evidence",
        "--mount",
        f"type=bind,source={project.root},target=/project,readonly",
        "--mount",
        f"type=bind,source={REPOSITORY / 'docs/operations/backup-restore.md'},"
        "target=/recovery-doc.md,readonly",
        "--mount",
        f"type=bind,source={REPOSITORY / 'stack/runner/src'},"
        "target=/runner-source,readonly",
        "--mount",
        f"type=bind,source={REPOSITORY / 'apps/cli/src'},"
        "target=/core/apps/cli/src,readonly",
        "--mount",
        f"type=bind,source={REPOSITORY / 'apps/api/drizzle'},"
        "target=/migrations,readonly",
        "--env=PYTHONPATH=/runner-source:/core/apps/cli/src",
        "--entrypoint",
        "/app/.venv/bin/python",
        backup_image,
        "-c",
        SCENARIO,
    ]
    return command, json.dumps(settings).encode()


@pytest.fixture(scope="module")
def backup_worker(backup_image: str, server: Database) -> Iterator[str]:
    name = container_name() + "_backup_cases"
    try:
        docker(
            "run",
            "--detach",
            "--name=" + name,
            "--network=container:" + server.container,
            "--read-only",
            "--ulimit=core=1",
            "--cap-drop=ALL",
            "--user=1001:1000",
            "--security-opt=no-new-privileges",
            "--init",
            "--pids-limit=256",
            "--tmpfs=/test:rw,uid=1001,gid=1000,mode=0700",
            "--tmpfs=/project-store:rw,uid=0,gid=0,mode=0755",
            "--tmpfs=/tmp:rw",
            "--mount",
            f"type=bind,source={REPOSITORY / 'docs/operations/backup-restore.md'},"
            "target=/recovery-doc.md,readonly",
            "--mount",
            f"type=bind,source={REPOSITORY / 'stack/runner/src'},"
            "target=/runner-source,readonly",
            "--mount",
            f"type=bind,source={REPOSITORY / 'apps/cli/src'},"
            "target=/core/apps/cli/src,readonly",
            "--mount",
            f"type=bind,source={REPOSITORY / 'apps/api/drizzle'},"
            "target=/migrations,readonly",
            "--env=PYTHONPATH=/runner-source:/core/apps/cli/src",
            "--entrypoint=/app/.venv/bin/python",
            backup_image,
            "-c",
            "import time; time.sleep(86400)",
        )
        yield name
    finally:
        docker("rm", "--force", name)


SCENARIO = r"""
import errno, json, os, subprocess, sys
from pathlib import Path
import psycopg
from metrics_book.project import load_project
from metrics_book_runner import records
from metrics_book_runner.context import JobContext, StepFailed
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.backup import resolve_backup
from metrics_book_runner.jobs.backup import run

settings = json.loads(sys.stdin.buffer.read())
os.environ.update(
    {key: value for key, value in settings.items() if isinstance(value, str)}
)
root = Path("/test")
try:
    (Path("/project") / "write-probe").write_text("must fail")
except OSError as error:
    assert error.errno in (errno.EACCES, errno.EROFS), error
else:
    raise AssertionError("backup project is writable")
os.environ["BACKUP_URI"] = (root / "backups").as_uri()
identity = subprocess.run(
    ["/usr/local/bin/age-keygen"], capture_output=True, check=True
).stdout
recipient = (
    subprocess.run(
        ["/usr/local/bin/age-keygen", "-y"],
        input=identity,
        capture_output=True,
        check=True,
    )
    .stdout.decode()
    .strip()
)
os.environ["BACKUP_AGE_RECIPIENT"] = recipient
if sys.argv[1] == "wrong-password":
    from psycopg.conninfo import conninfo_to_dict, make_conninfo

    parameters = conninfo_to_dict(os.environ["BACKUP_DATABASE_URL"])
    parameters["password"] = "deliberately_wrong_password"
    os.environ["BACKUP_DATABASE_URL"] = make_conninfo(**parameters)
assert subprocess.check_output(["/usr/local/bin/age", "--version"]).strip() == b"v1.3.2"
assert b"18.7" in subprocess.check_output(["/usr/local/bin/pg_dump", "--version"])
assert b"18.7" in subprocess.check_output(["/usr/local/bin/pg_restore", "--version"])
assert b"18.7" in subprocess.check_output(["/usr/local/bin/psql", "--version"])
with psycopg.connect(
    host="127.0.0.1",
    dbname="metrics_book",
    user="migrator",
    password=settings["TEST_MIGRATOR"],
) as source:
    source.execute("create schema if not exists drizzle")
    source.execute(
        "create table if not exists drizzle.__drizzle_migrations "
        "(id serial primary key, hash text not null, created_at bigint)"
    )
    import hashlib

    journal = json.loads(Path("/migrations/meta/_journal.json").read_text())["entries"]
    source.execute("truncate drizzle.__drizzle_migrations")
    for entry in journal:
        digest = hashlib.sha256(
            (Path("/migrations") / (entry["tag"] + ".sql")).read_bytes()
        ).hexdigest()
        source.execute(
            "insert into drizzle.__drizzle_migrations(hash, created_at) values (%s,%s)",
            (digest, entry["when"]),
        )
    expected_version = digest
    source.execute("drop table if exists public.backup_stream")
    source.execute(
        "create table if not exists public.backup_sentinel(value text "
        "check(value <> 'synthetic_restore_statement_9383'))"
    )
    source.execute("truncate public.backup_sentinel")
    source.execute(
        "with preview_run as (insert into run (job,trigger,git_sha,status) "
        "values ('backup','manual',repeat('a',40),'passed') returning id) "
        "insert into report_preview "
        "(report_path,role,theme,png,sha256,rendered_at,run_id) "
        "select 'synthetic_preview.html','viewer','light',"
        "decode('89504e470d0a1a0a','hex'),%s,now(),id from preview_run",
        (hashlib.sha256(bytes.fromhex("89504e470d0a1a0a")).hexdigest(),),
    )
    source.execute(
        "insert into page_preview(page_path,role,theme,png,sha256,rendered_at,run_id) "
        "select 'overview',role,theme,png,sha256,rendered_at,run_id "
        "from report_preview "
        "where report_path='synthetic_preview.html'"
    )
    # About 250 KB compressed: an archive that fits in a pipe hides a reader that
    # stops early, as pg_restore --list does.
    source.execute(
        "insert into public.backup_sentinel select 'synthetic_literal_9383 ' || "
        "string_agg(md5(i::text), '') from generate_series(1, 16000) i"
    )
    source.execute(
        "insert into query_execution(request_id, sql, git_sha) values "
        "(gen_random_uuid(), 'synthetic_trace_9383', %s)",
        ("a" * 40,),
    )
    for statement in (
        (
            'insert into "user"(id,name,email,provider) values '
            "('backup_user','Backup','backup@test.invalid','dev') on conflict"
            " do nothing"
        ),
        (
            "insert into session(id,expires_at,token,updated_at,user_id) "
            "values ('backup_session',now()+interval '1 "
            "day','synthetic_session_token',now(),'backup_user') on conflict "
            "do nothing"
        ),
        (
            "insert into "
            "account(id,account_id,provider_id,user_id,access_token,refresh_token,id_token,updated_at)"
            " values "
            "('backup_account','test','acme','backup_user',null,null,null,now())"
            " on conflict do nothing"
        ),
        (
            "insert into verification(id,identifier,value,expires_at) values "
            "('backup_verification','test','synthetic_verification',now()+interval"
            " '1 day') on conflict do nothing"
        ),
        (
            "insert into "
            "oauth_client(id,client_id,redirect_uris,token_endpoint_auth_method)"
            " values ('backup_client','backup_client','{}','none') on "
            "conflict do nothing"
        ),
        (
            "insert into "
            "oauth_refresh_token(id,token,client_id,user_id,expires_at,created_at,scopes)"
            " values "
            "('backup_refresh','synthetic_refresh','backup_client','backup_user',now()+interval"
            " '1 day',now(),'{}') on conflict do nothing"
        ),
        (
            "insert into "
            "oauth_access_token(id,token,client_id,expires_at,created_at,scopes)"
            " values "
            "('backup_access','synthetic_access','backup_client',now()+interval"
            " '1 day',now(),'{}') on conflict do nothing"
        ),
        (
            "insert into "
            "device_code(id,device_code,user_code,expires_at,status) values "
            "('backup_device','synthetic_device','BCDFGHJK',now()+interval '1"
            " hour','pending') on conflict do nothing"
        ),
        (
            "insert into "
            "query_result(id,principal_kind,principal_id,dataset,aql_hash,sql_hash,columns,total_rows,bytes,expires_at)"
            " values "
            "('00000000-0000-4000-8000-000000000001','person','backup_user','test','test','test','[]',1,10,now()+interval"
            " '24 hours') on conflict do nothing"
        ),
        (
            "insert into "
            "query_result_row(result_id,ordinal,cells,principal_kind,principal_id)"
            " values "
            "('00000000-0000-4000-8000-000000000001',0,'[\"synthetic_stored_result\"]','person','backup_user')"
            " on conflict do nothing"
        ),
        (
            "insert into "
            "query_result_link(digest,result_id,principal_kind,principal_id,expires_at,connection)"
            " values "
            "(decode(repeat('ab',32),'hex'),'00000000-0000-4000-8000-000000000001','person','backup_user',now()+interval"
            " '10 minutes',jsonb_build_object('kind','session','id','backup_session'))"
            " on conflict do nothing"
        ),
    ):
        source.execute(statement)
    source.execute("delete from jwks")
    source.execute(
        "insert into jwks(id,public_key,private_key,created_at) values "
        "('backup_jwks','synthetic_public','synthetic_issuer_private',now())"
    )
    if sys.argv[1] == "truncated":
        source.execute(
            (
                "create table backup_stream as select n, md5(n::text) as value "
                "from generate_series(1,1000000) n"
            )
        )
if sys.argv[1] == "schedule":
    import time
    from metrics_book_runner.jobs import catalog

    assert str(catalog.__file__).startswith("/runner-source/"), (
        "catalog imports from the shallow mounted source tree"
    )
    os.environ["GIT_SHA"] = "a" * 40
    os.environ["MB_TEST_SOURCE_TOKEN"] = "synthetic_scheduler_source"
    for arguments in (["worker"], ["worker", "--with-scheduler"]):
        with psycopg.connect(settings["DATABASE_URL"], autocommit=True) as probe:
            request_id = records.request_job(
                probe, "noop", {}, by="test", trigger="schedule"
            )
            child = subprocess.Popen(
                ["/app/.venv/bin/mbr", *arguments],
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
            )
            try:
                end = time.monotonic() + 20
                while time.monotonic() < end:
                    status = probe.execute(
                        "select run.status from job_request request join run "
                        "on request.run_id=run.id where request.id=%s",
                        (request_id,),
                    ).fetchone()
                    if status == ("passed",):
                        break
                    assert child.poll() is None, (
                        "worker exited before the scheduled request completed",
                        child.returncode,
                        child.communicate(timeout=15)[0],
                    )
                    time.sleep(0.05)
                else:
                    raise AssertionError("unrelated scheduled request did not run")
                assert child.poll() is None
                if "--with-scheduler" in arguments:
                    crontabs = list(Path("/tmp").glob("*/crontab"))
                    assert len(crontabs) == 1
                    rendered = crontabs[0].read_text()
                    assert "0 2 * * * mbr request backup" in rendered
                    assert "0 0 1 1 * mbr request backup" not in rendered
            finally:
                child.terminate()
                output, _ = child.communicate(timeout=15)
                print(output, flush=True)
            assert "maintenance_schedule_gap" in output
            assert "override must run at least daily" not in output
    sys.exit(0)

with psycopg.connect(settings["DATABASE_URL"], autocommit=True) as connection:
    run_id = records.start_run(
        connection, job="backup", trigger="schedule", git_sha="a" * 40
    )
    assert take_build_lock(connection, 0)
    context = JobContext(
        connection=connection,
        run_id=run_id,
        project=load_project(Path("/project")),
        git_sha="a" * 40,
        args={},
        secret_values=tuple(
            value for value in settings.values() if isinstance(value, str)
        ),
    )
    if sys.argv[1] == "budget":
        from uuid import uuid4
        from datetime import UTC, datetime, timedelta

        (root / "backups").mkdir(mode=0o700)
        for offset in range(7):
            old = (datetime.now(UTC) - timedelta(days=40, seconds=offset)).strftime(
                "%Y%m%dT%H%M%SZ-"
            ) + str(uuid4())
            with (root / "backups" / (old + ".dump.age")).open("wb") as stream:
                stream.truncate(100 * 1024**2)
        run(context)
        result = connection.execute(
            "select detail->'result'->'items'->0->'values' from run_step "
            "where run_id=%s and name='result'",
            (run_id,),
        ).fetchone()[0]
        assert result["expiry_timeout_seconds"] >= 30 + 7 * 100 / 16
    elif sys.argv[1] == "bound":
        (root / "backups").mkdir(mode=0o700)
        for number in range(10050):
            (root / "backups" / f"junk-{number}").touch()
        try:
            run(context)
        except ValueError as error:
            assert str(error).startswith("backup_expiry_incomplete:")
        else:
            raise AssertionError("incomplete expiry passed the backup job")
        result = connection.execute(
            "select detail->'result'->'items'->0->'values' from run_step "
            "where run_id=%s and name='result'",
            (run_id,),
        ).fetchone()[0]
        assert result["expiry_validation_incomplete"]
        assert not result["expiry_scan_complete"]
    elif sys.argv[1] == "second-database-connect":
        try:
            run(context)
        except ValueError as error:
            assert str(error) == "backup source role is not read-only"
        else:
            raise AssertionError("CONNECT on a second database did not refuse backup")
        assert list((root / "backups").iterdir()) == []
    elif sys.argv[1] == "wrong-password":
        try:
            run(context)
        except ValueError as error:
            assert str(error) == "backup source connection refused"
        else:
            raise AssertionError("wrong TCP password published an archive")
        assert list((root / "backups").iterdir()) == []
    elif sys.argv[1] == "truncated":
        import signal, threading, time

        killed = threading.Event()

        def interrupt_dump():
            end = time.monotonic() + 60
            while time.monotonic() < end:
                members = (
                    list((root / "backups").glob(".*.dump.age"))
                    if (root / "backups").exists()
                    else []
                )
                if any(member.stat().st_size > 65536 for member in members):
                    for process in Path("/proc").iterdir():
                        if process.name.isdecimal():
                            try:
                                name = (process / "comm").read_text().strip()
                            except FileNotFoundError:
                                continue
                            if name == "pg_dump":
                                os.kill(int(process.name), signal.SIGKILL)
                                killed.set()
                                return
                time.sleep(0.005)

        interrupter = threading.Thread(target=interrupt_dump, daemon=True)
        interrupter.start()
        try:
            run(context)
        except StepFailed as error:
            assert error.output_tail == "pipeline_failed"
        else:
            raise AssertionError("killed pg_dump published a complete partial archive")
        finally:
            interrupter.join(timeout=5)
        assert killed.is_set()
        assert list((root / "backups").iterdir()) == []
    elif sys.argv[1] == "failure":
        os.environ["BACKUP_AGE_RECIPIENT"] = "invalid-recipient"
        try:
            run(context)
        except StepFailed as error:
            assert error.output_tail == "pipeline_failed"
        else:
            raise AssertionError("encryption failure was accepted")
        try:
            resolve_backup(root / "backups", "latest")
        except ValueError as error:
            assert str(error) == "no complete backup"
        else:
            raise AssertionError("failed encryption published an archive")
        assert list((root / "backups").iterdir()) == []
        try:
            context.run_pipeline(
                "timeout",
                "backup",
                [
                    [
                        sys.executable,
                        "-c",
                        "import os,signal; "
                        "assert not {'DATABASE_URL','TEST_RESTORE'} "
                        "& os.environ.keys(); "
                        "signal.pause()",
                    ],
                    [sys.executable, "-c", "import sys; sys.stdin.buffer.read()"],
                ],
                [{}, {}],
                timeout_seconds=0.1,
            )
        except StepFailed as error:
            assert error.output_tail == "pipeline_timeout"
        else:
            raise AssertionError("pipeline deadline was ignored")
        assert (
            connection.execute(
                "select count(*) from run_step where run_id=%s and status='failed'",
                (run_id,),
            ).fetchone()[0]
            == 2
        )
    else:
        run(context)
        archive = resolve_backup(root / "backups", "latest")
        assert archive.schema_version == expected_version
        assert b"synthetic_literal_9383" not in archive.ciphertext.read_bytes()
        assert (root / "backups").stat().st_mode & 0o777 == 0o700
        assert all(
            p.stat().st_mode & 0o777 == 0o600 for p in (root / "backups").iterdir()
        )
        plaintext = subprocess.check_output(
            ["/usr/local/bin/age", "-d", "-i", "/dev/stdin", str(archive.ciphertext)],
            input=identity,
        )
        toc = subprocess.check_output(
            ["/usr/local/bin/pg_restore", "--list"], input=plaintext
        )
        del plaintext
        (root / "restore.list").write_bytes(b"\n".join(
            line for line in toc.splitlines() if b" SCHEMA - drizzle " not in line))
        decrypt = subprocess.Popen(
            ["/usr/local/bin/age", "-d", "-i", "/dev/stdin", str(archive.ciphertext)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
        )
        restore = subprocess.Popen(
            [
                "/usr/local/bin/pg_restore",
                "--exit-on-error",
                "--no-owner",
                "--no-privileges",
                "--no-comments",
                "-d",
                "restore_sandbox",
                "--use-list=" + str(root / "restore.list"),
            ],
            stdin=decrypt.stdout,
            env={
                "PGHOST": settings["TEST_RESTORE_HOST"],
                "PGPORT": settings["TEST_RESTORE_PORT"],
                "PGUSER": "restore_owner",
                "PGPASSWORD": settings["TEST_RESTORE"],
            },
        )
        decrypt.stdout.close()
        decrypt.stdin.write(identity)
        decrypt.stdin.close()
        restore.wait(timeout=30)
        assert decrypt.wait(timeout=30) == restore.returncode == 0
        with psycopg.connect(
            host=settings["TEST_RESTORE_HOST"],
            port=settings["TEST_RESTORE_PORT"],
            dbname="restore_sandbox",
            user="restore_owner",
            password=settings["TEST_RESTORE"],
        ) as target:
            assert target.execute("select count(*) from report_preview").fetchone() == (
                0,
            )
            page_rows = target.execute("select count(*) from page_preview").fetchone()
            assert page_rows == (0,)
            assert target.execute(
                "select count(*) from backup_sentinel"
            ).fetchone() == (1,)
            assert target.execute(
                "select count(*) from query_execution"
            ).fetchone() == (0,)
            assert target.execute(
                (
                    "select count(*) from query_result union all select count(*) from"
                    " query_result_row union all select count(*) from "
                    "query_result_link"
                )
            ).fetchall() == [(0,), (0,), (0,)]
            assert (
                target.execute(
                    (
                        "select count(*) from session union all select count(*) from "
                        "jwks union all select count(*) from verification union all "
                        "select count(*) from oauth_access_token union all select "
                        "count(*) from oauth_refresh_token "
                        "union all select count(*) from"
                        " device_code"
                    )
                ).fetchall()
                == [(0,)] * 6
            )
            assert target.execute(
                "select account_id,access_token,refresh_token,id_token "
                "from account where id='backup_account'"
            ).fetchone() == ("test", None, None, None)
            for table, count in archive.sentinels.items():
                from psycopg import sql as composition

                assert target.execute(
                    composition.SQL("select count(*) from {}.{}").format(
                        *(composition.Identifier(p) for p in table.split("."))
                    )
                ).fetchone() == (count,)
        identity_path = root / "identity.txt"
        identity_path.write_bytes(identity)
        identity_path.chmod(0o600)
        # Execute the exact command block the operator reads.
        import re

        procedure = Path("/recovery-doc.md").read_text()
        commands = re.search(r"```bash restore-app\n(.*?)```", procedure, re.S).group(1)
        restored = subprocess.run(
            ["/bin/bash", "-c", commands],
            env={
                "PATH": "/usr/local/bin:/usr/bin:/bin",
                "PGHOST": settings["TEST_TARGET"],
                "PGPORT": "5432",
                "PGDATABASE": "metrics_book",
                "PGUSER": "migrator",
                "PGPASSWORD": settings["TEST_MIGRATOR"],
                "AGE_IDENTITY_FILE": str(identity_path),
                "BACKUP_ARCHIVE": str(archive.ciphertext),
                "RECOVERY_DIR": str(root),
            },
        )
        assert restored.returncode == 0
        original_toc = (root / "restore-toc.txt").read_text().splitlines()
        app_toc = (root / "restore-app-toc.txt").read_text().splitlines()
        with psycopg.connect(
            host=settings["TEST_TARGET"],
            dbname="metrics_book",
            user="migrator",
            password=settings["TEST_MIGRATOR"],
        ) as target:
            assert target.execute("select count(*) from jwks").fetchone() == (0,)
        failed_decrypt = subprocess.Popen(
            [
                "age",
                "--decrypt",
                "--identity",
                str(identity_path),
                str(archive.ciphertext),
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )
        failed_restore = subprocess.run(
            [
                "/usr/local/bin/pg_restore",
                "--exit-on-error",
                "--schema-only",
                "--table=backup_sentinel",
                "--dbname=metrics_book",
            ],
            stdin=failed_decrypt.stdout,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            env={
                "PGHOST": settings["TEST_TARGET"],
                "PGPORT": "5432",
                "PGDATABASE": "metrics_book",
                "PGUSER": "migrator",
                "PGPASSWORD": settings["TEST_MIGRATOR"],
            },
        )
        failed_decrypt.stdout.close()
        failed_decrypt.wait(timeout=30)
        assert failed_restore.returncode != 0
        assert b"already exists" in failed_restore.stderr, failed_restore.stderr
        Path("/evidence/backup.json").write_bytes(
            (root / "backups" / f"{archive.id}.json").read_bytes()
        )
        evidence = Path("/evidence/archives")
        evidence.mkdir(mode=0o700)
        for suffix in (".dump.age", ".json", ".complete"):
            copied = evidence / (archive.id + suffix)
            copied.write_bytes((root / "backups" / (archive.id + suffix)).read_bytes())
            copied.chmod(0o600)
        assert len(original_toc) - len(app_toc) == 5
        assert not any(
            "TRIGGER public team_home_item team_home_item_cap " in line
            for line in app_toc
        )
        for role, password in settings["TEST_ROLES"].items():
            with psycopg.connect(
                host=settings["TEST_TARGET"],
                dbname="metrics_book",
                user=role,
                password=password,
            ) as target:
                if role == "api_rw":
                    assert (
                        target.execute('select count(*) from "user"').fetchone()[0] >= 1
                    )
                elif role == "audit_writer":
                    target.execute(
                        "insert into audit_event(request_id,principal_kind,"
                        "principal_id,"
                        "action,resource_kind,resource_id,decision,status,reason,"
                        "via) values (gen_random_uuid(),'person',"
                        "'backup_user','read','dataset','test','allow','ok',"
                        "'policy','api')"
                    )
                elif role == "jobs_rw":
                    target.execute(
                        "insert into run(job,trigger,git_sha,status) "
                        "values ('noop','manual',%s,'running')",
                        ("a" * 40,),
                    )
                    target.execute("select expire_query_results()")
                    target.execute("select anonymize_refused_sign_ins()")
                else:
                    target.execute("select count(*) from run")
                if role != "jobs_rw":
                    try:
                        with target.transaction():
                            target.execute("select expire_query_results()")
                    except psycopg.errors.InsufficientPrivilege:
                        pass
                    else:
                        raise AssertionError("restored SECURITY DEFINER revoke lost")
                    try:
                        with target.transaction():
                            target.execute("select anonymize_refused_sign_ins()")
                    except psycopg.errors.InsufficientPrivilege:
                        pass
                    else:
                        raise AssertionError(
                            "restored sign-in anonymization revoke lost"
                        )
                target.rollback()
        assert len(list((root / "backups").iterdir())) == 3
        assert all(
            p.suffix in {".age", ".json", ".complete"}
            for p in (root / "backups").iterdir()
        )
"""


def create_recovery_network(block: str, environment: dict[str, str]) -> str:
    network = environment["RECOVERY_NETWORK"]
    attempt = 0
    while True:
        result = subprocess.run(
            ["/bin/bash", "-c", block],
            env={
                **environment,
                "RECOVERY_NETWORK_SUBNET": private_network_subnet(network, attempt),
            },
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode == 0:
            return result.stdout.strip()
        attempt += 1
        if (
            attempt >= PRIVATE_NETWORK_ATTEMPTS
            or PRIVATE_NETWORK_OVERLAP not in result.stderr.lower()
        ):
            raise RuntimeError(f"create recovery network: {result.stderr.strip()}")


def recovery_docker_path(directory: Path, path: str) -> str:
    executable = shutil.which("docker", path=path)
    assert executable is not None
    directory.mkdir(mode=0o700)
    wrapper = directory / "docker"
    create = shlex.join([executable, *owned_arguments(("network", "create"))])
    run = shlex.join([executable, *owned_arguments(("run",))])
    passthrough = shlex.quote(executable)
    wrapper.write_text(
        "#!/bin/sh\nset -eu\n"
        'case "${1-}:${2-}" in\n'
        f'  network:create) shift 2; exec {create} "$@" ;;\n'
        f'  run:*) shift; for a; do [ "$a" = "$RECOVERY_API" ] && '
        f'exec {run} --cidfile="$RECOVERY_TEST_CIDFILE" "$@"; done; '
        f'exec {run} "$@" ;;\n'
        f'esac\nexec {passthrough} "$@"\n'
    )
    wrapper.chmod(0o700)
    return f"{directory}:{path}"


def assert_recovery_ownership(kind: str, identifier: str, label_field: str) -> None:
    expected = resource_labels()
    assert expected, "recovery test requires Docker ownership labels"
    template = "{{json " + label_field + "}}"
    output = docker(kind, "inspect", "--format", template, identifier)
    actual = json.loads(output) or {}
    assert {name: actual.get(name) for name in expected} == expected


def recovery_container_id(cidfile: Path) -> str | None:
    if not cidfile.exists():
        return None
    identifier = cidfile.read_text().strip()
    if not identifier:
        return None
    assert re.fullmatch("[0-9a-f]{64}", identifier), "invalid Docker container ID"
    return identifier


@contextmanager
def recovery_network(
    block: str, environment: dict[str, str], recovery_server: str, cidfile: Path
) -> Iterator[str]:
    network_id = create_recovery_network(block, environment)
    owned_container_id: str | None = None

    def register_api() -> None:
        nonlocal owned_container_id
        identifier = recovery_container_id(cidfile)
        if identifier is not None:
            assert_recovery_ownership("container", identifier, ".Config.Labels")
            owned_container_id = identifier
            record_resource("container", environment["RECOVERY_API"])

    def remove_api() -> None:
        if owned_container_id is not None:
            docker("container", "rm", "--force", "--volumes", owned_container_id)

    def remove_cerbos() -> None:
        docker(
            "container", "rm", "--force", "--volumes", environment["RECOVERY_CERBOS"]
        )

    def disconnect(container: str) -> None:
        connected = docker(
            "network",
            "inspect",
            "--format",
            "{{range $id, $container := .Containers}}"
            "{{println $id $container.Name}}{{end}}",
            network_id,
        ).split()
        if container in connected:
            docker("network", "disconnect", network_id, container)

    def disconnect_api() -> None:
        if owned_container_id is not None:
            disconnect(owned_container_id)

    try:
        assert_recovery_ownership("network", network_id, ".Labels")
        record_resource("network", environment["RECOVERY_NETWORK"])
        yield network_id
    finally:
        original_error = sys.exception()
        failures: list[Exception] = []
        for cleanup in (
            register_api,
            remove_api,
            remove_cerbos,
            disconnect_api,
            lambda: disconnect(recovery_server),
            lambda: docker("network", "rm", network_id),
        ):
            try:
                cleanup()
            except (AssertionError, OSError, RuntimeError, ValueError) as error:
                failures.append(error)
        if failures and original_error is None:
            raise ExceptionGroup("recovery cleanup failed", failures)
        if original_error is not None:
            for failure in failures:
                original_error.add_note(f"recovery cleanup also failed: {failure}")


def assert_only_the_apis_own_start_rows_pass(
    block: str, environment: dict[str, str], recovery: Database, tmp_path: Path
) -> None:
    """Runs the runbook's own comparison again beside rows it must refuse, and
    beside the rows the api writes about its own passes, which it must leave out."""
    probe = "set -euo pipefail\n" + block[block.index("RECOVERY_API_STARTED=") :]

    sidecar = Path(environment["BACKUP_SIDECAR"])
    metadata = json.loads(sidecar.read_text())
    metadata["sentinels"]["public.audit_event"] += 1
    one_lost = tmp_path / "one-audit-row-lost.json"
    one_lost.write_text(json.dumps(metadata))

    def compare(backup: Path = sidecar) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["/bin/bash", "-c", probe],
            env={**environment, "BACKUP_SIDECAR": str(backup)},
            capture_output=True,
            text=True,
            check=False,
        )

    request = "00000000-0000-4000-8000-000000000001"
    own: dict[str, str | None] = {
        "at": "now",
        "principal_kind": "service_account",
        "principal_id": "compile_ahead",
        "via": "api",
        "client_id": None,
        "session_id": None,
        "action": "compile_ahead",
        "resource_kind": "compiled_sql",
        "resource_id": "pages:boot",
        "decision": "allow",
        "roles": "{}",
    }
    insert = (
        f"insert into audit_event (request_id, {', '.join(own)}) values "
        f"('{request}', {', '.join(f'%({name})s' for name in own)})"
    )
    with psycopg.connect(recovery.url("migrator"), autocommit=True) as connection:

        def passes(*rows: dict[str, str | None], backup: Path = sidecar) -> bool:
            connection.execute(
                "delete from audit_event where principal_id = 'compile_ahead' "
                "or request_id = %s",
                (request,),
            )
            for row in rows:
                connection.execute(insert.encode(), {**own, **row})
            compared = compare(backup)
            refused = "API connection sentinel counts differ" in compared.stderr
            assert refused == (compared.returncode != 0), compared.stderr
            return not refused

        def start_recorded() -> bool:
            # The boot pass is recorded only when the api reaches anfra, which the
            # recovery network does not have.
            found = connection.execute(
                "select 1 from audit_event where principal_id = 'compile_ahead' "
                "and resource_id = 'pages:closed_trends'"
            )
            return found.fetchone() is not None

        # The api's own real row, before made-up ones take its place.
        wait_until(start_recorded, timeout_seconds=60)
        assert compare().returncode == 0
        closed: dict[str, str | None] = {"resource_id": "pages:closed_trends"}
        midnight: dict[str, str | None] = {"resource_id": "pages:midnight"}
        assert passes()
        assert passes({})
        assert passes({}, closed, midnight)
        # Its own row never stands in for one the restore lost.
        assert not passes(backup=one_lost)
        assert not passes({}, backup=one_lost)
        assert not passes({}, closed, midnight, backup=one_lost)
        refused_rows: list[list[dict[str, str | None]]] = [
            [{}, {}],
            [closed, closed],
            [midnight, midnight],
            [{"at": "2026-01-01T00:00:00Z"}],
            [{"principal_kind": "person"}],
            [{"principal_id": "answer_warm_up"}],
            [{"via": "browser"}],
            [{"client_id": "mb-cli"}],
            [{"session_id": "made-up"}],
            [{"action": "query"}],
            [{"resource_kind": "dataset"}],
            [{"resource_id": "pages:catalog"}],
            [{"resource_id": "pages:publish"}],
            [{"resource_id": "recheck"}],
            [{"decision": "deny"}],
            [{"roles": "{admin}"}],
        ]
        for unexpected in refused_rows:
            assert not passes(*unexpected), unexpected
        assert passes()


def test_encrypted_backup_round_trips_without_plaintext_files(
    backup_case: tuple[list[str], bytes],
    backup_image: str,
    recovery_target: Database,
    reference_target: Database,
    project: Project,
    tmp_path: Path,
    testkit_cerbos: Cerbos,
) -> None:
    import hashlib
    import json
    import os

    procedure = (REPOSITORY / "docs/operations/backup-restore.md").read_text()
    blocks = {}
    for name in (
        "create-recovery-network",
        "start-api",
        "verify-restore",
        "migrate-reference",
        "list-backups",
    ):
        found = re.search(r"```bash " + name + r"\n(.*?)```", procedure, re.S)
        assert found is not None, f"missing executable recovery block: {name}"
        blocks[name] = found[1]
    settings = json.loads(backup_case[1])
    settings["TEST_TARGET"] = docker(
        "inspect",
        "--format",
        "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
        recovery_target.container,
    )
    subprocess.run(
        [*backup_case[0], "success"], input=json.dumps(settings).encode(), check=True
    )
    # The worker uid wrote it; a Linux engine keeps that owner on the host.
    own_evidence(backup_image, tmp_path, f"{os.getuid()}:{os.getgid()}")
    environment = {
        **os.environ,
        "PATH": "/opt/homebrew/opt/node@24/bin:" + os.environ["PATH"],
    }
    listing_environment = {
        **environment,
        "BACKUP_ROOT": str(evidence_folder(tmp_path) / "archives"),
    }
    subprocess.run(
        ["/bin/bash", "-c", blocks["list-backups"]], env=listing_environment, check=True
    )
    future_id = "20990101T000000Z-" + str(uuid4())
    evidence = evidence_folder(tmp_path) / "archives"
    metadata = json.loads((evidence_folder(tmp_path) / "backup.json").read_text())
    metadata.update(id=future_id, created_at="2099-01-01T00:00:00+00:00")
    (evidence / (future_id + ".json")).write_text(json.dumps(metadata))
    (evidence / (future_id + ".complete")).touch()
    original_ciphertext = next(evidence.glob("*.dump.age"))
    (evidence / (future_id + ".dump.age")).write_bytes(original_ciphertext.read_bytes())
    refused = subprocess.run(
        ["/bin/bash", "-c", blocks["list-backups"]],
        env=listing_environment,
        capture_output=True,
        check=False,
    )
    assert refused.returncode != 0 and b"future" in refused.stderr.lower()
    for suffix in (".dump.age", ".json", ".complete"):
        (evidence / (future_id + suffix)).unlink()
    image = testkit.core_image("api")
    # Bake the same reviewed project paths that mb build puts in a project image.
    shutil.copytree(
        stage_brand(project.root), project.root / "brand", dirs_exist_ok=True
    )
    (project.root / "catalog").mkdir(exist_ok=True)
    (project.root / "catalog/datasets.json").write_text('{"datasets": []}')
    # The api build's map of restricted domains, which the api refuses to start
    # without; no dataset names a domain here.
    (project.root / "catalog/model_domains.json").write_text(
        '{"version": 1, "domains": {}, "nodes": {}}'
    )
    (project.root / "catalog/reports.json").write_text('{"reports": []}')
    (project.root / "catalog/pages.json").write_text(page_catalog_json(project.root))
    (project.root / "access").mkdir(exist_ok=True)
    (project.root / "access/assignments.yml").write_text("[]")
    # Recovery starts the production database loader, which refuses legacy files.
    (project.root / "access/assignments.yml").unlink()
    (project.root / "access/service_accounts.yml").write_text("[]")
    recovery_image = testkit.image(
        f"FROM {image}\nCOPY . /project\n", context=project.root, base=image
    )
    # The project's Cerbos image as stack/project/cerbos.Dockerfile builds it:
    # the pinned upstream with the project's policies and the shipped config.
    cerbos_context = tmp_path / "recovery-cerbos"
    shutil.copytree(
        REPOSITORY / "examples/ecommerce/access/policies", cerbos_context / "policies"
    )
    shutil.copy(REPOSITORY / "stack/cerbos/config.yaml", cerbos_context / "config.yaml")
    cerbos_image = testkit.image(
        f"FROM {testkit_cerbos.image}\nUSER 10001:10001\n"
        "COPY policies/ /config/policies/\nCOPY config.yaml /config/config.yaml\n"
        'CMD ["server", "--config=/config/config.yaml"]\n',
        context=cerbos_context,
        base=testkit_cerbos.image,
    )
    api_name = container_name() + "_api_" + uuid4().hex[:8]
    network = container_name() + "_recovery_" + uuid4().hex[:8]
    cidfile = tmp_path / "recovered-api.cid"
    recovery_environment = {
        **environment,
        "PATH": recovery_docker_path(tmp_path / "recovery-docker", environment["PATH"]),
        "RECOVERY_TEST_CIDFILE": str(cidfile),
        "RECOVERY_NETWORK": network,
        "RECOVERY_SERVER": recovery_target.container,
        "RECOVERY_API": api_name,
        "RECOVERY_CERBOS": api_name + "_cerbos",
        "RECOVERY_CERBOS_IMAGE": cerbos_image,
        "RECOVERY_API_IMAGE": recovery_image,
        "RECOVERY_API_PORT": "0",
        "DATABASE_URL": recovery_target.url("api_rw").replace(
            f"127.0.0.1:{recovery_target.port}", "postgres:5432"
        ),
        "AUDIT_DATABASE_URL": recovery_target.url("audit_writer").replace(
            f"127.0.0.1:{recovery_target.port}", "postgres:5432"
        ),
        "AUTH_SECRET": "b" * 64,
        "PUBLIC_BASE_URL": "http://localhost:3000",
        "TRUSTED_PROXIES": "127.0.0.1",
        "GIT_SHA": "a" * 40,
        "BACKUP_SIDECAR": str(evidence_folder(tmp_path) / "backup.json"),
    }
    subprocess.run(
        ["/bin/bash", "-c", blocks["migrate-reference"]],
        env={**environment, "MIGRATOR_DATABASE_URL": reference_target.url("migrator")},
        check=True,
    )
    with psycopg.connect(reference_target.url("migrator")) as connection:
        connection.execute(
            "create table public.backup_sentinel(value text "
            "check(value <> 'synthetic_restore_statement_9383'))"
        )
        connection.execute(
            "with preview_run as (insert into run (job,trigger,git_sha,status) "
            "values ('backup','manual',repeat('a',40),'passed') returning id) "
            "insert into report_preview "
            "(report_path,role,theme,png,sha256,rendered_at,run_id) "
            "select 'synthetic_preview.html','viewer','light',"
            "decode('89504e470d0a1a0a','hex'),%s,now(),id from preview_run",
            (hashlib.sha256(bytes.fromhex("89504e470d0a1a0a")).hexdigest(),),
        )
    recovery_environment["REFERENCE_SERVER"] = reference_target.container
    for statement in (
        "select token from session",
        "select password_hash from password_credential",
        "select token_digest from password_link",
    ):
        with (
            psycopg.connect(recovery_target.url("backup_reader")) as connection,
            pytest.raises(psycopg.errors.InsufficientPrivilege),
        ):
            connection.execute(statement)
    with psycopg.connect(recovery_target.url("backup_reader")) as connection:
        # The restore replays the boundary: pg_dump may lock, never read.
        assert connection.execute(
            "select has_table_privilege('public.password_credential', 'select'), "
            "has_table_privilege('public.password_link', 'select'), "
            "has_table_privilege('public.password_credential', 'maintain'), "
            "has_table_privilege('public.password_link', 'maintain')"
        ).fetchone() == (False, False, True, True)
    compared = compare_schema(reference_target, recovery_target, tmp_path)
    assert compared.returncode == 0, compared.stdout + compared.stderr
    create_network_block = blocks["create-recovery-network"]
    start_api = ["/bin/bash", "-c", blocks["start-api"]]
    conflict_cidfile = tmp_path / "conflicting-api.cid"
    conflict_environment = {
        **recovery_environment,
        "RECOVERY_NETWORK": network + "_collision",
        "RECOVERY_TEST_CIDFILE": str(conflict_cidfile),
    }
    held_id = docker("create", "--network", "none", "--name", api_name, recovery_image)
    try:
        with recovery_network(
            create_network_block,
            conflict_environment,
            recovery_target.container,
            conflict_cidfile,
        ) as conflict_network_id:
            conflict_environment["RECOVERY_NETWORK_ID"] = conflict_network_id
            blocked = subprocess.run(
                start_api,
                env=conflict_environment,
                capture_output=True,
                text=True,
                check=False,
            )
            assert blocked.returncode != 0 and "already in use" in blocked.stderr
            assert recovery_container_id(conflict_cidfile) is None
        surviving_id = docker("container", "inspect", "--format", "{{.Id}}", api_name)
        assert surviving_id == held_id
    finally:
        original_error = sys.exception()
        try:
            docker("container", "rm", "--volumes", held_id)
        except RuntimeError as cleanup_error:
            if original_error is None:
                raise
            original_error.add_note(f"held container cleanup failed: {cleanup_error}")
    with recovery_network(
        create_network_block, recovery_environment, recovery_target.container, cidfile
    ) as network_id:
        recovery_environment["RECOVERY_NETWORK_ID"] = network_id
        with pytest.raises(RuntimeError, match="already exists"):
            duplicate_id = create_recovery_network(
                create_network_block, recovery_environment
            )
            if duplicate_id != network_id:
                docker("network", "rm", duplicate_id)
        existing_id = docker("network", "inspect", "--format", "{{.Id}}", network)
        assert existing_id == network_id
        subprocess.run(start_api, env=recovery_environment, check=True)
        recovered_id = recovery_container_id(cidfile)
        assert recovered_id is not None
        assert_recovery_ownership("container", recovered_id, ".Config.Labels")
        running = docker("inspect", "--format", "{{.State.Running}}", recovered_id)
        assert running == "true"
        assert_only_the_apis_own_start_rows_pass(
            blocks["start-api"], recovery_environment, recovery_target, tmp_path
        )
        # Restore errors must not put SQL literals into Postgres logs.
        with (
            psycopg.connect(
                recovery_target.url("migrator"), autocommit=True
            ) as connection,
            pytest.raises(psycopg.errors.InvalidTextRepresentation),
        ):
            connection.execute("select 'restore_log_literal_9383'::integer")
        logged = subprocess.run(
            ["docker", "logs", recovery_target.container],
            capture_output=True,
            check=True,
        )
        log_text = logged.stdout + logged.stderr
        assert b"backup_sentinel" in log_text
        assert b"synthetic_restore_statement_9383" not in log_text
        subprocess.run(
            ["/bin/bash", "-c", blocks["verify-restore"]],
            env={
                **recovery_environment,
                "PGHOST": "127.0.0.1",
                "PGPORT": str(recovery_target.port),
                "PGDATABASE": "metrics_book",
                "PGUSER": "migrator",
                "PGPASSWORD": PASSWORDS["migrator"],
                **{
                    role.upper() + "_PASSWORD": PASSWORDS[role]
                    for role in ("api_rw", "audit_writer", "jobs_rw")
                },
            },
            check=True,
        )
    subprocess.run(
        [
            "pnpm",
            "--filter",
            "@metrics-book/api",
            "exec",
            "tsx",
            "test/restored-app.ts",
        ],
        input=json.dumps(
            {
                "api": recovery_target.url("api_rw"),
                "migrator": recovery_target.url("migrator"),
                "audit": recovery_target.url("audit_writer"),
            }
        ).encode(),
        env=environment,
        check=True,
    )


@pytest.mark.parametrize("backup_case", ["exec"], indirect=True)
def test_failed_encryption_never_publishes_a_complete_archive(
    backup_case: tuple[list[str], bytes],
) -> None:
    subprocess.run([*backup_case[0], "failure"], input=backup_case[1], check=True)


def test_backup_refuses_a_reader_that_can_connect_to_another_database(
    backup_case: tuple[list[str], bytes],
    database: Database,
) -> None:
    with (
        local_operator_endpoint(database) as port,
        psycopg.connect(
            replace(database, operator_port=port).url("postgres"), autocommit=True
        ) as administrator,
    ):
        administrator.execute("create database second_database")
        try:
            administrator.execute("revoke all on database second_database from public")
            administrator.execute(
                "grant connect on database second_database to backup_reader"
            )
            subprocess.run(
                [*backup_case[0], "second-database-connect"],
                input=backup_case[1],
                check=True,
            )
        finally:
            administrator.execute("drop database second_database")


@pytest.mark.parametrize("backup_case", ["exec"], indirect=True)
def test_killed_pg_dump_never_publishes_when_age_accepts_the_partial_stream(
    backup_case: tuple[list[str], bytes],
) -> None:
    subprocess.run([*backup_case[0], "truncated"], input=backup_case[1], check=True)


@pytest.mark.parametrize("backup_case", ["exec"], indirect=True)
def test_wrong_tcp_password_never_publishes(
    backup_case: tuple[list[str], bytes],
) -> None:
    subprocess.run(
        [*backup_case[0], "wrong-password"], input=backup_case[1], check=True
    )


def test_migration_discards_existing_provider_tokens(
    server: Database,
    recovery_target: Database,
) -> None:
    migrations = sorted((REPOSITORY / "apps/api/drizzle").glob("*.sql"))
    with psycopg.connect(recovery_target.url("migrator")) as connection:
        for path in migrations:
            if path.name == "0017_ops_evidence.sql":
                connection.execute(
                    'insert into "user"(id,name,email,provider) '
                    "values ('upgrade_user','Upgrade','upgrade@test.invalid','dev')"
                )
                connection.execute(
                    "insert into account(id,account_id,provider_id,user_id,"
                    "access_token,refresh_token,id_token,password,updated_at) values "
                    "('upgrade_account','subject','acme','upgrade_user',"
                    "'planted_access','planted_refresh','planted_id','planted_password',now())"
                )
            for statement in path.read_text().split("--> statement-breakpoint"):
                if statement.strip():
                    connection.execute(statement.encode())
        assert connection.execute(
            "select account_id,access_token,refresh_token,id_token,password "
            "from account where id='upgrade_account'"
        ).fetchone() == ("subject", None, None, None, None)
        for statement in (
            "update account set access_token='planted_access' "
            "where id='upgrade_account'",
            "update account set refresh_token='planted_refresh' "
            "where id='upgrade_account'",
            "update account set id_token='planted_id' where id='upgrade_account'",
            "update account set password='planted_password' where id='upgrade_account'",
        ):
            with (
                pytest.raises(
                    psycopg.errors.CheckViolation,
                    match="account_no_provider_tokens_check",
                ),
                connection.transaction(),
            ):
                connection.execute(statement)


@pytest.mark.parametrize("backup_case", ["exec"], indirect=True)
def test_incomplete_expiry_fails_after_recording_its_result(
    backup_case: tuple[list[str], bytes],
) -> None:
    subprocess.run([*backup_case[0], "bound"], input=backup_case[1], check=True)


def test_invalid_override_keeps_both_worker_modes_running(
    backup_case: tuple[list[str], bytes],
    project: Project,
) -> None:
    import yaml

    path = project.root / "stack.yml"
    stack = yaml.safe_load(path.read_text())
    stack["schedules"] = [
        {"job": "backup", "cron": "0 0 1 1 *", "max_wait_seconds": 600}
    ]
    path.write_text(yaml.safe_dump(stack, sort_keys=False))
    subprocess.run([*backup_case[0], "schedule"], input=backup_case[1], check=True)


def test_backup_records_a_size_scaled_expiry_budget(
    backup_case: tuple[list[str], bytes],
) -> None:
    subprocess.run([*backup_case[0], "budget"], input=backup_case[1], check=True)


def test_backup_reader_cannot_read_credentials(database: Database) -> None:
    statements = [
        "select token from session",
        "select * from jwks",
        "select * from verification",
        "select * from oauth_access_token",
        "select * from oauth_refresh_token",
        "select * from device_code",
        "select * from access_impersonation",
        "select * from query_execution",
        "select * from query_result",
        "select * from query_result_row",
        "select * from query_result_link",
        "select * from report_preview",
        "select password_hash from password_credential",
        "select token_digest from password_link",
    ]
    failures = []
    with psycopg.connect(database.url("backup_reader"), autocommit=True) as connection:
        for statement in statements:
            try:
                connection.execute(statement)
            except psycopg.errors.InsufficientPrivilege:
                continue
            except psycopg.Error as error:
                failures.append((statement, type(error).__name__))
            else:
                failures.append((statement, "reader could read credentials"))
    assert not failures, failures


def test_compose_hba_confines_every_login_to_its_database(server: Database) -> None:
    service = yaml.safe_load((REPOSITORY / "stack/compose.yml").read_text())[
        "services"
    ]["postgres"]
    # Compose fills in each setting's default; docker run would hand Postgres
    # the variable's text, which it refuses to start with.
    command = [
        re.sub(r"\$\{\w+:-([^}]*)\}", r"\1", part) for part in service["command"]
    ]
    assert not [part for part in command if "$" in part]
    name = container_name() + "_hba"
    docker(
        "run",
        "--detach",
        f"--name={name}",
        "--publish=127.0.0.1::5432",
        "--memory=256m",
        "--cpus=1",
        "--tmpfs=/var/lib/postgresql",
        *(
            f"--env={role.upper()}_PASSWORD={password}"
            for role, password in PASSWORDS.items()
        ),
        f"--volume={INIT_SCRIPTS}:/docker-entrypoint-initdb.d:ro",
        service["image"],
        *command,
    )
    try:
        target = Database(name, published_port(name))
        wait_for(target)
        databases: dict[str, str | None] = {role: "metrics_book" for role in PASSWORDS}
        databases.update(
            # The restore sandbox has its own server; live Postgres refuses its login.
            restore_owner=None,
        )
        for role, allowed in databases.items():
            url = target.url(role)
            for database in {"postgres", "restore_sandbox", *databases.values()} - {
                None
            }:
                if role != "postgres" and database == allowed:
                    with psycopg.connect(url, dbname=database) as connection:
                        assert connection.info.user == role
                else:
                    with pytest.raises(
                        psycopg.OperationalError, match=r"pg_hba\.conf rejects"
                    ):
                        psycopg.connect(url, dbname=database)
        local = ["psql", "-Upostgres", "-dmetrics_book", "-Atc"]
        assert docker("exec", name, *local, "select current_user") == "postgres"
    finally:
        docker("rm", "--force", "--volumes", name)
