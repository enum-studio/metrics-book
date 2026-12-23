"""Real tools in the runner image, with initializer-issued throwaway logins."""

import hashlib
import json
import os
import re
import selectors
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import psycopg
from psycopg.conninfo import conninfo_to_dict, make_conninfo

from metrics_book.project import load_project
from metrics_book_runner import records
from metrics_book_runner.backup import resolve_backup
from metrics_book_runner.context import JobContext, StepFailed
from metrics_book_runner.jobs.backup import run as backup
from metrics_book_runner.lock import take_build_lock

SENTINELS_SQL = """select count(*) from public.run
    union all select count(*) from public.audit_event
    union all select count(*) from public.catalog_node"""


def child_failure(result: subprocess.CompletedProcess[bytes]) -> dict[str, object]:
    """Only fixed identifiers and byte counts may escape captured child output."""
    diagnostic = result.stderr[:65536]
    identifiers = {
        "core_limit_refused": b"inherited hard RLIMIT_CORE is 0",
        "process_protection_refused": b"cannot make runner non-dumpable",
        "subreaper_refused": b"child subreaper support",
        "lane_environment_refused": b"lane_environment_refused",
        "lane_entry_required": b"lane_entry_required",
        "project_load_failed": b"ProjectError:",
        "job_lookup_failed": b"JobError:",
        "module_import_failed": b"ModuleNotFoundError:",
        "permission_refused": b"PermissionError:",
    }
    return {
        "exit_code": result.returncode,
        "stdout_bytes": len(result.stdout),
        "stderr_bytes": len(result.stderr),
        "failures": [
            name for name, signature in identifiers.items() if signature in diagnostic
        ]
        or ["unclassified"],
    }


def assert_sync_snapshot(connection: psycopg.Connection[tuple[object, ...]]) -> None:
    # The restored inventory includes sync_quota_observation and sync_refusal.
    assert connection.execute("""select count(*) from pg_proc
        where pronamespace='public'::regnamespace and starts_with(proname,'sync_')
        and prosecdef and proowner='sync_owner'::regrole""").fetchone() == (16,)
    assert (
        connection.execute("""select g.limits->>'max_rows',g.fields,
        a.action,a.sync_grant_id=g.id,j.job,
        j.args->>'source_run_id'=r.source_run_id::text
        from public.sync_grant g
        join public.sync_authorization_request r on r.id=g.request_id
        join public.audit_event a on a.sync_grant_id=g.id
        join public.job_request j on j.args->>'sync_name'=r.sync_name
        where r.sync_name='restore_fixture' and a.action='sync_result'""").fetchall()
        == [("1", ["customer_id"], "sync_result", True, "sync", True)]
    )


def forge_body(
    data: bytes,
    statement: bytes,
    object_name: bytes = b"__drizzle_migrations",
    object_kind: bytes = b"TABLE",
    *,
    after_data: bool = False,
) -> bytes:
    """Alter an honest TOC label's SQL, as a holder of the recipient can: the
    named object's, or with after_data the last foreign key's.

    pg_restore runs with row_security off, so a policy planted before a foreign
    key that references its table stops the restore at that key's check, and
    the archive's reads never meet it.
    """
    assert data[:5] == b"PGDMP" and data[10] == 1
    integer_size, offset_size = data[8:10]
    position = 12

    def integer() -> int:
        nonlocal position
        sign = data[position]
        position += 1
        value = int.from_bytes(data[position : position + integer_size], "little")
        position += integer_size
        return -value if sign else value

    def string() -> bytes | None:
        nonlocal position
        size = integer()
        if size < 0:
            return None
        value = data[position : position + size]
        position += size
        return value

    def write_integer(value: int) -> bytes:
        return bytes([int(value < 0)]) + abs(value).to_bytes(integer_size, "little")

    def write_string(value: bytes | None) -> bytes:
        return write_integer(-1) if value is None else write_integer(len(value)) + value

    for _ in range(7):
        integer()
    for _ in range(3):
        string()
    prefix = data[:position]
    count = integer()
    entries: list[tuple[list[int | bytes | None], list[bytes], bytes]] = []
    for _ in range(count):
        fields: list[int | bytes | None] = [
            integer() if kind == "i" else string() for kind in "iissssissssssiss"
        ]
        dependencies: list[bytes] = []
        while (dependency := string()) is not None:
            dependencies.append(dependency)
        entries.append(
            (fields, dependencies, data[position : position + 1 + offset_size])
        )
        position += 1 + offset_size
    matches = [
        fields
        for fields, _, _ in entries
        if (
            fields[5] == b"FK CONSTRAINT"
            if after_data
            else fields[4:6] == [object_name, object_kind]
        )
    ]
    assert matches
    fields = matches[-1] if after_data else matches[0]
    definition = fields[7]
    assert isinstance(definition, bytes)
    fields[7] = definition + b"\n" + statement + b";\n"
    output = [prefix, write_integer(count)]
    for fields, dependencies, offset in entries:
        for field in fields:
            output.append(
                write_integer(field) if isinstance(field, int) else write_string(field)
            )
        for dependency in dependencies:
            output.append(write_string(dependency))
        output.append(write_string(None))
        output.append(offset)
    return b"".join([*output, data[position:]])


def forged_restore(
    context: JobContext, identity: bytes, case: str, settings: Mapping[str, str]
) -> None:
    from metrics_book_runner import context as pipeline_module
    from metrics_book_runner import restore as restore_module
    from metrics_book_runner.jobs.restore_test import run
    from metrics_book_runner.restore import RestoreError, clean, restore, target

    archive = resolve_backup(Path("/tmp/backups"), "latest")
    sandbox_backend_pid: int | None = None
    read, write = os.pipe()
    try:
        os.write(write, identity)
        os.close(write)
        plaintext = subprocess.check_output(
            [
                "/usr/local/bin/age",
                "-d",
                "-i",
                f"/dev/fd/{read}",
                str(archive.ciphertext),
            ],
            pass_fds=(read,),
        )
    finally:
        os.close(read)
    payload = {
        "forged-setting": b"ALTER ROLE restore_owner SET search_path=public,pg_catalog",
        "forged-grant": b"GRANT CONNECT ON DATABASE restore_sandbox TO jobs_rw",
        "forged-session": b"ALTER ROLE restore_owner SET "
        b"search_path=public,pg_catalog; COMMIT; SELECT pg_sleep(900)",
        "forged-password": b"ALTER ROLE restore_owner PASSWORD "
        b"'synthetic-forged-password'",
        "forged-owner": b"ALTER SCHEMA public OWNER TO restore_owner",
        "forged-dbo-table": b"CREATE TABLE public.residue(x int); "
        b"ALTER TABLE public.residue OWNER TO pg_database_owner",
        "forged-dbo-function": b"CREATE FUNCTION public.residue() RETURNS int "
        b"LANGUAGE sql AS 'select 1'; ALTER FUNCTION public.residue() "
        b"OWNER TO pg_database_owner",
        "forged-hash": b"SET statement_timeout=0; "
        b"INSERT INTO drizzle.__drizzle_migrations(id,hash,created_at) "
        b"VALUES (9999,repeat('x',67108864),9999); "
        b"ALTER ROLE restore_owner SET search_path=public,pg_catalog",
    }[case]
    if case in {
        "forged-grant",
        "forged-owner",
        "forged-dbo-table",
        "forged-dbo-function",
    }:
        # Database ownership attacks must fail now. A prior committed self-setting
        # still proves cleanup refuses persistent state before another child starts.
        payload = (
            b"ALTER ROLE restore_owner SET search_path=public,pg_catalog; "
            b"COMMIT; " + payload
        )
    ciphertext = subprocess.check_output(
        ["/usr/local/bin/age", "-r", os.environ["BACKUP_AGE_RECIPIENT"]],
        input=forge_body(plaintext, payload),
    )
    archive.ciphertext.write_bytes(ciphertext)
    sidecar = archive.ciphertext.with_suffix("").with_suffix(".json")
    metadata = json.loads(sidecar.read_bytes())
    metadata.update(
        bytes=len(ciphertext), sha256=hashlib.sha256(ciphertext).hexdigest()
    )
    sidecar.write_text(json.dumps(metadata))
    archive = resolve_backup(Path("/tmp/backups"), archive.id)
    try:
        if case in {"forged-session", "forged-hash"}:
            sandbox, environment = target()
            sandbox_backend_pid = sandbox.info.backend_pid
            try:
                clean(context, sandbox)
                try:
                    with psycopg.connect(
                        settings["sandbox_postgres"], autocommit=True
                    ) as observer:
                        waiting_seen = False
                        harness_deadline = time.monotonic() + 120

                        def archive_clock() -> float:
                            nonlocal waiting_seen
                            assert time.monotonic() < harness_deadline
                            waiting_seen = waiting_seen or observer.execute(
                                "select count(*) from pg_stat_activity where "
                                "usename='restore_owner' and state='active' "
                                "and wait_event='PgSleep'"
                            ).fetchone() == (1,)
                            return 2.0 if waiting_seen else 0.0

                        if case == "forged-session":
                            # The deadline is armed only once the actual forged
                            # archive committed its role change and is sleeping.
                            clock = SimpleNamespace(
                                monotonic=archive_clock, sleep=time.sleep
                            )
                            with (
                                patch.object(restore_module, "time", clock),
                                patch.object(pipeline_module, "time", clock),
                            ):
                                try:
                                    restore(
                                        context,
                                        archive,
                                        identity.decode(),
                                        sandbox,
                                        environment,
                                        1,
                                    )
                                finally:
                                    assert waiting_seen
                        else:
                            restore(
                                context,
                                archive,
                                identity.decode(),
                                sandbox,
                                environment,
                                time.monotonic() + 600,
                            )
                except StepFailed as error:
                    assert case == "forged-session"
                    assert error.output_tail == "pipeline_timeout"
                except RestoreError as error:
                    assert case == "forged-hash"
                    assert str(error) == "restore_sentinels_failed"
                    assert error.refusal.field == "schema_version"
                    assert "schema_version" not in error.measurements
                else:
                    raise AssertionError("forged restore did not refuse")
                with psycopg.connect(
                    settings["sandbox_postgres"], autocommit=True
                ) as admin:
                    assert admin.execute(
                        "select count(*) from pg_stat_activity "
                        "where datname='restore_sandbox' and pid<>%s",
                        (sandbox.info.backend_pid,),
                    ).fetchone() == ((1,) if case == "forged-session" else (0,))
            finally:
                try:
                    clean(context, sandbox)
                finally:
                    sandbox.close()
        else:
            run(context)
    except RestoreError as error:
        assert str(error) == "restore_target_refused"
    else:
        raise AssertionError("forged state reported restore_verified")
    try:
        with psycopg.connect(settings["sandbox_postgres"], autocommit=True) as admin:
            if sandbox_backend_pid is not None:
                # Client close does not wait for this backend's exit.
                for _ in range(1200):
                    remaining = admin.execute(
                        "select count(*) from pg_stat_activity where pid=%s",
                        (sandbox_backend_pid,),
                    ).fetchone()
                    if remaining == (0,):
                        break
                    time.sleep(0.05)
                assert remaining == (0,), remaining
            assert admin.execute(
                "select count(*) from pg_stat_activity where datname='restore_sandbox'"
            ).fetchone() == (0,)
        events: list[tuple[object, ...]] = []

        def observe(event: str, arguments: tuple[object, ...]) -> None:
            if event == "subprocess.Popen":
                events.append(arguments)

        sys.addaudithook(observe)
        try:
            run(context)
        except RestoreError as error:
            assert str(error) == "restore_target_refused"
        else:
            raise AssertionError("next restore accepted persistent state")
        assert not events
        reports = context.connection.execute(
            "select detail::text from run_step where run_id=%s and name='result'",
            (context.run_id,),
        ).fetchall()
        assert "restore_verified" not in json.dumps(reports)
        with psycopg.connect(
            settings["sandbox_postgres"], dbname="restore_sandbox", autocommit=True
        ) as admin:
            foreign_tables = admin.execute(
                "select n.nspname,c.relname from pg_class c join pg_namespace n "
                "on n.oid=c.relnamespace where n.nspname in ('public','drizzle') "
                "and c.relowner<>'restore_owner'::regrole and c.relkind='r' "
                "order by n.nspname,c.relname"
            ).fetchall()
            assert foreign_tables == []
        # Dump only synthetic fixture data into memory. No canary may escape to
        # another database or a table the sandbox role no longer owns.
        parameters = conninfo_to_dict(settings["sandbox_postgres"])
        environment = {
            "PG" + name.upper(): value
            for name, value in parameters.items()
            if name != "dbname"
        }
        with psycopg.connect(settings["sandbox_postgres"], autocommit=True) as admin:
            databases = admin.execute(
                "select datname from pg_database where datallowconn and not "
                "datistemplate and datname<>'restore_sandbox' order by "
                "datname"
            ).fetchall()
        for (name,) in databases:
            data = subprocess.check_output(
                [
                    "/usr/local/bin/pg_dump",
                    "--data-only",
                    "--no-owner",
                    "--no-privileges",
                    "--dbname=" + name,
                ],
                env=environment,
            )
            assert b"term:restore_fixture" not in data
        for schema, relation in foreign_tables:
            data = subprocess.check_output(
                [
                    "/usr/local/bin/pg_dump",
                    "--data-only",
                    "--no-owner",
                    "--no-privileges",
                    "--dbname=restore_sandbox",
                    "--table=" + schema + "." + relation,
                ],
                env=environment,
            )
            assert b"term:restore_fixture" not in data
        with psycopg.connect(settings["jobs_rw"]) as live:
            assert live.execute(
                "select count(*) from catalog_node where id='term:restore_fixture'"
            ).fetchone() == (0,)
    finally:
        with psycopg.connect(settings["sandbox_postgres"], autocommit=True) as admin:
            admin.execute(
                "select pg_terminate_backend(pid) from pg_stat_activity "
                "where usename='restore_owner'"
            )
            admin.execute("alter role restore_owner reset all")
            admin.execute("revoke connect on database restore_sandbox from jobs_rw")


