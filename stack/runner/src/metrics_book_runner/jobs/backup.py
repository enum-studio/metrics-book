import hashlib
import json
import os
import time
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import psycopg
from psycopg.conninfo import conninfo_to_dict, make_conninfo

from metrics_book_runner.backup import (
    MAX_ARCHIVE_BYTES,
    MAX_SIDECAR_BYTES,
    backup_root,
    expire_backups,
    expiry_timeout_seconds,
    open_directory,
)
from metrics_book_runner.context import JobContext
from metrics_book_runner.ops.results import record_result


def run(context: JobContext) -> None:
    context._confirm_locks("backup")
    started = time.monotonic()
    try:
        parameters = {
            key: str(value)
            for key, value in conninfo_to_dict(
                os.environ["BACKUP_DATABASE_URL"]
            ).items()
            if value is not None
        }
        recipient = os.environ["BACKUP_AGE_RECIPIENT"]
        root = backup_root(os.environ["BACKUP_URI"])
    except (KeyError, psycopg.Error, ValueError):
        raise ValueError("backup settings missing or invalid") from None
    if (
        parameters.get("user") != "backup_reader"
        or parameters.get("dbname") != "metrics_book"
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
        raise ValueError("backup source must be backup_reader on metrics_book")
    environment = {"PG" + key.upper(): value for key, value in parameters.items()}
    environment.update(
        PGCONNECT_TIMEOUT="10",
        PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=600000",
    )
    # PGDATABASE is libpq's spelling; no connection URI reaches argv.
    environment["PGDATABASE"] = environment.pop("PGDBNAME")
    now = datetime.now(UTC)
    backup_id = now.strftime("%Y%m%dT%H%M%SZ-") + str(uuid4())
    directory = open_directory(root, create=True)
    staged = root / f".{backup_id}.dump.age"
    published = False
    try:
        descriptor = os.open(
            staged, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600
        )
        os.close(descriptor)
        try:
            source = psycopg.connect(
                make_conninfo(**parameters),
                connect_timeout=10,
                options="-c default_transaction_read_only=on",
                autocommit=True,
            )
        except psycopg.Error:
            raise ValueError("backup source connection refused") from None
        with source, source.transaction():
            source.execute("set transaction isolation level repeatable read read only")

            def cap_statement() -> None:
                remaining = 600 - (time.monotonic() - started)
                if remaining <= 0:
                    raise TimeoutError("backup_timeout")
                source.execute(
                    "select set_config('statement_timeout', %s, true)",
                    (str(max(1, round(remaining * 1000))),),
                )

            cap_statement()
            safe = source.execute("""select current_database() = 'metrics_book'
                and current_user = 'backup_reader' and not (rolsuper or rolcreatedb
                or rolcreaterole or rolreplication or rolbypassrls)
                and not exists (select 1 from pg_auth_members where member = r.oid)
                and not exists (select 1 from pg_database d
                    where d.datname<>current_database() and d.datallowconn
                    and has_database_privilege(current_user,d.oid,'CONNECT'))
                and not exists (select 1 from pg_class c
                    join pg_namespace n on n.oid=c.relnamespace
                    where n.nspname in ('public', 'drizzle') and c.relkind in ('r','p')
                    and has_table_privilege(current_user, c.oid,
                        'INSERT,UPDATE,DELETE,TRUNCATE'))
                from pg_roles r where rolname = current_user""").fetchone()
            if safe != (True,):
                raise ValueError("backup source role is not read-only")
            cap_statement()
            snapshot = source.execute("select pg_export_snapshot()").fetchone()
            cap_statement()
            version = source.execute(
                "select hash from drizzle.__drizzle_migrations "
                "order by created_at desc, id desc limit 1"
            ).fetchone()
            if snapshot is None or version is None:
                raise ValueError("backup requires a recorded app migration")
            cap_statement()
            sentinels: dict[str, int] = dict(
                source.execute("""select 'public.run', count(*) from public.run
                union all select 'public.audit_event', count(*) from public.audit_event
                union all select 'public.catalog_node', count(*)
                    from public.catalog_node""").fetchall()
            )
            context.run_pipeline(
                "backup",
                "backup",
                [
                    [
                        "/usr/local/bin/pg_dump",
                        "--format=custom",
                        "--no-owner",
                        "--exclude-table-data=access_impersonation",
                        "--exclude-table-data=query_execution",
                        # What a service answered is kept for a day, never longer.
                        "--exclude-table-data=action_send_result",
                        # What was read of a row for a handler goes with its send.
                        "--exclude-table-data=action_send_row",
                        # What a handler keeps between two runs goes with it too.
                        "--exclude-table-data=action_send_wait",
                        # An opening of an app is over long before a restore.
                        "--exclude-table-data=app_visit",
                        # A restore ends every connection, and its choices with it.
                        "--exclude-table-data=assistant_choice",
                        # And with them whatever an assistant asked for.
                        "--exclude-table-data=assistant_request",
                        "--exclude-table-data=compiled_sql",
                        "--exclude-table-data=kept_answer",
                        "--exclude-table-data=secret_report",
                        "--exclude-table-data=secret_report_item",
                        "--exclude-table-data=map_tile",
                        "--exclude-table-data=map_tile_set",
                        "--exclude-table-data=catalog_model_sql",
                        "--exclude-table-data=catalog_dbt_test_sql",
                        "--exclude-table-data=catalog_model_preview",
                        "--exclude-table-data=catalog_demo_profile_binding",
                        "--exclude-table-data=catalog_model_profile",
                        "--exclude-table-data=catalog_model_profile_history",
                        "--exclude-table-data=query_result",
                        "--exclude-table-data=query_result_row",
                        "--exclude-table-data=query_result_link",
                        "--exclude-table-data=session",
                        "--exclude-table-data=sync_caller",
                        "--exclude-table-data=password_link",
                        "--exclude-table-data=password_credential",
                        "--exclude-table-data=jwks",
                        "--exclude-table-data=report_preview",
                        "--exclude-table-data=page_preview",
                        "--exclude-table-data=page_export",
                        "--exclude-table-data=page_preview_catalog_scope",
                        "--exclude-table-data=verification",
                        "--exclude-table-data=oauth_access_token",
                        "--exclude-table-data=oauth_refresh_token",
                        "--exclude-table-data=device_code",
                        # Transaction ids of this cluster mean nothing to the
                        # one a backup is restored into.
                        "--exclude-table-data=change_record",
                        # Which saves the worker asked for and which the served
                        # generation holds. App backups leave the marts out, so
                        # restored counts would describe another warehouse; empty,
                        # the next save starts them and the next chain serves
                        # every save from before.
                        "--exclude-table-data=record_publish_change",
                        "--snapshot=" + snapshot[0],
                    ],
                    [
                        "/usr/local/bin/age",
                        "--recipient",
                        recipient,
                        "--output",
                        str(staged),
                    ],
                ],
                [environment, {}],
                timeout_seconds=max(0.001, 600 - (time.monotonic() - started)),
            )
        with staged.open("rb") as ciphertext:
            size = os.fstat(ciphertext.fileno()).st_size
            if not 0 < size <= MAX_ARCHIVE_BYTES:
                raise ValueError("backup ciphertext exceeds size bound")
            checksum = hashlib.file_digest(ciphertext, "sha256").hexdigest()
            os.fsync(ciphertext.fileno())
        metadata = json.dumps(
            {
                "id": backup_id,
                "created_at": now.isoformat(),
                "schema_version": version[0],
                "sentinels": sentinels,
                "bytes": size,
                "sha256": checksum,
            }
        ).encode()
        if len(metadata) > MAX_SIDECAR_BYTES:
            raise ValueError("backup sidecar exceeds size bound")
        if time.monotonic() - started >= 600:
            raise TimeoutError("backup_timeout")
        os.rename(staged, root / f"{backup_id}.dump.age")
        for suffix, data in ((".json", metadata), (".complete", b"")):
            temporary = root / f".{backup_id}{suffix}"
            descriptor = os.open(
                temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600
            )
            with os.fdopen(descriptor, "wb") as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            os.rename(temporary, root / f"{backup_id}{suffix}")
            os.fsync(directory)
        published = True
        expiry_timeout = max(
            0, min(expiry_timeout_seconds(root), 600 - (time.monotonic() - started))
        )
        expired = expire_backups(
            root,
            datetime.now(UTC) - timedelta(days=30),
            timeout_seconds=expiry_timeout,
        )
        record_result(
            context,
            [
                {
                    "kind": "backup",
                    "name": backup_id,
                    "values": {
                        "bytes": size,
                        "sha256": checksum,
                        "expired": expired.deleted,
                        "corrupt_expired": expired.corrupt_deleted,
                        "incomplete_expired": expired.incomplete_deleted,
                        "future_rejected": expired.future_rejected,
                        "unsafe_rejected": expired.unsafe_rejected,
                        "unchecked": expired.unchecked,
                        "unchecked_ids": ",".join(expired.unchecked_ids),
                        "expiry_deadline_reached": expired.deadline_reached,
                        "expiry_timeout_seconds": expiry_timeout,
                        "expiry_scan_complete": expired.scan_complete,
                        "expiry_deferred": expired.deferred,
                        "corrupt_found": expired.corrupt_found,
                        "expiry_validation_incomplete": expired.validation_incomplete,
                    },
                }
            ],
        )
        if expired.validation_incomplete:
            raise ValueError(
                "backup_expiry_incomplete: inspect unchecked archives and retry"
            )
    finally:
        if not published:
            for suffix in (".dump.age", ".json", ".complete"):
                for prefix in ("", "."):
                    (root / f"{prefix}{backup_id}{suffix}").unlink(missing_ok=True)
        os.close(directory)
