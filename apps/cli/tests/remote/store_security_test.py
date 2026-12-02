import os
import secrets
import stat
from pathlib import Path

import pytest

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.output.result import Result
from metrics_book.remote.store import (
    LoginToken,
    active_origin,
    credentials_path,
    delete_login,
    login_lock,
    read_login,
    write_login,
)


def test_login_file_is_private_and_outside_the_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = tmp_path / "project"
    project.mkdir()
    (project / "stack.yml").touch()
    monkeypatch.chdir(project)
    monkeypatch.setenv("XDG_CONFIG_HOME", "relative/config")
    token = LoginToken(secrets.token_urlsafe(), secrets.token_urlsafe(), 100, "read")
    with login_lock("https://one.example"):
        write_login("https://one.example", token)
    path = credentials_path()
    assert path == Path.home() / ".config/mb/credentials.json"
    assert stat.S_IMODE(path.parent.stat().st_mode) == 0o700
    for private in (path, path.parent / ".credentials.lock"):
        assert stat.S_IMODE(private.stat().st_mode) == 0o600
        assert private.stat().st_uid == os.getuid()
        assert private.is_file()
    assert list(project.iterdir()) == [project / "stack.yml"]


@pytest.mark.parametrize(
    "target,mode", [("directory", 0o755), ("file", 0o644), ("lock", 0o644)]
)
def test_unsafe_modes_are_refused_before_reading(
    target: str, mode: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    with login_lock("one"):
        write_login(
            "one", LoginToken(secrets.token_urlsafe(), secrets.token_urlsafe(), 1, "")
        )
    path = credentials_path()
    selected = {
        "directory": path.parent,
        "file": path,
        "lock": path.parent / ".credentials.lock",
    }[target]
    selected.chmod(mode)

    def unread(*arguments: object) -> bytes:
        pytest.fail("unsafe file bytes were read")

    monkeypatch.setattr(os, "read", unread)
    with pytest.raises(RefusalError) as caught:
        if target == "lock":
            with login_lock("one"):
                pytest.fail("unsafe lock was acquired")
        else:
            read_login("one")
    refusal = caught.value.refusals[0]
    assert refusal.code == codes.AUTH_STORAGE
    if target == "directory":
        assert "0700" in (refusal.suggestion or "")
    else:
        assert refusal.value == f"{mode:04o}"
        assert "chmod" in (refusal.suggestion or "")


@pytest.mark.parametrize("target", ["home", "config", "directory", "file", "lock"])
def test_symlinks_are_never_followed(target: str, tmp_path: Path) -> None:
    with login_lock("one"):
        write_login(
            "one", LoginToken(secrets.token_urlsafe(), secrets.token_urlsafe(), 1, "")
        )
    path = credentials_path()
    selected = {
        "home": Path.home(),
        "config": path.parent.parent,
        "directory": path.parent,
        "file": path,
        "lock": path.parent / ".credentials.lock",
    }[target]
    moved = tmp_path / "moved"
    selected.rename(moved)
    selected.symlink_to(moved, target_is_directory=moved.is_dir())
    for operation in (
        active_origin,
        lambda: read_login("one"),
        lambda: delete_login("one"),
    ):
        if target != "lock":
            with pytest.raises(RefusalError):
                operation()
    with pytest.raises(RefusalError), login_lock("one"):
        pytest.fail("symlink lock or parent was accepted")


@pytest.mark.parametrize("marker", [".git", "stack.yml"])
def test_store_inside_project_is_refused_before_io(
    marker: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    (Path.home() / marker).touch()
    path = credentials_path()
    path.parent.mkdir(parents=True, mode=0o700)
    path.write_text('{"format":1,"active_origin":null,"logins":{}}')
    path.chmod(0o600)

    def unread(*arguments: object) -> bytes:
        pytest.fail("project credential bytes were read")

    monkeypatch.setattr(os, "read", unread)
    with pytest.raises(RefusalError):
        read_login("one")
    with pytest.raises(RefusalError), login_lock("one"):
        pytest.fail("project storage was allowed")
    assert not (path.parent / ".credentials.lock").exists()


@pytest.mark.parametrize(
    "document",
    [
        b'{"format":',
        b'{"format":2,"active_origin":null,"logins":{}}',
        b'{"format":true,"active_origin":null,"logins":{}}',
        b'{"format":1,"active_origin":3,"logins":{}}',
        b'{"format":1,"active_origin":"missing","logins":{}}',
        b'{"format":1,"active_origin":null,"logins":[]}',
        b'{"format":1,"active_origin":null,"logins":{},"extra":0}',
        b'{"format":1,"format":1,"active_origin":null,"logins":{}}',
        b"\xff",
        b"[" * 2000,
        b" " * (1_048_576 + 1),
    ],
)
def test_invalid_documents_are_refused(document: bytes) -> None:
    with login_lock("one"):
        path = credentials_path()
        path.write_bytes(document)
        path.chmod(0o600)
        with pytest.raises(RefusalError) as caught:
            read_login("one")
    assert caught.value.refusals[0].code == codes.AUTH_STORAGE


def test_token_repr_and_refusals_never_contain_credentials() -> None:
    token = LoginToken(secrets.token_urlsafe(), secrets.token_urlsafe(), 100, "read")
    with login_lock("one"):
        write_login("one", token)
        path = credentials_path()
        path.write_bytes(path.read_bytes()[:-2])
        with pytest.raises(RefusalError) as caught:
            read_login("one")
    rendered = repr(token) + str(caught.value) + repr(caught.value.refusals)
    rendered += str(Result(refusals=tuple(caught.value.refusals)).document("auth"))
    if token.access_token in rendered or token.refresh_token in rendered:
        pytest.fail("credential appeared in repr or refusal")


def test_foreign_owner_is_refused(monkeypatch: pytest.MonkeyPatch) -> None:
    with login_lock("one"):
        write_login(
            "one", LoginToken(secrets.token_urlsafe(), secrets.token_urlsafe(), 1, "")
        )
    # An unprivileged process cannot chown a file; compare real metadata to a
    # different effective caller identity instead, without reading its bytes.
    monkeypatch.setattr(os, "getuid", lambda: os.stat(credentials_path()).st_uid + 1)
    with pytest.raises(RefusalError):
        read_login("one")


@pytest.mark.parametrize("kind", ["directory", "fifo", "hardlink"])
def test_nonregular_or_linked_credentials_are_refused(
    kind: str, tmp_path: Path
) -> None:
    with login_lock("one"):
        path = credentials_path()
        if kind == "directory":
            path.mkdir(mode=0o600)
        elif kind == "fifo":
            os.mkfifo(path, 0o600)
        else:
            path.touch(mode=0o600)
            os.link(path, tmp_path / "copy")
        with pytest.raises(RefusalError):
            read_login("one")