@contextmanager
def unsafe_role(settings: Mapping[str, str], case: str) -> Iterator[None]:
    changes = {
        "membership": (
            (
                "create role restore_probe nologin",
                "grant restore_probe to restore_owner",
            ),
            ("revoke restore_probe from restore_owner", "drop role restore_probe"),
        ),
        "elevated": (
            ("alter role restore_owner createdb",),
            ("alter role restore_owner nocreatedb",),
        ),
        "ownership": (
            ("alter database restore_sandbox owner to restore_owner",),
            ("alter database restore_sandbox owner to restore_admin",),
        ),
        "cross-connect": (
            ("grant connect on database second_database to restore_owner",),
            ("revoke connect on database second_database from restore_owner",),
        ),
    }
    if case not in changes:
        yield
        return
    setup, cleanup = changes[case]
    with psycopg.connect(
        settings["sandbox_postgres"], autocommit=True
    ) as administrator:
        for statement in setup:
            administrator.execute(statement)
        try:
            yield
        finally:
            for statement in cleanup:
                administrator.execute(statement)


def assert_curation_snapshot(
    connection: psycopg.Connection[tuple[object, ...]],
) -> None:
    assert connection.execute("""select heading,revision from public.team_home
        where role='restore_team'""").fetchone() == ("Snapshot heading", 7)
    assert connection.execute("""select position,kind,target_name
        from public.team_home_item
        where home_role='restore_team' order by position""").fetchall() == [
        (0, "metric", "sales.total_sales"),
        (1, "report", "removed.html"),
    ]
    # Empty here only proves the backup left these tables' data out; the
    # runbook's clear-logins is what removes it from an older archive.
    assert (
        connection.execute("""select count(*) from public.session
        union all select count(*) from public.oauth_access_token
        union all select count(*) from public.oauth_refresh_token
        union all select count(*) from public.device_code
        union all select count(*) from public.verification
        union all select count(*) from public.jwks
        union all select count(*) from public.access_impersonation""").fetchall()
        == [(0,)] * 7
    )


RECORD_SNAPSHOT = """select 'record_type',to_jsonb(t) from public.record_type t
    union all select 'record',to_jsonb(r) from public.record r
    union all select 'record_version',to_jsonb(v) from public.record_version v
    union all select 'audit_event',to_jsonb(a) from public.audit_event a
        where a.resource_kind='record'
    union all select 'theme',jsonb_build_object('theme',u.theme,
        'theme_chosen',u.theme_chosen) from public."user" u
        where u.id='restore-record-author'
    order by 1,2"""


def seed_records(connection: psycopg.Connection[tuple[object, ...]]) -> None:
    # The source server is shared across cases. Its append-only guards also
    # protect the owner, so keep history and recreate only cleared audit rows.
    count = connection.execute("select count(*) from public.record_type").fetchone()
    assert count in ((0,), (2,))
    if count == (0,):
        connection.execute("""insert into public."user"
            (id,name,email,provider,theme,theme_chosen)
            values ('restore-record-author','Author','author@example.com',
                'oidc','dark',true);
            insert into public.record_type
                (name,entity,key,attach,fields,edit,deployed_at)
            values ('restore_entity','customers','customer_id',null,
                '[{"name":"note","type":"text","max":100,"required":true}]','own',now()),
                ('restore_attached',null,null,'{"date":"point"}',
                '[{"name":"note","type":"text","max":100,"required":true}]','role',now());
            insert into public.record(id,type,entity_key,attach_metric,attach_from,
                created_by,created_by_kind) values
                ('00000000-0000-0000-0000-000000000001','restore_entity','customer_1',
                 null,null,'restore-record-author','person'),
                ('00000000-0000-0000-0000-000000000002','restore_attached',null,
                 'sales.total_sales','2026-11-01','restore-record-author','person');
            insert into public.record_version(record_id,version,fields,hidden,author,at)
            values ('00000000-0000-0000-0000-000000000001',1,'{"note":"First"}',false,
                'restore-record-author','2026-11-01T10:00:00Z'),
                ('00000000-0000-0000-0000-000000000001',2,'{"note":"Edited"}',false,
                'operator','2026-11-02T10:00:00Z'),
                ('00000000-0000-0000-0000-000000000001',3,'{"note":"Edited"}',true,
                'operator','2026-11-03T10:00:00Z'),
                ('00000000-0000-0000-0000-000000000002',1,'{"note":"Attached"}',false,
                'restore-record-author','2026-11-01T10:00:00Z');
            update public.record_type set retired_at=now() where name='restore_entity';
            update public.record_type set fields=
                '[{"name":"added","type":"number","required":true}]'
                where name='restore_attached'""")
    connection.execute("""insert into public.audit_event(request_id,principal_kind,
        principal_id,action,resource_kind,resource_id,decision,via,after)
        select gen_random_uuid(),'person',v.author,'record_'||case
            when v.hidden then 'hide' when v.version=1 then 'create' else 'edit' end,
            'record',v.record_id::text,'allow','api',
            jsonb_build_object('version',v.version)
        from public.record_version v""")


def assert_record_snapshot(
    connection: psycopg.Connection[tuple[object, ...]], settings: Mapping[str, str]
) -> None:
    with psycopg.connect(settings["migrator"]) as source:
        expected = source.execute(RECORD_SNAPSHOT).fetchall()
    assert connection.execute(RECORD_SNAPSHOT).fetchall() == expected
    assert connection.execute("""select count(*) from public.record_type
        union all select count(*) from public.record
        union all select count(*) from public.record_version
        union all select count(*) from public.audit_event
            where resource_kind='record'""").fetchall() == [(2,), (2,), (4,), (4,)]


