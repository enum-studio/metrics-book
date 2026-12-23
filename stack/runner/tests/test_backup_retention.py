import hashlib
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import psycopg
import pytest
from testkit.postgres import Database

from metrics_book_runner.context import JobContext


def write_pair(root: Path, created: datetime, suffix: str | None = None) -> str:
    backup_id = created.strftime("%Y%m%dT%H%M%SZ-") + (suffix or str(uuid4()))
    (root / f"{backup_id}.dump.age").write_bytes(b"encrypted_fixture")
    (root / f"{backup_id}.json").write_text(
        json.dumps(
            {
                "id": backup_id,
                "created_at": created.isoformat(),
                "schema_version": "a" * 64,
                "sentinels": {
                    "public.run": 1,
                    "public.audit_event": 0,
                    "public.catalog_node": 0,
                },
                "bytes": 17,
                "sha256": hashlib.sha256(b"encrypted_fixture").hexdigest(),
            }
        )
    )
    (root / f"{backup_id}.complete").touch()
    return backup_id


def test_trace_and_backup_retention_apply_exact_thirty_day_cutoff(
    context: JobContext,
    database: Database,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book_runner.backup import expire_backups
    from metrics_book_runner.jobs.retention import run

    root = tmp_path / "backups"
    root.mkdir(mode=0o700)
    cutoff = datetime.now(UTC) - timedelta(days=30)
    old = write_pair(root, cutoff - timedelta(seconds=1))
    boundary = write_pair(root, cutoff)
    newer = write_pair(root, cutoff + timedelta(seconds=1))
    for offset in range(7):
        write_pair(root, cutoff + timedelta(days=1, seconds=offset))
    unrelated = root / "leave-me"
    unrelated.write_text("unrelated")
    incomplete = root / f"{uuid4()}.dump.age"
    incomplete.touch()
    expire_backups(root, cutoff)
    assert not list(root.glob(f"{old}.*"))
    assert len(list(root.glob(f"{boundary}.*"))) == 3
    assert len(list(root.glob(f"{newer}.*"))) == 3
    assert unrelated.read_text() == "unrelated" and incomplete.exists()
    monkeypatch.setenv("BACKUP_URI", root.as_uri())
    ids = [uuid4(), uuid4(), uuid4()]
    with psycopg.connect(database.url("migrator")) as owner:
        owner.execute("delete from query_execution")
        for request_id, offset in zip(ids, [-1, 0, 1], strict=True):
            owner.execute(
                "insert into query_execution(request_id, sql, git_sha, at) "
                "values (%s, %s, %s, %s)",
                (request_id, "select 1", "a" * 40, cutoff + timedelta(seconds=offset)),
            )
    with context.connection.transaction():
        # Use the database transaction clock for an exact boundary assertion.
        clock = context.connection.execute("select now()").fetchone()[0]
        with psycopg.connect(database.url("migrator")) as owner:
            owner.execute(
                "update query_execution set at = %s where request_id = %s",
                (clock - timedelta(days=30), ids[1]),
            )
            owner.execute(
                "update query_execution set at = %s where request_id = %s",
                (clock - timedelta(days=30) + timedelta(seconds=1), ids[2]),
            )
        run(context)
        assert context.connection.execute(
            "select request_id from query_execution order by at"
        ).fetchall() == [(ids[1],), (ids[2],)]


def test_backup_reader_refuses_corruption_symlinks_and_unknown_keys(
    tmp_path: Path,
) -> None:
    from metrics_book_runner.backup import resolve_backup

    anchor = datetime.now(UTC).replace(microsecond=100)
    write_pair(tmp_path, anchor, "ffffffff-ffff-ffff-ffff-ffffffffffff")
    backup_id = write_pair(
        tmp_path,
        anchor.replace(microsecond=200),
        "00000000-0000-0000-0000-000000000000",
    )
    assert resolve_backup(tmp_path, "latest").id == backup_id
    sidecar = tmp_path / f"{backup_id}.json"
    original = sidecar.read_text()
    for suffix in (".json", ".dump.age", ".complete"):
        member = tmp_path / f"{backup_id}{suffix}"
        other = tmp_path / "unrelated"
        member.rename(other)
        member.symlink_to(other)
        with pytest.raises(ValueError):
            resolve_backup(tmp_path, backup_id)
        member.unlink()
        other.rename(member)
    sidecar.write_text(original[:-1] + ', "unknown": true}')
    with pytest.raises(ValueError):
        resolve_backup(tmp_path, backup_id)
    sidecar.write_text(original)
    (tmp_path / f"{backup_id}.dump.age").write_bytes(b"corrupted_fixture")
    with pytest.raises(ValueError):
        resolve_backup(tmp_path, backup_id)
    with pytest.raises(ValueError):
        resolve_backup(tmp_path, "../unrelated")
    nested = tmp_path / "nested"
    nested.mkdir(mode=0o700)
    write_pair(nested, anchor)
    alias = tmp_path / "alias"
    alias.symlink_to(tmp_path, target_is_directory=True)
    with pytest.raises(ValueError):
        resolve_backup(alias / "nested", "latest")


def test_ask_costs_are_kept_for_ninety_days(
    context: JobContext,
    database: Database,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book_runner.jobs.retention import run

    monkeypatch.setenv("BACKUP_URI", tmp_path.as_uri())
    ids = [uuid4(), uuid4()]
    with psycopg.connect(database.url("migrator")) as owner:
        owner.execute("delete from ask_in_search_use")
        for request_id, age in zip(ids, [91, 89], strict=True):
            owner.execute(
                "insert into ask_in_search_use(at, person_id, provider, model, "
                "request_id, hold_micro_usd) values "
                "(now() - make_interval(days => %s), 'someone', 'anthropic', "
                "'claude-sonnet-5-6', %s, 1)",
                (age, request_id),
            )
    run(context)
    with psycopg.connect(database.url("migrator")) as owner:
        kept = owner.execute("select request_id from ask_in_search_use").fetchall()
    assert kept == [(ids[1],)]


def test_old_explain_details_expire_in_bounded_batches(
    context: JobContext, database: Database
) -> None:
    from metrics_book_runner.jobs.retention import run

    with context.connection.transaction():
        clock = context.connection.execute("select now()").fetchone()[0]
        with psycopg.connect(database.url("migrator")) as owner:
            run_id = owner.execute(
                "insert into run(job, trigger, git_sha, status) values "
                "('ops_explain', 'manual', %s, 'passed') returning id",
                ("a" * 40,),
            ).fetchone()[0]
            owner.execute(
                "insert into run_step(run_id,name,kind,started_at,wall_ms,"
                "status,detail) "
                "select %s, 'explain', 'ops', %s, 17, 'passed', "
                '\'{"plan":"synthetic_filter_literal",'
                '"nested":{"plan":"literal"}}\'::jsonb '
                "from generate_series(1,1001)",
                (run_id, clock - timedelta(days=30, microseconds=1)),
            )
            fresh_id = owner.execute(
                "insert into run_step(run_id,name,kind,started_at,wall_ms,"
                "status,detail) "
                "values (%s,'explain','ops',%s,19,'passed',"
                '\'{"plan":"fresh"}\') returning id',
                (run_id, clock - timedelta(days=30)),
            ).fetchone()[0]
            other_id = owner.execute(
                "insert into run_step(run_id,name,kind,started_at,wall_ms,"
                "status,detail) "
                "values (%s,'other','ops',%s,23,'passed',"
                "'{\"keep\":true}') returning id",
                (context.run_id, clock - timedelta(days=40)),
            ).fetchone()[0]
        run(context)
        assert context.connection.execute(
            "select detail from run_step where id=%s", (other_id,)
        ).fetchone() == ({"keep": True},)
        assert context.connection.execute(
            "select count(*) from run_step where run_id=%s and detail='{}'::jsonb",
            (run_id,),
        ).fetchone() == (1000,)
        detail = context.connection.execute(
            "select detail from run_step where run_id=%s and name='result' "
            "order by id desc limit 1",
            (context.run_id,),
        ).fetchone()[0]
        assert detail["result"]["items"][0]["values"]["plans_remaining"] is True
        assert context.connection.execute(
            "select count(*), min(wall_ms) from run_step where run_id=%s", (run_id,)
        ).fetchone() == (1002, 17)
        assert context.connection.execute(
            "select detail from run_step where id=%s", (fresh_id,)
        ).fetchone() == ({"plan": "fresh"},)
        run(context)
        assert context.connection.execute(
            "select count(*) from run_step where run_id=%s and detail='{}'::jsonb",
            (run_id,),
        ).fetchone() == (1001,)


def test_future_backups_are_refused_and_reported(tmp_path: Path) -> None:
    from metrics_book_runner.backup import expire_backups, resolve_backup

    now = datetime.now(UTC)
    backup_id = write_pair(tmp_path, now.replace(year=2099))
    for offset in range(7):
        write_pair(tmp_path, now - timedelta(days=40, seconds=offset))
    report = expire_backups(tmp_path, now - timedelta(days=30))
    assert report.future_rejected == 1 and report.deleted == 0
    assert len(list(tmp_path.iterdir())) == 24
    assert len(list(tmp_path.glob(f"{backup_id}.*"))) == 3
    with pytest.raises(ValueError, match="future"):
        resolve_backup(tmp_path, "latest")


def test_expiry_keeps_the_newest_seven_even_with_a_future_cutoff(
    tmp_path: Path,
) -> None:
    from metrics_book_runner.backup import expire_backups

    now = datetime.now(UTC)
    ids = [
        write_pair(tmp_path, now - timedelta(days=50 - offset)) for offset in range(10)
    ]
    report = expire_backups(tmp_path, now + timedelta(days=100))
    assert report.deleted == 3
    assert all(not list(tmp_path.glob(f"{backup_id}.*")) for backup_id in ids[:3])
    assert all(len(list(tmp_path.glob(f"{backup_id}.*"))) == 3 for backup_id in ids[3:])


def test_expiry_removes_old_crash_leftovers_and_corrupt_pairs(tmp_path: Path) -> None:
    import os

    from metrics_book_runner.backup import expire_backups

    now = datetime.now(UTC)
    old = now - timedelta(days=40)
    corrupt = write_pair(tmp_path, old)
    (tmp_path / f"{corrupt}.dump.age").write_bytes(b"corrupted_fixture")
    incomplete = write_pair(tmp_path, old)
    (tmp_path / f"{incomplete}.complete").unlink()
    (tmp_path / f".{incomplete}.dump.age").write_bytes(b"crash_ciphertext")
    for member in tmp_path.iterdir():
        os.utime(member, (old.timestamp(), old.timestamp()))
    unrelated = tmp_path / "keep-this"
    unrelated.write_text("unrelated")
    fresh = write_pair(tmp_path, now)
    report = expire_backups(tmp_path, now - timedelta(days=30))
    assert report.corrupt_deleted == report.incomplete_deleted == 1
    assert unrelated.read_text() == "unrelated"
    assert {p.name for p in tmp_path.iterdir()} == {
        "keep-this",
        f"{fresh}.dump.age",
        f"{fresh}.json",
        f"{fresh}.complete",
    }


def test_expiry_stops_safely_and_reports_unchecked_archives(tmp_path: Path) -> None:
    from metrics_book_runner.backup import expire_backups

    now = datetime.now(UTC)
    ids = [
        write_pair(tmp_path, now - timedelta(days=50 - offset)) for offset in range(10)
    ]
    report = expire_backups(tmp_path, now - timedelta(days=30), max_archives=1)
    assert report.deleted == 0
    assert report.unchecked == 9
    assert len(report.unchecked_ids) == 9
    assert len(list(tmp_path.iterdir())) == 30
    report = expire_backups(tmp_path, now - timedelta(days=30), timeout_seconds=0)
    assert report.deadline_reached and not report.scan_complete
    assert report.unchecked is None
    assert all((tmp_path / f"{backup_id}.complete").exists() for backup_id in ids)


def test_expiry_interrupts_hashing_a_large_regular_archive(tmp_path: Path) -> None:
    import os
    import time

    from metrics_book_runner.backup import (
        MAX_ARCHIVE_BYTES,
        _resolve,
        expire_backups,
        open_directory,
    )

    now = datetime.now(UTC)
    backup_id = write_pair(tmp_path, now - timedelta(days=40))
    ciphertext = tmp_path / f"{backup_id}.dump.age"
    with ciphertext.open("r+b") as stream:
        stream.truncate(MAX_ARCHIVE_BYTES)
    sidecar = tmp_path / f"{backup_id}.json"
    metadata = json.loads(sidecar.read_text())
    metadata["bytes"] = MAX_ARCHIVE_BYTES
    sidecar.write_text(json.dumps(metadata))
    directory = open_directory(tmp_path)
    try:
        with pytest.raises(TimeoutError):
            _resolve(tmp_path, directory, backup_id, deadline=time.monotonic() + 0.01)
    finally:
        os.close(directory)
    report = expire_backups(tmp_path, now - timedelta(days=30), timeout_seconds=0.05)
    assert report.deadline_reached and report.unchecked != 0
    assert report.deleted == 0 and ciphertext.exists()


def test_deep_json_is_invalid_and_reported(tmp_path: Path) -> None:
    from metrics_book_runner.backup import expire_backups, resolve_backup

    backup_id = write_pair(tmp_path, datetime.now(UTC) - timedelta(days=1))
    (tmp_path / f"{backup_id}.json").write_text("[" * 60000)
    with pytest.raises(ValueError, match="invalid"):
        resolve_backup(tmp_path, "latest")
    assert expire_backups(tmp_path, datetime.now(UTC)).corrupt_found == 1


def test_corrupt_old_names_expire_despite_future_mtime(tmp_path: Path) -> None:
    import os

    from metrics_book_runner.backup import expire_backups

    now = datetime.now(UTC)
    backup_id = write_pair(tmp_path, now - timedelta(days=40))
    (tmp_path / f"{backup_id}.json").write_text("[")
    for path in tmp_path.iterdir():
        os.utime(path, (now.timestamp() + 86400, now.timestamp() + 86400))
    report = expire_backups(tmp_path, now - timedelta(days=30))
    assert report.corrupt_found == report.corrupt_deleted == 1
    assert list(tmp_path.iterdir()) == []


def test_read_error_is_unchecked_and_never_deleted(tmp_path: Path) -> None:
    import subprocess
    import sys

    backup_id = write_pair(tmp_path, datetime.now(UTC) - timedelta(days=40))
    script = """
import errno, sys
from pathlib import Path
from datetime import UTC, datetime
from metrics_book_runner.backup import expire_backups

def fail_read(event, args):
    if event == "open" and str(args[0]).endswith(".json"):
        raise OSError(errno.EIO, "synthetic read error")
sys.addaudithook(fail_read)
report = expire_backups(Path(sys.argv[1]), datetime.now(UTC))
assert report.unchecked == 1 and report.corrupt_deleted == 0, report
"""
    subprocess.run([sys.executable, "-c", script, str(tmp_path)], check=True)
    assert len(list(tmp_path.glob(f"{backup_id}.*"))) == 3


@pytest.mark.parametrize("wall_bound", [False, True])
def test_five_nights_of_bounded_expiry_make_progress(
    tmp_path: Path, wall_bound: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    from types import SimpleNamespace

    from metrics_book_runner import backup

    now = datetime.now(UTC)
    ids = [
        write_pair(tmp_path, now - timedelta(days=40, seconds=offset))
        for offset in range(45)
    ]
    verified = 0

    def counted_sha256() -> object:
        nonlocal verified
        verified += 1
        return hashlib.sha256()

    monkeypatch.setattr(backup, "hashlib", SimpleNamespace(sha256=counted_sha256))
    if wall_bound:
        # Each real ciphertext validation costs one clock unit. Hashing older
        # archives again would exhaust the budget before the first night's end.
        monkeypatch.setattr(
            backup, "time", SimpleNamespace(monotonic=lambda: float(verified))
        )
    for night in range(5):
        verified = 0
        report = backup.expire_backups(
            tmp_path,
            now - timedelta(days=30),
            max_archives=18,
            timeout_seconds=18 if wall_bound else 30,
        )
        assert report.deleted == (38 if night == 0 else 0), report
        assert not report.validation_incomplete
        assert not report.deadline_reached
        assert verified == 7
    assert len(list(tmp_path.glob("*.complete"))) == 7
    assert all((tmp_path / f"{backup_id}.complete").exists() for backup_id in ids[:7])
    assert all(
        not (tmp_path / f"{backup_id}.complete").exists() for backup_id in ids[7:]
    )


@pytest.mark.parametrize("junk", [False, True])
def test_planting_many_names_cannot_make_expiry_pass_without_progress(
    tmp_path: Path,
    junk: bool,
) -> None:
    from metrics_book_runner.backup import expire_backups

    now = datetime.now(UTC)
    ids = [
        write_pair(tmp_path, now - timedelta(days=40, seconds=offset))
        for offset in range(8)
    ]
    for index in range(10050 if junk else 1030):
        name = (
            f"junk-{index}"
            if junk
            else (
                (now - timedelta(days=50, seconds=index)).strftime("%Y%m%dT%H%M%SZ-")
                + str(uuid4())
                + ".json"
            )
        )
        (tmp_path / name).touch()
    report = expire_backups(tmp_path, now - timedelta(days=30))
    assert report.deleted >= 1 or report.validation_incomplete, report
    assert report.validation_incomplete or any(
        not (tmp_path / f"{backup_id}.complete").exists() for backup_id in ids
    ), report


def test_expiry_keeps_the_newest_when_uuid_order_disagrees_with_subsecond_time(
    tmp_path: Path,
) -> None:
    from metrics_book_runner.backup import expire_backups

    now = datetime.now(UTC)
    anchor = (now - timedelta(days=40)).replace(microsecond=0)
    ids = [
        write_pair(
            tmp_path,
            anchor.replace(microsecond=index),
            f"{9 - index:08x}-0000-0000-0000-000000000000",
        )
        for index in range(10)
    ]
    expire_backups(tmp_path, now - timedelta(days=30))
    assert all((tmp_path / f"{backup_id}.complete").exists() for backup_id in ids[3:])


def test_expiry_budget_scales_with_seven_large_archives(tmp_path: Path) -> None:
    from metrics_book_runner.backup import expiry_timeout_seconds

    now = datetime.now(UTC)
    for offset in range(8):
        backup_id = write_pair(tmp_path, now - timedelta(days=40, seconds=offset))
        with (tmp_path / f"{backup_id}.dump.age").open("r+b") as stream:
            stream.truncate(860 * 1024**2)
    assert expiry_timeout_seconds(tmp_path) >= 30 + 7 * 860 / 16
    assert expiry_timeout_seconds(tmp_path) <= 30 + 7 * 860 / 16 + 1
