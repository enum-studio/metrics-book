import hashlib
import json
import os
import secrets
import stat
import subprocess
import sys
import time

import pytest

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.remote.store import (
    LoginToken,
    active_origin,
    credentials_path,
    delete_login,
    login_lock,
    read_login,
    write_login,
)


def test_missing_store_is_read_only_and_origin_is_explicit() -> None:
    assert active_origin() is None
    assert read_login("one") is None
    assert delete_login("one") is False
    assert not credentials_path().parent.exists()
    first = LoginToken(secrets.token_urlsafe(), secrets.token_urlsafe(), 1234, "read")
    second = LoginToken(secrets.token_urlsafe(), secrets.token_urlsafe(), 5678, "query")
    with login_lock("one"):
        write_login("one", first)
    inode = (credentials_path().parent / ".credentials.lock").stat().st_ino
    with login_lock("two"):
        write_login("two", second)
        assert read_login("one") == first
        assert read_login("two") == second
        assert read_login("absent") is None
        assert active_origin() == "two"
        assert delete_login("two") is True
        assert active_origin() is None
        assert read_login("one") == first
        assert delete_login("two") is False
        assert delete_login("one") is True
    assert (credentials_path().parent / ".credentials.lock").stat().st_ino == inode
    assert json.loads(credentials_path().read_bytes()) == {
        "format": 1,
        "active_origin": None,
        "logins": {},
    }


@pytest.mark.parametrize(
    "field,value",
    [
        ("access_token", 1),
        ("refresh_token", None),
        ("expires_at", True),
        ("expires_at", 1.5),
        ("scope", []),
        ("unexpected", "x"),
    ],
)
def test_login_field_types_are_strict(field: str, value: object) -> None:
    with login_lock("one"):
        write_login(
            "one", LoginToken(secrets.token_urlsafe(), secrets.token_urlsafe(), 1, "")
        )
        document = json.loads(credentials_path().read_bytes())
        document["logins"]["one"][field] = value
        credentials_path().write_text(json.dumps(document))
        with pytest.raises(RefusalError):
            read_login("one")


def test_two_processes_update_different_origins_without_lost_entries() -> None:
    script = """
import secrets, sys, time
from metrics_book.remote.store import LoginToken, login_lock, write_login
with login_lock(sys.argv[1]):
    time.sleep(0.15)
    token = LoginToken(secrets.token_urlsafe(), secrets.token_urlsafe(), 1, 'read')
    write_login(sys.argv[1], token)
"""
    processes = [
        subprocess.Popen(
            [sys.executable, "-c", script, origin],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        for origin in ("one", "two")
    ]
    try:
        for process in processes:
            _, error = process.communicate(timeout=15)
            assert process.returncode == 0, error.decode().splitlines()[-1]
    finally:
        for process in processes:
            if process.poll() is None:
                process.terminate()
                process.wait()
    assert read_login("one") is not None
    assert read_login("two") is not None
    assert active_origin() in ("one", "two")


def test_global_lock_times_out_in_ten_seconds_across_origins(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    script = """
from metrics_book.remote.store import login_lock
from metrics_book.output.refusal import RefusalError
try:
    with login_lock('two'):
        raise SystemExit(3)
except RefusalError as error:
    print(error.refusals[0].code)
"""
    with login_lock("one"):
        result = subprocess.run(
            [sys.executable, "-c", script],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
        ticks = iter([0.0, 9.999, 10.0])
        sleeps: list[float] = []
        with monkeypatch.context() as patch:
            patch.setattr(time, "monotonic", lambda: next(ticks))
            patch.setattr(time, "sleep", sleeps.append)
            with pytest.raises(RefusalError) as caught, login_lock("two"):
                pytest.fail("the held lock was acquired")
        assert caught.value.refusals[0].code == codes.AUTH_STORAGE
        assert sleeps == pytest.approx([0.001])
    assert result.returncode == 0
    assert result.stdout.strip() == codes.AUTH_STORAGE
    with login_lock("two"):
        write_login(
            "two", LoginToken(secrets.token_urlsafe(), secrets.token_urlsafe(), 1, "")
        )


@pytest.mark.parametrize("operation", ["write", "replace", "fsync", "serialize"])
def test_failed_atomic_write_preserves_old_document_and_removes_temporary_file(
    operation: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    token = LoginToken(secrets.token_urlsafe(), secrets.token_urlsafe(), 10, "read")
    with login_lock("one"):
        write_login("one", token)
        path = credentials_path()
        before = hashlib.sha256(path.read_bytes()).digest()
        original_write = os.write

        def interrupted(*arguments: object, **keywords: object) -> None:
            raise OSError("private system error")

        def partial_write(descriptor: int, data: bytes) -> int:
            original_write(descriptor, data[:5])
            raise OSError("private system error")

        with monkeypatch.context() as patch:
            if operation == "serialize":
                patch.setattr(json, "dumps", interrupted)
            else:
                patch.setattr(
                    os,
                    operation,
                    partial_write if operation == "write" else interrupted,
                )
            with pytest.raises(RefusalError):
                write_login("two", token)
        assert hashlib.sha256(path.read_bytes()).digest() == before
        assert read_login("two") is None
        assert read_login("one") == token
        assert sorted(p.name for p in path.parent.iterdir()) == [
            ".credentials.lock",
            "credentials.json",
        ]


def test_document_shape_and_access_expiry_are_preserved(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    token = LoginToken(
        secrets.token_urlsafe(), secrets.token_urlsafe(), 42, "read query"
    )
    with login_lock("one"):
        write_login("one", token)
    document = json.loads(credentials_path().read_bytes())
    assert set(document) == {"format", "active_origin", "logins"}
    assert set(document["logins"]["one"]) == {
        "access_token",
        "refresh_token",
        "expires_at",
        "scope",
    }
    original = os.fstat

    def unlinked_snapshot(descriptor: int) -> os.stat_result:
        if stat.S_ISREG(original(descriptor).st_mode):
            credentials_path().unlink(missing_ok=True)
        return original(descriptor)

    monkeypatch.setattr(os, "fstat", unlinked_snapshot)
    assert read_login("one") == token


@pytest.mark.parametrize("mask", [0o000, 0o777])
def test_restrictive_umask_keeps_the_store_and_files_private(mask: int) -> None:
    token = LoginToken(secrets.token_urlsafe(), secrets.token_urlsafe(), 10, "read")
    previous = os.umask(mask)
    try:
        with login_lock("one") as tightened:
            write_login("one", token)
            assert tightened == ()
    finally:
        os.umask(previous)
    path = credentials_path()
    assert path.parent.stat().st_mode & 0o777 == 0o700
    assert path.stat().st_mode & 0o777 == 0o600
    assert (path.parent / ".credentials.lock").stat().st_mode & 0o777 == 0o600
    assert read_login("one") == token


def test_existing_wide_store_directory_is_tightened_and_reported() -> None:
    path = credentials_path()
    path.parent.mkdir(parents=True, mode=0o700)
    path.parent.chmod(0o755)
    token = LoginToken(secrets.token_urlsafe(), secrets.token_urlsafe(), 10, "read")
    with login_lock("one") as tightened:
        assert tightened == (path.parent,)
        write_login("one", token)
    assert path.parent.stat().st_mode & 0o777 == 0o700
    assert read_login("one") == token