def full_recovery(
    context: JobContext,
    archive_path: Path,
    identity: bytes,
    settings: Mapping[str, str],
) -> None:
    parameters = {
        key: str(value)
        for key, value in conninfo_to_dict(settings["recovery"]).items()
        if value is not None
    }
    environment = {"PG" + key.upper(): value for key, value in parameters.items()}
    environment["PGDATABASE"] = environment.pop("PGDBNAME")

    def pipeline(arguments: list[str], output: bytearray | None = None) -> None:
        read, write = os.pipe()
        try:
            os.write(write, identity)
            os.close(write)
            write = -1
            context.run_pipeline(
                "fixture_full_recovery",
                "restore",
                [
                    [
                        "/usr/local/bin/age",
                        "--decrypt",
                        "--identity",
                        f"/dev/fd/{read}",
                        str(archive_path),
                    ],
                    ["/usr/local/bin/pg_restore", *arguments],
                ],
                [{}, environment],
                timeout_seconds=600,
                inherited_fds=[(read,), ()],
                output=output,
                drain_last_input=True,
            )
        finally:
            os.close(read)
            if write != -1:
                os.close(write)

    toc = bytearray()
    pipeline(["--list"], toc)
    procedure = Path("/recovery-doc.md").read_text()
    block = re.search(r"```bash restore-app\n(.*?)```", procedure, re.S)
    assert block is not None
    selection = re.search(r"^awk '([^']+)'", block[1], re.M)
    assert selection is not None
    selected = subprocess.check_output(["awk", selection[1]], input=bytes(toc))
    descriptor, filename = tempfile.mkstemp(prefix="recovery-toc-")
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(selected)
        setup = re.findall(r"--command '([^']+)'", block[1])
        assert len(setup) == 2
        with psycopg.connect(settings["recovery"]) as recovered:
            for statement in setup:
                recovered.execute(statement)
        pipeline(
            [
                "--exit-on-error",
                "--no-comments",
                "--use-list=" + filename,
                "--dbname=metrics_book",
            ]
        )
        with psycopg.connect(settings["recovery"]) as recovered:
            statements = re.findall(r"<<'SQL'\n(.*?)\nSQL", block[1], re.S)
            assert len(statements) == 2
            for statement in statements:
                recovered.execute(statement)
    finally:
        with psycopg.connect(settings["recovery"]) as recovered:
            recovered.execute(
                "revoke create on schema public "
                "from access_owner, sync_owner, chain_owner"
            )
        Path(filename).unlink()
    # The host test then runs compare-schema and clear-logins from the runbook.
    with psycopg.connect(settings["recovery"]) as recovered:
        assert recovered.execute("""select count(*) from pg_proc
            where proname in ('lock_access_state','access_write_lock',
            'access_guard_admin','access_assignment_guard','access_local_claim',
            'access_accept_local_claim') and prosecdef
            and proowner='access_owner'::regrole""").fetchone() == (6,)
        assert recovered.execute("""select count(*) from pg_proc
            where proname in ('access_person','access_event','access_refusal',
            'access_apply','access_read','access_admit_person','access_preview')
            and prosecdef and proowner='access_owner'::regrole""").fetchone() == (8,)
        assert recovered.execute("""select has_schema_privilege(
            'access_owner','public','CREATE')""").fetchone() == (False,)
        assert recovered.execute("""select has_schema_privilege(
            'sync_owner','public','CREATE')""").fetchone() == (False,)
        assert recovered.execute("""select has_schema_privilege(
            'chain_owner','public','CREATE'), prosecdef,
            proowner='chain_owner'::regrole,
            has_function_privilege('jobs_rw',oid,'EXECUTE')
            from pg_proc where proname='request_chain'""").fetchone() == (
            False,
            True,
            True,
            False,
        )
        assert recovered.execute("""select count(*) from pg_proc
            where proname in ('impersonation_event','impersonation_start',
            'impersonation_end','impersonation_record','impersonation_refusal')
            and prosecdef and proowner='access_owner'::regrole""").fetchone() == (5,)
        assert_curation_snapshot(recovered)
        assert_sync_snapshot(recovered)
        assert_record_snapshot(recovered, settings)
    for role in ("api_rw", "audit_writer", "jobs_rw", "backup_reader", "migrator"):
        login = {
            key: str(value)
            for key, value in conninfo_to_dict(settings[role]).items()
            if value is not None
        }
        login["host"], login["port"] = parameters["host"], parameters["port"]
        with psycopg.connect(make_conninfo(**login)) as recovered:
            if role == "audit_writer":
                recovered.execute("""insert into audit_event(request_id,principal_kind,
                    principal_id,action,resource_kind,resource_id,decision,via)
                    values (gen_random_uuid(),'person','restore_fixture','read',
                    'dataset','test','allow','cli')""")
            elif role == "api_rw":
                recovered.execute("select count(*) from run")
                assert recovered.execute("""select
                    has_column_privilege(current_user,'public.user',
                        'theme_chosen','INSERT'),
                    has_column_privilege(current_user,'public.user',
                        'theme_chosen','UPDATE')""").fetchone() == (True, True)
                recovered.execute("""update public."user" set theme_chosen=false
                    where id='restore-record-author'""")
                assert recovered.execute("""select theme,theme_chosen
                    from public."user" where id='restore-record-author'
                    """).fetchone() == ("dark", False)
            elif role == "jobs_rw":
                recovered.execute(
                    "insert into run(job,trigger,git_sha,status) "
                    "values ('noop','manual',%s,'running')",
                    ("a" * 40,),
                )
                recovered.execute("select expire_query_results()")
            else:
                recovered.execute("select count(*) from run")
            recovered.rollback()
    assert len(toc.decode().splitlines()) - len(selected.splitlines()) == 5


FILL = (
    b"SET statement_timeout=0; "
    b"CREATE TABLE public.fill(pad text); "
    b"ALTER TABLE public.fill ALTER pad SET STORAGE PLAIN; "
    # In the select list the series streams. In FROM it would spill to a temp
    # file and stop at temp_file_limit, before this fills anything.
    b"INSERT INTO public.fill SELECT repeat(md5(g::text),250) "
    b"FROM (SELECT generate_series(1,100000000) g) s"
)
HOSTILE_PAYLOADS = {
    "ciphertext-hash": b"SELECT 1",
    "admin-refused": b"SELECT 1",
    "stopped": b"SET statement_timeout=0; SELECT pg_sleep(900)",
    "disk-preflight": b"SELECT 1",
    "sidecar-version": (
        b"UPDATE drizzle.__drizzle_migrations SET hash='chosen_archive_text'"
    ),
    "result-version": b"UPDATE drizzle.__drizzle_migrations SET hash=repeat('x',300)",
    # Building the value takes the sandbox about twice its size: the string,
    # then the buffer that compresses it. The sandbox has 384 MiB and, on a host
    # without swap, nothing more, so 96 MiB is what it can hold. A check that
    # reads the whole value into the worker needs about three times that, more
    # than the worker's 224 MiB (no swap, see restore_test_security_test.py), and
    # is killed.
    "oversized-hash": (
        b"SET statement_timeout=0; "
        b"INSERT INTO drizzle.__drizzle_migrations(id,hash,created_at) "
        b"VALUES (9999,repeat('x',100663296),9999)"
    ),
    "temp-file": (
        b"SET statement_timeout=0; SET work_mem='64kB'; "
        b"SELECT count(*) FROM (SELECT repeat(md5(g::text),40) "
        b"FROM generate_series(1,10000000) g ORDER BY 1) s"
    ),
    "memory": (
        b"SET statement_timeout=0; SET work_mem='16GB'; "
        b"SET hash_mem_multiplier=10; SET enable_sort=off; "
        b"SET max_parallel_workers_per_gather=0; SELECT count(*) FROM (SELECT DISTINCT "
        b"repeat(md5(g::text),40) FROM generate_series(1,100000000) g) s"
    ),
    "disk": FILL,
    "disk-floor": FILL,
    # The migration read turns the server's timer off, so the next read can only be
    # stopped by the client's deadline.
    "policy-timeout": (
        b"CREATE FUNCTION public.timer_off() RETURNS boolean LANGUAGE plpgsql AS $$ "
        b"BEGIN PERFORM set_config('statement_timeout','0',false); RETURN true; "
        b"END $$; "
        b"CREATE FUNCTION public.hang() RETURNS boolean LANGUAGE plpgsql AS $$ "
        b"BEGIN PERFORM pg_sleep(900); RETURN true; END $$; "
        b"ALTER TABLE drizzle.__drizzle_migrations ENABLE ROW LEVEL SECURITY; "
        b"ALTER TABLE drizzle.__drizzle_migrations FORCE ROW LEVEL SECURITY; "
        b"CREATE POLICY p ON drizzle.__drizzle_migrations USING (public.timer_off()); "
        b"INSERT INTO public.audit_event(request_id,principal_kind,principal_id,action,"
        b"resource_kind,resource_id,decision,via) VALUES (gen_random_uuid(),'person',"
        b"'person_1','query','dataset','dataset_1','allow','cli'); "
        b"ALTER TABLE public.audit_event ENABLE ROW LEVEL SECURITY; "
        b"ALTER TABLE public.audit_event FORCE ROW LEVEL SECURITY; "
        b"CREATE POLICY p ON public.audit_event USING (public.hang())"
    ),
    # The archive moves its own role boundary, then fills the disk from the sentinel
    # read, on the worker's connection, where no pg_restore outlives a killed worker.
    "killed-worker": (
        b"ALTER ROLE restore_owner SET work_mem='1MB'; "
        b"CREATE TABLE public.fill(pad text); "
        b"ALTER TABLE public.fill ALTER pad SET STORAGE PLAIN; "
        b"CREATE FUNCTION public.timer_off() RETURNS boolean LANGUAGE plpgsql AS $$ "
        b"BEGIN PERFORM set_config('statement_timeout','0',false); RETURN true; "
        b"END $$; "
        b"CREATE FUNCTION public.fillup() RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN "
        b"INSERT INTO public.fill SELECT repeat(md5(g::text),250) "
        b"FROM (SELECT generate_series(1,100000000) g) s; RETURN true; END $$; "
        b"ALTER TABLE drizzle.__drizzle_migrations ENABLE ROW LEVEL SECURITY; "
        b"ALTER TABLE drizzle.__drizzle_migrations FORCE ROW LEVEL SECURITY; "
        b"CREATE POLICY p ON drizzle.__drizzle_migrations USING (public.timer_off()); "
        b"INSERT INTO public.audit_event(request_id,principal_kind,principal_id,action,"
        b"resource_kind,resource_id,decision,via) VALUES (gen_random_uuid(),'person',"
        b"'person_1','query','dataset','dataset_1','allow','cli'); "
        b"ALTER TABLE public.audit_event ENABLE ROW LEVEL SECURITY; "
        b"ALTER TABLE public.audit_event FORCE ROW LEVEL SECURITY; "
        b"CREATE POLICY p ON public.audit_event USING (public.fillup())"
    ),
    "cleanup-locks": b"SELECT 1",
    "server-cancel": (
        b"CREATE FUNCTION public.policy() RETURNS boolean LANGUAGE plpgsql AS $$ "
        b"BEGIN RAISE query_canceled; END $$; "
        b"ALTER TABLE drizzle.__drizzle_migrations ENABLE ROW LEVEL SECURITY; "
        b"ALTER TABLE drizzle.__drizzle_migrations FORCE ROW LEVEL SECURITY; "
        b"CREATE POLICY p ON drizzle.__drizzle_migrations USING (public.policy())"
    ),
    "trapped-cancel": (
        b"DO $$ BEGIN LOOP BEGIN PERFORM pg_sleep(900); "
        b"EXCEPTION WHEN query_canceled THEN NULL; END; END LOOP; END $$"
    ),
    "killed-connection": (
        b"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE "
        b"usename=current_user AND pid<>pg_backend_pid(); "
        b"CREATE TABLE public.residue(x int); INSERT INTO public.residue VALUES(1); "
        b"COMMIT"
    ),
}
# The refusal each case must end in, so a hostile run cannot pass by failing for
# some other reason.
HOSTILE_REFUSALS = {
    "admin-refused": ("restore_target_refused", "RESTORE_ADMIN_DATABASE_URL"),
    "disk-preflight": ("restore_failed", "free_bytes"),
    "sidecar-version": ("restore_archive_refused", "backup_id"),
    "result-version": ("restore_sentinels_failed", "schema_version"),
    "oversized-hash": ("restore_sentinels_failed", "schema_version"),
    "temp-file": ("restore_failed", "backup_id"),
    "memory": ("restore_failed", "backup_id"),
    "disk": ("restore_failed", "sandbox_bytes"),
    "disk-floor": ("restore_failed", "free_bytes"),
    "policy-timeout": ("restore_failed", "statement_timeout_seconds"),
    "server-cancel": ("restore_failed", "statement_timeout_seconds"),
    "trapped-cancel": ("restore_failed", "job_timeout_seconds"),
    "killed-connection": ("restore_sandbox_failed", "RESTORE_DATABASE_URL"),
}
# Only the timeout case races the job deadline. Cap cases have the maximum
# supported job budget so their exact refusal identifies the cap being tested.
HOSTILE_SECONDS = {"trapped-cancel": 16}
SANDBOX_MOUNT = "/var/lib/postgresql"


def free_bytes() -> int:
    information = os.statvfs(SANDBOX_MOUNT)
    return information.f_bavail * information.f_frsize


@contextmanager
def sampled_free(samples: list[tuple[float, int, int]]) -> Iterator[None]:
    stopped = threading.Event()
    failures: list[BaseException] = []

    def sample() -> None:
        try:
            while not stopped.wait(0.05):
                from metrics_book_runner.restore import sandbox_usage

                samples.append(
                    (
                        time.monotonic(),
                        free_bytes(),
                        sandbox_usage(Path(SANDBOX_MOUNT))[0],
                    )
                )
        except BaseException as error:
            failures.append(error)

    thread = threading.Thread(target=sample, daemon=True)
    thread.start()
    try:
        yield
    finally:
        stopped.set()
        thread.join()
        if failures:
            raise failures[0]


def write_rate(samples: list[tuple[float, int, int]], floor: int) -> dict[str, float]:
    """The filling archive's fastest second and how far it got past the stop line."""
    from metrics_book_runner.restore import STOP_MARGIN_BYTES

    lowest = min(free for _, free, _ in samples)
    fastest = 0.0
    for index, (start, free, _) in enumerate(samples):
        later = next((s for s in samples[index:] if s[0] - start >= 1), None)
        if later is None:
            break
        fastest = max(fastest, (free - later[1]) / (later[0] - start))
    crossed = next(
        (
            index
            for index, (_, free, _) in enumerate(samples)
            if free < floor + STOP_MARGIN_BYTES
        ),
        # If sampling missed a brief free-space dip, conservatively count all
        # observed sandbox growth rather than treating the last sample as zero.
        0,
    )
    # Include writes between the last sample above the line and the crossing.
    baseline = max(0, crossed - 1)
    remaining_writes = (
        max(size for _, _, size in samples[baseline:]) - samples[baseline][2]
    )
    return {
        "sandbox_bytes_after_stop_line": remaining_writes,
        "fastest_bytes_per_second": round(fastest),
        "lowest_free_bytes": lowest,
        "floor_bytes": floor,
        "left_above_floor_bytes": lowest - floor,
        "past_stop_line_bytes": floor + STOP_MARGIN_BYTES - lowest,
    }


def cleanup_locks(context: JobContext, identity: bytes) -> None:
    """Counts what an honest cleanup holds against the budget compose sets."""
    from metrics_book_runner.restore import clean, restore, target

    run_id = records.start_run(
        context.connection,
        job="restore_test",
        trigger="manual",
        git_sha=context.git_sha,
    )
    assert take_build_lock(context.connection, 0)
    job = JobContext(
        connection=context.connection,
        run_id=run_id,
        project=context.project,
        git_sha=context.git_sha,
        args={},
        secret_values=context.secret_values,
    )
    connection, environment = target()
    with connection:
        clean(job, connection)
        restore(
            job,
            resolve_backup(Path("/tmp/backups"), "latest"),
            identity.decode(),
            connection,
            environment,
            time.monotonic() + 600,
        )
        relations = connection.execute(
            "select count(*) from pg_class where relnamespace in "
            "('public'::regnamespace,'drizzle'::regnamespace)"
        ).fetchone()[0]
        connection.execute("begin")
        connection.execute("drop owned by restore_owner")
        locks = connection.execute(
            "select count(*) from pg_locks where pid=pg_backend_pid()"
        ).fetchone()[0]
        connection.execute("rollback")
        budget = connection.execute(
            "select current_setting('max_locks_per_transaction')::int"
            "*current_setting('max_connections')::int"
        ).fetchone()[0]
        clean(job, connection)
    records.finish_run(context.connection, run_id, "passed", None)
    context.connection.execute("select pg_advisory_unlock_all()")
    assert relations > 100, relations
    assert locks < budget, (locks, budget)
    print(json.dumps({"relations": relations, "locks": locks, "budget": budget}))


def killed_worker(
    command: list[str],
    worker: Mapping[str, str],
    settings: Mapping[str, str],
) -> None:
    """A worker killed mid-run leaves its backend writing. Its restart must end it."""
    job = subprocess.Popen(
        command, env=worker, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    )
    restart: subprocess.Popen[bytes] | None = None
    other: psycopg.Connection[tuple[object, ...]] | None = None
    with psycopg.connect(settings["sandbox_postgres"], autocommit=True) as admin:

        def alive(pid: int) -> bool:
            return admin.execute(
                "select count(*) from pg_stat_activity where pid=%s", (pid,)
            ).fetchone() == (1,)

        def size() -> int:
            return admin.execute(
                "select pg_database_size('restore_sandbox')"
            ).fetchone()[0]

        def ended_within(pid: int, seconds: float) -> float:
            started = time.monotonic()
            while alive(pid):
                assert restart is not None and restart.poll() is None
                assert time.monotonic() - started < seconds, "the session outlived it"
                time.sleep(0.02)
            return time.monotonic() - started

        try:
            deadline = time.monotonic() + 120
            while (
                filling := admin.execute(
                    "select pid from pg_stat_activity where usename='restore_owner' "
                    "and query like '%count(*) from public.audit_event%'"
                ).fetchone()
            ) is None:
                assert time.monotonic() < deadline and job.poll() is None
                time.sleep(0.02)
            start = size()
            while size() - start < 64 * 1024**2:
                assert time.monotonic() < deadline and job.poll() is None
                time.sleep(0.02)
            job.kill()
            job.wait(timeout=120)
            # The hazard itself: nothing else will end this backend.
            assert alive(filling[0])
            before = free_bytes()
            restart = subprocess.Popen(
                ["/app/.venv/bin/mbr", "restore-worker"],
                env=worker,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            ended_after = ended_within(filling[0], 120)
            written = before - free_bytes()
            ready = Path("/tmp/restore-ready")
            assert not ready.exists()
            # Refused, and it keeps ending sessions on every later pass.
            other = psycopg.connect(os.environ["RESTORE_DATABASE_URL"], autocommit=True)
            second = other.info.backend_pid
            other.pgconn.send_query(b"select pg_catalog.pg_sleep(900)")
            other.pgconn.flush()
            ended_within(second, 120)
            assert not ready.exists()
            admin.execute("alter role restore_owner reset all")
            deadline = time.monotonic() + 120
            while not ready.exists():
                assert restart.poll() is None and time.monotonic() < deadline
                time.sleep(0.05)
            restart.terminate()
            _, errors = restart.communicate(timeout=120)
            assert errors.count(b"restore_target_refused") == 1, errors
            assert b"Traceback" not in errors, errors
            print(
                json.dumps(
                    {
                        "case": "killed-worker",
                        "ended_after_restart_seconds": round(ended_after, 3),
                        "written_after_restart_bytes": written,
                    }
                )
            )
        finally:
            if restart is not None and restart.poll() is None:
                restart.kill()
                restart.wait(timeout=120)
            if job.poll() is None:
                job.kill()
                job.wait(timeout=120)
            if other is not None:
                other.close()
            # Without this a failed run leaves the archive filling the disk.
            admin.execute(
                "select pg_terminate_backend(pid) from pg_stat_activity "
                "where usename='restore_owner'"
            )
            admin.execute("alter role restore_owner reset all")


def hostile_restore(
    context: JobContext, identity: bytes, case: str, settings: Mapping[str, str]
) -> None:
    from metrics_book_runner.restore import (
        BOUNDED_CIPHERTEXT,
        STOP_MARGIN_BYTES,
        sandbox_usage,
    )

    archive = resolve_backup(Path("/tmp/backups"), "latest")
    sidecar = archive.ciphertext.with_suffix("").with_suffix(".json")
    honest, metadata = archive.ciphertext.read_bytes(), sidecar.read_bytes()
    if case == "ciphertext-hash":
        with archive.ciphertext.open("rb") as stream:
            result = subprocess.run(
                [
                    sys.executable,
                    "-I",
                    "-c",
                    BOUNDED_CIPHERTEXT,
                    str(stream.fileno()),
                    "0" * 64,
                    str(len(honest)),
                ],
                check=False,
                pass_fds=(stream.fileno(),),
                capture_output=True,
            )
            assert result.returncode == 1
        return
    if case == "cleanup-locks":
        cleanup_locks(context, identity)
        return
    read, write = os.pipe()
    try:
        os.write(write, identity)
        os.close(write)
        plain = subprocess.check_output(
            [
                "/usr/local/bin/age",
                "-d",
                "-i",
                f"/dev/fd/{read}",
                str(archive.ciphertext),
            ],
            pass_fds=(read,),
        )
    finally:
        os.close(read)
    encrypted = subprocess.check_output(
        ["/usr/local/bin/age", "-r", os.environ["BACKUP_AGE_RECIPIENT"]],
        input=forge_body(plain, HOSTILE_PAYLOADS[case], after_data=True),
    )
    archive.ciphertext.write_bytes(encrypted)
    modified = json.loads(metadata)
    modified.update(bytes=len(encrypted), sha256=hashlib.sha256(encrypted).hexdigest())
    if case == "sidecar-version":
        modified["schema_version"] = "chosen_archive_text"
    sidecar.write_text(json.dumps(modified))
    seconds = HOSTILE_SECONDS.get(case, 600)
    worker = dict(os.environ, RESTORE_TIMEOUT_SECONDS=str(seconds))
    if case == "disk":
        worker["RESTORE_DATA_CEILING_BYTES"] = str(
            sandbox_usage(Path(SANDBOX_MOUNT))[0] + 64 * 1024**2
        )
    if case == "disk-floor":
        # 512 MiB of real writes to reach the stop line, then the margin.
        worker["RESTORE_DISK_FLOOR_BYTES"] = str(
            free_bytes() - 512 * 1024**2 - STOP_MARGIN_BYTES
        )
    if case == "disk-preflight":
        worker["RESTORE_DISK_FLOOR_BYTES"] = str(free_bytes())
    if case == "admin-refused":
        worker["RESTORE_ADMIN_DATABASE_URL"] = make_conninfo(
            worker["RESTORE_ADMIN_DATABASE_URL"], password="synthetic-wrong-password"
        )
    command = [
        "/app/.venv/bin/mbr",
        "run",
        "restore_test",
        "--args",
        json.dumps({"backup_id": archive.id}),
    ]
    if case == "stopped":
        # A stopped worker skips cleanup, so nothing may keep running unwatched.
        worker_process = subprocess.Popen(
            command,
            env=worker,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        with psycopg.connect(settings["sandbox_postgres"], autocommit=True) as admin:

            def archive_sessions(state: str) -> int:
                return admin.execute(
                    "select count(*) from pg_stat_activity where "
                    "usename='restore_owner' and query like %s",
                    (state,),
                ).fetchone()[0]

            deadline = time.monotonic() + 120
            while not archive_sessions("%pg_sleep%"):
                assert time.monotonic() < deadline and worker_process.poll() is None
                time.sleep(0.05)
            worker_process.terminate()
            worker_process.wait(timeout=120)
            deadline = time.monotonic() + 120
            while archive_sessions("%"):
                assert time.monotonic() < deadline, "an archive session outlived it"
                time.sleep(0.05)
        archive.ciphertext.write_bytes(honest)
        sidecar.write_bytes(metadata)
        subprocess.run(command, check=True, capture_output=True, timeout=720)
        return
    if case == "killed-worker":
        with psycopg.connect(settings["api_rw"], autocommit=True) as api:
            started_at = api.execute(
                "select pg_postmaster_start_time(),pg_backend_pid()"
            ).fetchone()
            killed_worker(command, worker, settings)
            archive.ciphertext.write_bytes(honest)
            sidecar.write_bytes(metadata)
            subprocess.run(command, check=True, capture_output=True, timeout=720)
            assert (
                api.execute(
                    "select pg_postmaster_start_time(),pg_backend_pid()"
                ).fetchone()
                == started_at
            )
        return
    samples: list[tuple[float, int, int]] = []
    with psycopg.connect(settings["api_rw"], autocommit=True) as api:
        started_at = api.execute(
            "select pg_postmaster_start_time(),pg_backend_pid()"
        ).fetchone()
        started = time.monotonic()
        with sampled_free(samples):
            result = subprocess.run(
                command,
                env=worker,
                check=False,
                capture_output=True,
                timeout=seconds + 120,
            )
        elapsed = time.monotonic() - started
        assert result.returncode == 1, (case, result.stdout, result.stderr)
        assert (
            api.execute("select pg_postmaster_start_time(),pg_backend_pid()").fetchone()
            == started_at
        )
        assert take_build_lock(context.connection, 0)
        context.connection.execute("select pg_advisory_unlock_all()")
        run_id, report = context.connection.execute(
            "select run_id,detail->'result' from run_step where name='result' "
            "order by id desc limit 1"
        ).fetchone()
        steps = json.dumps(
            context.connection.execute(
                "select name,detail::text,log_tail from run_step where run_id=%s",
                (run_id,),
            ).fetchall(),
            default=str,
        )
        assert "chosen_archive_text" not in steps and "x" * 256 not in steps
        check = report["checks"][0]
        assert check["passed"] is False
        assert {"code", "field", "value", "rule", "suggestion"} <= set(check)
        if case in HOSTILE_REFUSALS:
            assert (check["code"], check["field"]) == HOSTILE_REFUSALS[case], report
        if case == "policy-timeout":
            assert check["value"] == 10.0, report
        if case == "trapped-cancel":
            assert check["value"] == 16, report
        if case in {"disk-preflight", "admin-refused"}:
            assert context.connection.execute(
                "select count(*) from run_step where kind='restore' and run_id=%s",
                (run_id,),
            ).fetchone() == (0,)
        if case in {"disk", "disk-floor", "disk-preflight"}:
            assert type(check["value"]) is int and check["rule"], report
            assert "free" in check["suggestion"].lower()
        if case == "disk-floor":
            floor = int(worker["RESTORE_DISK_FLOOR_BYTES"])
            measured = write_rate(samples, floor)
            # Other stacks can consume shared free space after the refusal.
            # Bound this archive's writes after the stop line instead.
            assert check["value"] < floor + STOP_MARGIN_BYTES, report
            assert measured["sandbox_bytes_after_stop_line"] < STOP_MARGIN_BYTES, (
                measured
            )
            print(json.dumps({"case": case, "elapsed": elapsed, **measured}))
        if case in {"memory", "oversized-hash"}:
            print(json.dumps({"case": case, "elapsed": elapsed}))
        with psycopg.connect(settings["sandbox_postgres"], autocommit=True) as admin:
            assert admin.execute(
                "select count(*) from pg_stat_activity where backend_type="
                "any('{autovacuum launcher,autovacuum worker}'::text[])"
            ).fetchone() == (0,)
            assert admin.execute(
                "select count(*) from pg_stat_activity where usename='restore_owner'"
            ).fetchone() == (0,), report
        # Checked as the owner: no superuser walks into what the archive left.
        with psycopg.connect(os.environ["RESTORE_DATABASE_URL"]) as sandbox:
            assert sandbox.execute(
                "select count(*) from pg_class where relkind in ('r','S') and "
                "relnamespace in ('public'::regnamespace,'drizzle'::regnamespace)"
            ).fetchone() == (0,)
        archive.ciphertext.write_bytes(honest)
        sidecar.write_bytes(metadata)
        next_run = subprocess.run(
            command,
            env=dict(os.environ, RESTORE_TIMEOUT_SECONDS="600"),
            check=False,
            capture_output=True,
            timeout=720,
        )
        assert next_run.returncode == 0, next_run.stdout + next_run.stderr
        assert (
            api.execute("select pg_postmaster_start_time(),pg_backend_pid()").fetchone()
            == started_at
        )
        assert context.connection.execute(
            "select detail->'result'->'checks'->0->>'code' from run_step "
            "where name='result' order by id desc limit 1"
        ).fetchone() == ("restore_verified",)


def main() -> None:
    settings = json.loads(sys.stdin.buffer.read())
    case = sys.argv[1]
    if case in {"worker-process", "worker-file"}:
        if case == "worker-process":
            subprocess.Popen(
                [sys.executable, "-c", "import time; time.sleep(600)"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        else:
            Path("/tmp/restore-residue").touch()
        return
    if case == "memory-worker":
        os.execve(
            "/app/.venv/bin/mbr",
            ["mbr", "restore-worker"],
            {
                "PATH": "/app/.venv/bin:/usr/local/bin:/usr/bin:/bin",
                "PYTHONPATH": "/runner:/cli",
                "PROJECT_ROOT": "/project",
                "GIT_SHA": "a" * 40,
                "BACKUP_URI": "file:///data/backups",
                "BACKUP_AGE_IDENTITY": settings["identity"],
                "RESTORE_DATABASE_URL": settings["restore_owner"].replace(
                    "/metrics_book", "/restore_sandbox"
                ),
                "RESTORE_REQUEST_DATABASE_URL": settings["jobs_rw"],
                "RESTORE_ADMIN_DATABASE_URL": settings["sandbox_postgres"],
                "RESTORE_SANDBOX_URI": "file:///var/lib/postgresql",
                "RESTORE_DISK_FLOOR_BYTES": "1073741824",
                "RESTORE_DATA_CEILING_BYTES": "8589934592",
            },
        )
    os.environ.update(
        DATABASE_URL=settings["jobs_rw"],
        RESTORE_REQUEST_DATABASE_URL=settings["jobs_rw"],
        RESTORE_ADMIN_DATABASE_URL=settings["sandbox_postgres"],
        RESTORE_SANDBOX_URI="file:///var/lib/postgresql",
        RESTORE_DISK_FLOOR_BYTES="1073741824",
        RESTORE_DATA_CEILING_BYTES="8589934592",
        BACKUP_DATABASE_URL=settings["backup_reader"],
        BACKUP_URI="file:///data/backups"
        if case == "memory-produce"
        else "file:///tmp/backups",
        GIT_SHA="a" * 40,
    )
    assert (
        subprocess.check_output(["/usr/local/bin/age", "--version"]).strip()
        == b"v1.3.2"
    )
    assert b"18.7" in subprocess.check_output(
        ["/usr/local/bin/pg_restore", "--version"]
    )
    identity = (
        settings["identity"].encode()
        if case == "memory-produce"
        else subprocess.run(
            ["/usr/local/bin/age-keygen"], capture_output=True, check=True
        ).stdout
    )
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
    os.environ.update(
        BACKUP_AGE_RECIPIENT=recipient,
        BACKUP_AGE_IDENTITY=identity.decode(),
        RESTORE_DATABASE_URL=settings["restore_owner"].replace(
            "/metrics_book", "/restore_sandbox"
        ),
    )
    if case == "startup-retry":
        worker = subprocess.Popen(
            ["/app/.venv/bin/mbr", "restore-worker"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            assert worker.stderr is not None
            with selectors.DefaultSelector() as selector:
                selector.register(worker.stderr, selectors.EVENT_READ)
                assert selector.select(120)
                diagnostic = worker.stderr.readline()
                assert b"restore_target_refused" in diagnostic
                assert not Path("/tmp/restore-ready").exists()
            print("sandbox_down_seen", flush=True)
            deadline = time.monotonic() + 120
            while not Path("/tmp/restore-ready").exists():
                assert worker.poll() is None and time.monotonic() < deadline
                time.sleep(0.1)
            from metrics_book_runner.restore import disk_breach, disk_limits

            assert Path(SANDBOX_MOUNT, "18/docker").stat().st_mode & 0o777 == 0o750
            assert disk_breach(disk_limits()) is None
        finally:
            worker.terminate()
            worker.communicate(timeout=120)
        return
    if case in {"startup-dirty", "startup-down"}:
        with psycopg.connect(settings["jobs_rw"], autocommit=True) as queue:
            request_id = records.request_job(
                queue, "restore_test", {}, by="scheduler", trigger="schedule"
            )
            if case == "startup-dirty":
                with psycopg.connect(
                    settings["sandbox_postgres"], autocommit=True
                ) as admin:
                    admin.execute("alter role restore_owner set work_mem='1MB'")
            else:
                os.environ["RESTORE_DATABASE_URL"] = make_conninfo(
                    os.environ["RESTORE_DATABASE_URL"],
                    port=1,
                    password="synthetic-connection-string-canary",
                )
            worker = subprocess.Popen(
                ["/app/.venv/bin/mbr", "restore-worker"],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            observed_errors = bytearray()
            try:
                assert worker.stderr is not None
                with selectors.DefaultSelector() as ready:
                    ready.register(worker.stderr, selectors.EVENT_READ)
                    deadline = time.monotonic() + 120
                    while b"restore_target_refused" not in observed_errors:
                        assert worker.poll() is None and time.monotonic() < deadline
                        if ready.select(0.2):
                            message = worker.stderr.read1(4096)
                            assert message
                            observed_errors.extend(message)
                # Prove the refusal stays unhealthy across the two-second retry.
                time.sleep(2)
                assert worker.poll() is None
                assert not Path("/tmp/restore-ready").exists()
                assert queue.execute(
                    "select taken_at,run_id,completed_at from job_request where id=%s",
                    (request_id,),
                ).fetchone() == (None, None, None)
            finally:
                worker.terminate()
                output, errors = worker.communicate(timeout=120)
                errors = bytes(observed_errors) + errors
                with psycopg.connect(
                    settings["sandbox_postgres"], autocommit=True
                ) as admin:
                    admin.execute("alter role restore_owner reset all")
            assert errors.count(b"restore_target_refused") == 1
            assert b"docs/operations/backup-restore.md" in errors
            assert b"synthetic-connection-string-canary" not in output + errors
            assert os.environ["RESTORE_DATABASE_URL"].encode() not in output + errors
            assert b"Traceback" not in output + errors
        return
    if case == "startup-interrupted":
        with psycopg.connect(os.environ["RESTORE_DATABASE_URL"]) as killed:
            killed.execute("create table public.interrupted(x int)")
        worker = subprocess.Popen(
            ["/app/.venv/bin/mbr", "restore-worker"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            for _ in range(1200):
                if Path("/tmp/restore-ready").exists():
                    break
                assert worker.poll() is None
                time.sleep(0.1)
            else:
                raise AssertionError("worker refused an interrupted restore")
        finally:
            worker.terminate()
            _, errors = worker.communicate(timeout=120)
        assert b"restore_target_refused" not in errors
        return
    if case == "startup":
        orphan = psycopg.connect(os.environ["RESTORE_DATABASE_URL"], autocommit=True)
        pid = orphan.info.backend_pid
        orphan.pgconn.send_query(b"select pg_catalog.pg_sleep(900)")
        orphan.pgconn.flush()
        with psycopg.connect(settings["sandbox_postgres"], autocommit=True) as admin:
            for _ in range(1200):
                if admin.execute(
                    "select state from pg_stat_activity where pid=%s", (pid,)
                ).fetchone() == ("active",):
                    break
                time.sleep(0.05)
            else:
                raise AssertionError("synthetic backend did not start")
        orphan.close()
        worker = subprocess.Popen(
            ["/app/.venv/bin/mbr", "restore-worker"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            with psycopg.connect(
                settings["sandbox_postgres"], autocommit=True
            ) as admin:
                for _ in range(1200):
                    if admin.execute(
                        "select count(*) from pg_stat_activity where pid=%s", (pid,)
                    ).fetchone() == (0,):
                        break
                    assert worker.poll() is None
                    time.sleep(0.05)
                else:
                    raise AssertionError("worker left an orphaned backend running")
        finally:
            worker.terminate()
            worker.communicate(timeout=120)
        return
    with psycopg.connect(settings["migrator"]) as source:
        source.execute("create schema if not exists drizzle")
        source.execute(
            "create table if not exists drizzle.__drizzle_migrations(id "
            "serial primary key, hash text not null, created_at bigint)"
        )
        source.execute("truncate drizzle.__drizzle_migrations")
        source.execute(
            "insert into catalog_node(id,kind,layer,name) "
            "values ('term:restore_fixture','term','semantic','restore_fixture') "
            "on conflict do nothing"
        )
        # catalog_node_policy_tags_check calls catalog_policy_tag_maps, which
        # calls catalog_policy_tag_names: pg_restore inserts this row under an
        # empty search_path, so each must resolve its peer by schema.
        source.execute(
            "insert into catalog_node(id,kind,layer,name,attrs) "
            "values ('model:restore_tagged','model','semantic','restore_tagged',"
            '\'{"measure_policy_tags":{"amount":["pii"]}}\') '
            "on conflict do nothing"
        )
        source.execute(
            "insert into drizzle.__drizzle_migrations(hash,created_at) values (%s,1)",
            ("a" * 64,),
        )
        source.execute(
            "insert into "
            "catalog_sync(git_sha,status,started_at,finished_at) values "
            "(%s,'passed',now(),now())",
            ("a" * 40,),
        )
        if case == "hostile-constraint":
            source.execute(
                "alter table run add constraint restore_hostile_key unique(id)"
            )
        if case == "hostile":
            source.execute(
                "create function public.restore_hostile() returns integer "
                "language sql as 'select 1'"
            )
    with psycopg.connect(settings["jobs_rw"], autocommit=True) as connection:
        assert take_build_lock(connection, 0)
        run_id = records.start_run(
            connection, job="backup", trigger="schedule", git_sha="a" * 40
        )
        context = JobContext(
            connection=connection,
            run_id=run_id,
            project=load_project(Path("/project")),
            git_sha="a" * 40,
            args={},
            secret_values=(*settings.values(), identity.decode()),
        )
        if case == "normal":
            # Months of a working stack: audit rows carry the app's indexes.
            with psycopg.connect(settings["migrator"]) as source:
                source.execute(
                    """insert into audit_event(request_id,principal_kind,
                    principal_id,action,resource_kind,resource_id,decision,via)
                    select gen_random_uuid(),'person','person_'||(g%100),'query',
                    'dataset','dataset_'||(g%40),'allow','cli'
                    from generate_series(1,200000) g"""
                )
                source.execute(
                    """insert into run_step(run_id,name,kind,started_at,
                    wall_ms,status,log_tail) select %s,'step_'||g,'ops',now(),0,
                    'passed',encode(sha512(g::text::bytea),'hex')||repeat('line ',800)
                    from generate_series(1,20000) g""",
                    (run_id,),
                )
        if case in {"restore", "schedule"}:
            with psycopg.connect(settings["migrator"]) as source:
                source.execute(
                    "insert into job_request(job,args,trigger,requested_by) "
                    "values ('rollback',%s::jsonb,'manual','restore_fixture')",
                    (json.dumps({"expected_run_id": run_id}),),
                )
                source.execute(
                    """insert into run_step(run_id,name,kind,started_at,
                    wall_ms,status,log_tail) values (%s,'archive_stream_fixture',
                    'ops',now(),0,'passed',%s)""",
                    (run_id, os.urandom(512 * 1024).hex()),
                )
        if case == "memory-produce":
            # A reused MiB of random hex is beyond deflate's window. The real
            # pg_dump still produces over a GiB of ciphertext without holding
            # that archive or two GiB of synthetic source rows in Python memory.
            payload = os.urandom(512 * 1024).hex()
            print("memory_seed_started", file=sys.stderr, flush=True)
            with (
                psycopg.connect(settings["migrator"]) as source,
                source.cursor().copy("""copy public.run_step
                    (run_id,name,kind,started_at,wall_ms,status,log_tail)
                    from stdin""") as copying,
            ):
                for _ in range(2048):
                    copying.write_row(
                        (
                            run_id,
                            "memory_fixture",
                            "ops",
                            datetime.now(UTC),
                            0,
                            "passed",
                            payload,
                        )
                    )
            print("memory_seed_finished", file=sys.stderr, flush=True)
        if case in {"access", "restore"}:
            with psycopg.connect(settings["migrator"]) as source:
                seed_records(source)
                source.execute("""insert into team_home
                    (role,heading,revision,updated_by)
                    values ('restore_team','Snapshot heading',7,'operator');
                    insert into team_home_item
                    (home_role,position,kind,target_name) values
                    ('restore_team',0,'metric','sales.total_sales'),
                    ('restore_team',1,'report','removed.html')""")
        if case == "restore":
            with psycopg.connect(settings["migrator"]) as source:
                source.execute("""insert into public.run(job,trigger,git_sha,status)
                    values ('chain','manual','restore_fixture','passed'),
                      ('sync','manual','restore_fixture','passed')""")
                source.execute("set local role sync_owner")
                source.execute("""with runs as (
                    select id,job from public.run where git_sha='restore_fixture'
                ), evidence_audit as (
                    insert into public.audit_event(principal_kind,principal_id,via,
                      request_id,action,resource_kind,resource_id,decision)
                    values ('service_account','restore_sync','api',gen_random_uuid(),
                      'sync_verification','sync','restore_fixture','allow') returning id
                ), evidence as (
                    insert into public.sync_verification(repository,branch,git_sha,
                      definition_digest,ownership_digest,verified_at,expires_at,is_current,audit_id)
                    select 'example/repository','main',repeat('a',40),repeat('b',64),
                      repeat('b',64),now()-interval '1 hour',
                      now()-interval '1 hour'+interval '300 seconds',false,id
                    from evidence_audit returning id
                ), request as (
                    insert into public.sync_authorization_request(
                      id,sync_name,source_run_id,
                      invocation_run_id,definition_digest,ordinal,operation,rows,bytes,
                      requests,callback_requests,admitted_at,deadline,completed_at)
                    select gen_random_uuid(),'restore_fixture',
                      (select id from runs where job='chain'),
                      (select id from runs where job='sync'),
                      repeat('b',64),0,'read',1,10,1,1,now()-interval '1 hour',
                      now()-interval '1 hour'+interval '2 seconds',
                      now()-interval '1 hour'+interval '1 second' returning *
                ), decision as (
                    insert into public.audit_event(principal_kind,principal_id,via,
                      request_id,action,resource_kind,resource_id,decision)
                    select 'service_account','restore_sync','api',id,'sync_decision',
                      'sync','restore_fixture','allow' from request returning id
                ), authorized as (
                    insert into public.sync_grant(request_id,verification_id,audit_id,
                      principal,fields,origin,manifest_digest,limits,issued_at,expires_at,
                      consumed_at,revoked_at)
                    select request.id,evidence.id,decision.id,'restore_sync',
                      array['customer_id'],
                      'https://recipient.example.com',repeat('b',64),
                      '{"max_rows":1,"max_bytes":1024,"max_requests":16,"max_attempts_24h":48,
                        "min_interval_seconds":900,"max_bytes_24h":1048576,"timeout_seconds":600}',
                      now()-interval '1 hour',
                      now()-interval '1 hour'+interval '90 seconds',
                      now()-interval '1 hour'+interval '1 second',now()
                    from request,evidence,decision returning id
                ), result as (
                    insert into public.audit_event(principal_kind,principal_id,
                      via,request_id,
                      action,resource_kind,resource_id,decision,sync_grant_id,rows,bytes)
                    select 'service_account','restore_sync','api',gen_random_uuid(),
                      'sync_result','sync','restore_fixture','allow',id,1,10
                    from authorized returning id
                ) select count(*) from result""")
                source.execute("reset role")
                source.execute("""insert into public.job_request(job,requested_by,args)
                    select 'sync','restore_fixture',jsonb_build_object(
                      'sync_name','restore_fixture',
                      'definition_digest',repeat('b',64),'source_run_id',source_run_id::text)
                    from public.sync_authorization_request
                    where sync_name='restore_fixture'""")
                assert_sync_snapshot(source)
        backup(context)
        if case == "restore":
            with psycopg.connect(settings["migrator"]) as source:
                source.execute("""update team_home set heading='Later edit',revision=8
                    where role='restore_team'""")
        if case == "memory-produce":
            archive = resolve_backup(Path("/data/backups"), "latest")
            assert archive.ciphertext.stat().st_size >= 1024**3
            with archive.ciphertext.open("rb") as encrypted:
                os.posix_fadvise(encrypted.fileno(), 0, 0, os.POSIX_FADV_DONTNEED)
            records.finish_run(connection, run_id, "passed", None)
            print(
                json.dumps(
                    {
                        "backup_id": archive.id,
                        "bytes": archive.ciphertext.stat().st_size,
                    }
                )
            )
            return
        if case == "hostile-constraint":
            with psycopg.connect(settings["migrator"]) as source:
                source.execute("alter table run drop constraint restore_hostile_key")
        if case == "hostile":
            with psycopg.connect(settings["migrator"]) as source:
                source.execute("drop function public.restore_hostile()")
        archive = resolve_backup(Path("/tmp/backups"), "latest")
        if case == "access":
            from metrics_book_runner.restore import clean, restore, target

            sandbox, environment = target()
            try:
                clean(context, sandbox)
                restore(
                    context,
                    archive,
                    identity.decode(),
                    sandbox,
                    environment,
                    time.monotonic() + 600,
                )
                assert_curation_snapshot(sandbox)
                assert_record_snapshot(sandbox, settings)
                assert sandbox.execute("""select roles,attributes,accepted_user_id
                    from public.access_assignment
                    where email='actor@example.com'""").fetchall() == [
                    (["admin"], {"region": ["DK"]}, "restore-actor")
                ]
                with psycopg.connect(settings["migrator"]) as source:
                    assert (
                        sandbox.execute(
                            "select revision,initialized from public.access_state"
                        ).fetchall()
                        == source.execute(
                            "select revision,initialized from public.access_state"
                        ).fetchall()
                    )
                assert sandbox.execute(
                    "select count(*) from public.access_impersonation"
                ).fetchone() == (0,)
                assert sandbox.execute(
                    "select count(*) from public.session"
                ).fetchone() == (0,)
                assert sandbox.execute(
                    "select to_regprocedure("
                    "'public.access_local_claim(text,text,text,text)')"
                ).fetchone() == (None,)
                try:
                    sandbox.execute("""insert into public.access_assignment
                        (domain,provider,roles,created_by)
                        values ('refused.example.com','oidc','{Admin}','test')""")
                except psycopg.errors.CheckViolation as error:
                    assert error.diag.constraint_name == "access_assignment_roles_check"
                else:
                    raise AssertionError("Restored access CHECK did not validate roles")
            finally:
                clean(context, sandbox)
                sandbox.close()
            return
        if case == "schedule":
            first_id = archive.id
            backup(context)
            archive = resolve_backup(Path("/tmp/backups"), "latest")
            assert archive.id != first_id
            (Path("/tmp/backups") / "20990101T000000Z-incomplete.dump.age").touch()
        records.finish_run(connection, run_id, "passed", None)
        if case in HOSTILE_PAYLOADS:
            hostile_restore(context, identity, case, settings)
            return
        before = connection.execute("select count(*) from run").fetchone()
        request_id = records.request_job(
            connection,
            "restore_test",
            {} if case == "schedule" else {"backup_id": archive.id},
            by="scheduler" if case == "schedule" else "person",
            trigger="schedule" if case == "schedule" else "manual",
        )
        if case == "queues":
            assert records.take_request(connection, "a" * 40) is None
            request = records.take_request(connection, "a" * 40, restore_only=True)
            assert request is not None and request.job == "restore_test"
            records.request_job(connection, "noop", {}, by="test", trigger="manual")
            assert records.take_request(connection, "a" * 40, restore_only=True) is None
            assert records.take_request(connection, "a" * 40).job == "noop"
            return
        if case == "unconfigured":
            environment = dict(os.environ)
            del environment["BACKUP_AGE_IDENTITY"]
            worker = subprocess.Popen(
                ["/app/.venv/bin/mbr", "restore-worker"],
                env=environment,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            diagnostics = bytearray()
            try:
                assert worker.stderr is not None
                with selectors.DefaultSelector() as selector:
                    selector.register(worker.stderr, selectors.EVENT_READ)
                    deadline = time.monotonic() + 120
                    while b"restore_configuration_required" not in diagnostics:
                        assert time.monotonic() < deadline
                        assert worker.poll() is None
                        for key, _ in selector.select(0.1):
                            diagnostics.extend(os.read(key.fd, 4096))
                assert not Path("/tmp/restore-ready").exists()
                assert connection.execute(
                    "select taken_at,run_id from job_request where id=%s",
                    (request_id,),
                ).fetchone() == (None, None)
                assert connection.execute(
                    "select count(*) from run where job='restore_test'"
                ).fetchone() == (0,)
            finally:
                worker.terminate()
                output, errors = worker.communicate(timeout=120)
                diagnostics.extend(errors)
            assert not output
            assert diagnostics.count(b"restore_configuration_required") == 1
            return
        if case == "schedule":
            listed = subprocess.run(
                ["/app/.venv/bin/mbr", "jobs", "--json"],
                capture_output=True,
                check=False,
            )
            assert listed.returncode == 0, child_failure(listed)
            assert {"job": "restore_test", "source": "core"} in json.loads(
                listed.stdout
            )
            worker = subprocess.Popen(
                ["/app/.venv/bin/mbr", "restore-worker"],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            try:
                deadline = time.monotonic() + 120
                while time.monotonic() < deadline:
                    state = connection.execute(
                        "select run.status from run join job_request "
                        "on job_request.run_id=run.id where job_request.id=%s",
                        (request_id,),
                    ).fetchone()
                    if state == ("passed",):
                        break
                    assert state != ("failed",)
                    assert worker.poll() is None
                    time.sleep(0.05)
                else:
                    raise AssertionError("scheduled restore did not pass")
                assert not list(Path("/tmp").glob("mbr-*/request.sock"))
                assert not connection.execute(
                    "select 1 from job_request where job='catalog'"
                ).fetchall()
            finally:
                worker.terminate()
                output, errors = worker.communicate(timeout=120)
                assert b"AGE-SECRET-KEY-" not in output + errors
            request = connection.execute(
                "select run_id from job_request where id=%s", (request_id,)
            ).fetchone()
            assert request is not None
            selected = connection.execute(
                "select detail->'result'->'items'->0->>'name' from run_step "
                "where run_id=%s and name='result'",
                (request[0],),
            ).fetchone()
            assert selected == (archive.id,)
            print(
                "restore_worker_container_peak_bytes="
                + Path("/sys/fs/cgroup/memory.peak").read_text().strip()
            )
            return
        request = records.take_request(connection, "a" * 40, restore_only=True)
        assert request is not None and request.id == request_id
        assert take_build_lock(connection, 0)
        context = JobContext(
            connection=connection,
            run_id=request.run_id,
            project=context.project,
            git_sha="a" * 40,
            args=request.args,
            secret_values=context.secret_values,
        )
        if case.startswith("forged-"):
            with psycopg.connect(settings["migrator"], autocommit=True) as source:
                source.execute(
                    "delete from catalog_node where id='term:restore_fixture'"
                )
            try:
                forged_restore(context, identity, case, settings)
            finally:
                with psycopg.connect(
                    settings["sandbox_postgres"], autocommit=True
                ) as admin:
                    admin.execute(
                        "select pg_terminate_backend(pid) from pg_stat_activity "
                        "where usename='restore_owner'"
                    )
                    admin.execute("alter role restore_owner reset all")
                    with psycopg.ClientCursor(admin) as cursor:
                        cursor.execute(
                            "alter role restore_owner password %s",
                            (conninfo_to_dict(settings["restore_owner"])["password"],),
                        )
                    admin.execute(
                        "revoke connect on database restore_sandbox from jobs_rw"
                    )
                with psycopg.connect(
                    settings["sandbox_postgres"],
                    dbname="restore_sandbox",
                    autocommit=True,
                ) as admin:
                    admin.execute("alter schema public owner to pg_database_owner")
                    admin.execute("drop table if exists public.residue")
                    admin.execute("drop function if exists public.residue()")
                from metrics_book_runner.restore import clean, target

                sandbox, _ = target()
                try:
                    clean(context, sandbox)
                finally:
                    sandbox.close()
            return
        with psycopg.connect(settings["migrator"]) as live:
            live_before = live.execute(SENTINELS_SQL).fetchall()
        if case == "live":
            targets = [
                settings["jobs_rw"],
                settings["warehouse"].replace("/metrics_book", "/warehouse"),
            ]
        elif case == "wrong-role":
            targets = [
                settings["sandbox_postgres"].replace(
                    "/metrics_book", "/restore_sandbox"
                )
            ]
        else:
            targets = [os.environ["RESTORE_DATABASE_URL"]]
        if case == "identity":
            del os.environ["BACKUP_AGE_IDENTITY"]
            refused = subprocess.run(
                ["/app/.venv/bin/mbr", "run", "restore_test"],
                capture_output=True,
                check=False,
            )
            assert refused.returncode == 1
            assert b"restore_identity_required" in refused.stderr
        if case == "corrupt":
            with archive.ciphertext.open("ab") as stream:
                stream.write(b"corruption")
        if case == "age-integrity":
            damaged = bytearray(archive.ciphertext.read_bytes())
            damaged[-1] ^= 1
            archive.ciphertext.write_bytes(damaged)
            sidecar = archive.ciphertext.with_suffix("").with_suffix(".json")
            metadata = json.loads(sidecar.read_bytes())
            metadata["sha256"] = hashlib.sha256(damaged).hexdigest()
            sidecar.write_text(json.dumps(metadata))
        if case == "symlink":
            archive.ciphertext.rename(archive.ciphertext.with_suffix(".moved"))
            archive.ciphertext.symlink_to(archive.ciphertext.with_suffix(".moved"))
        if case == "traversal":
            context.args = {"backup_id": "../" + archive.id}
        if case == "missing":
            archive.ciphertext.unlink()
        if case == "counts":
            sidecar = archive.ciphertext.with_suffix("").with_suffix(".json")
            metadata = json.loads(sidecar.read_bytes())
            metadata["sentinels"]["public.run"] += 100
            sidecar.write_text(json.dumps(metadata))
        from metrics_book_runner.jobs.restore_test import run

        if case == "input-bound":
            from metrics_book_runner.restore import BOUNDED_CIPHERTEXT

            with archive.ciphertext.open("rb") as ciphertext:
                limit = archive.ciphertext.stat().st_size - 1
                bounded = subprocess.run(
                    [
                        sys.executable,
                        "-I",
                        "-c",
                        BOUNDED_CIPHERTEXT,
                        str(ciphertext.fileno()),
                        archive.sha256,
                        str(limit),
                    ],
                    pass_fds=(ciphertext.fileno(),),
                    capture_output=True,
                    check=False,
                    env={"PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8"},
                    timeout=120,
                )
                assert bounded.returncode == 1 and len(bounded.stdout) <= limit
            return
        if case == "toc-bound":
            try:
                context.run_pipeline(
                    "toc_bound",
                    "restore",
                    [
                        [
                            sys.executable,
                            "-c",
                            "import sys; sys.stdout.buffer.write(b'x'*(4*1024**2+1))",
                        ],
                        [
                            sys.executable,
                            "-c",
                            "import shutil,sys; "
                            "shutil.copyfileobj(sys.stdin.buffer,sys.stdout.buffer)",
                        ],
                    ],
                    [{}, {}],
                    timeout_seconds=600,
                    output=bytearray(),
                )
            except ValueError as error:
                assert str(error) == "pipeline_output_bound"
                return
            raise AssertionError("TOC exceeded its output bound")
        if case == "timeout":
            from metrics_book_runner import restore as restore_module

            # Pin the TOC branch's deadline hand-off separately from the real
            # unfinishable pipeline below, without depending on age startup speed.
            with (
                patch.object(context, "run_pipeline", return_value=None) as pipeline,
                patch.object(
                    restore_module, "time", SimpleNamespace(monotonic=lambda: 1000.0)
                ),
            ):
                restore_module.decrypt(
                    context, archive, identity.decode(), {}, toc=None, deadline=1000.001
                )
                pipeline.assert_called_once()
                assert pipeline.call_args.args[:2] == ("restore_toc", "restore")
                assert pipeline.call_args.kwargs["timeout_seconds"] == 0.001
            try:
                context.run_pipeline(
                    "restore_timeout",
                    "restore",
                    [
                        [sys.executable, "-c", "import signal; signal.pause()"],
                        [sys.executable, "-c", "import signal; signal.pause()"],
                    ],
                    [{}, {}],
                    timeout_seconds=0.001,
                )
            except StepFailed as error:
                assert error.output_tail == "pipeline_timeout"
                return
            raise AssertionError("restore exceeded its deadline")

        events: list[tuple[object, ...]] = []

        def observe(event: str, arguments: tuple[object, ...]) -> None:
            if event == "subprocess.Popen":
                events.append(arguments)

        sys.addaudithook(observe)
        for target in targets:
            os.environ["RESTORE_DATABASE_URL"] = target
            try:
                with unsafe_role(settings, case):
                    run(context)
            except (ValueError, StepFailed) as error:
                expected = {
                    "live": "restore_target_refused",
                    "membership": "restore_target_refused",
                    "elevated": "restore_target_refused",
                    "ownership": "restore_target_refused",
                    "cross-connect": "restore_target_refused",
                    "wrong-role": "restore_target_refused",
                    "identity": "restore_identity_required",
                    "counts": "restore_sentinels_failed",
                    "hostile": "restore_toc_refused",
                    "hostile-constraint": "restore_toc_refused",
                    "age-integrity": "restore_failed",
                    "corrupt": "restore_archive_refused",
                    "symlink": "restore_archive_refused",
                    "traversal": "restore_archive_refused",
                    "missing": "restore_archive_refused",
                }
                assert case in expected, "verified restore unexpectedly failed"
                assert str(error) == expected[case]
                failed = connection.execute(
                    "select detail->'result' from run_step "
                    "where run_id=%s and name='result'",
                    (request.run_id,),
                ).fetchone()[0]
                assert failed["checks"][0]["passed"] is False
                assert {"code", "field", "value", "rule", "suggestion"} <= set(
                    failed["checks"][0]
                )
                if case == "counts":
                    assert failed["items"][0]["name"] == archive.id
                    assert (
                        failed["items"][0]["values"]["public.run"]
                        == archive.sentinels["public.run"]
                    )
            else:
                assert case in {"restore", "schedule", "normal", "verified"}
                if case == "normal":
                    with psycopg.connect(settings["migrator"]) as source:
                        size = source.execute(
                            "select pg_database_size(current_database())"
                        ).fetchone()
                    print(
                        json.dumps(
                            {
                                "archive_bytes": archive.ciphertext.stat().st_size,
                                "live_database_bytes": size[0],
                            }
                        )
                    )
                result = connection.execute(
                    "select detail->'result' from run_step where run_id=%s and "
                    "name='result'",
                    (request.run_id,),
                ).fetchone()[0]
                assert result["items"][0]["name"] == archive.id
                assert all(check["passed"] for check in result["checks"])
                assert (
                    result["items"][0]["values"]["public.run"]
                    == archive.sentinels["public.run"]
                    > 0
                )
            if case in {
                "live",
                "wrong-role",
                "identity",
                "membership",
                "elevated",
                "ownership",
                "cross-connect",
            }:
                assert not events
                assert connection.execute(
                    "select count(*) from run_step where run_id=%s and kind='restore'",
                    (request.run_id,),
                ).fetchone() == (0,)
        private_line = next(
            line
            for line in identity.decode().splitlines()
            if line.startswith("AGE-SECRET-KEY-")
        )
        for _wrapper, wrapped, _directory, environment in events:
            # As uid 1001 every helper starts through setpriv with no capabilities.
            assert isinstance(wrapped, list)
            assert wrapped[:4] == [
                "/usr/bin/setpriv",
                "--inh-caps=-all",
                "--ambient-caps=-all",
                "--",
            ]
            # Then choom, so the kernel kills a step before the worker.
            assert wrapped[4:8] == ["/usr/bin/choom", "-n", "1000", "--"]
            executable, arguments = wrapped[8], wrapped[8:]
            assert private_line not in str(arguments)
            assert isinstance(environment, dict)
            assert set(environment) <= {
                "PATH",
                "LANG",
                "PGHOST",
                "PGPORT",
                "PGUSER",
                "PGPASSWORD",
                "PGDATABASE",
                "PGCONNECT_TIMEOUT",
            }
            if executable == sys.executable:
                assert isinstance(arguments, list) and arguments[1:3] == ["-I", "-c"]
                assert not any(name.startswith("PG") for name in environment)
            elif executable == "/usr/local/bin/age":
                assert not any(name.startswith("PG") for name in environment)
            else:
                assert executable == "/usr/local/bin/pg_restore"
                assert "BACKUP_AGE_IDENTITY" not in environment
                assert isinstance(arguments, list)
                if "--list" not in arguments:
                    assert {
                        "--no-owner",
                        "--no-privileges",
                        "--no-comments",
                        "--exit-on-error",
                    } <= set(arguments)
                    assert environment["PGUSER"] == "restore_owner"
                    assert environment["PGDATABASE"] == "restore_sandbox"
                    toc_name = next(
                        argument.split("=", 1)[1]
                        for argument in arguments
                        if argument.startswith("--use-list=")
                    )
                    # The metadata file is deleted by the time the pipeline returns.
                    assert not Path(toc_name).exists()
        assert not list(Path("/tmp").glob("restore-toc-*"))
        assert connection.execute("select count(*) from run").fetchone() == (
            before[0] + 1,
        )
        with psycopg.connect(
            settings["restore_owner"].replace("/metrics_book", "/restore_sandbox")
        ) as sandbox:
            assert sandbox.execute(
                "select count(*) from pg_class where relowner=(select oid "
                "from pg_roles where rolname='restore_owner') and relkind "
                "in ('r','S')"
            ).fetchone() == (0,)
            assert sandbox.execute(
                "select count(*) from pg_extension where extname='vector'"
            ).fetchone() == (1,)
        with psycopg.connect(settings["migrator"]) as live:
            assert live.execute(SENTINELS_SQL).fetchall() == live_before
        for role, query in (
            ("api_rw", "select count(*) from run"),
            ("jobs_rw", "select count(*) from run"),
            ("migrator", "select count(*) from run"),
            ("backup_reader", "select count(*) from run"),
            (
                "audit_writer",
                (
                    "insert into audit_event(request_id,principal_kind,prin"
                    "cipal_id,action,resource_kind,resource_id,decision,via"
                    ") values (gen_random_uuid(),'person','restore_fixture'"
                    ",'query','dataset','test','allow','cli')"
                ),
            ),
        ):
            with psycopg.connect(settings[role]) as app:
                app.execute(query)
                app.rollback()
        if case == "restore":
            full_recovery(context, archive.ciphertext, identity, settings)
        # Child output must not turn archived data into operational logs.
        steps = connection.execute(
            "select detail,log_tail from run_step where run_id=%s", (request.run_id,)
        ).fetchall()
        encoded = json.dumps(steps, default=str)
        assert "AGE-SECRET-KEY-" not in encoded and "restore_hostile" not in encoded
        if Path("/sys/fs/cgroup/memory.peak").exists():
            print(
                "restore_container_peak_bytes="
                + Path("/sys/fs/cgroup/memory.peak").read_text().strip()
            )


if __name__ == "__main__":
    try:
        main()
    finally:
        if sys.argv[2:] == ["shared"] and Path("/tmp/backups").exists():
            shutil.rmtree("/tmp/backups")
