import json
import os
from pathlib import Path

import pytest

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.remote import JsonObject
from metrics_book.remote.key_material import (
    client_assertion,
    default_key_path,
    generate_key,
    read_private_key,
    write_private_key,
)


def test_public_half_and_repr_never_hold_private_members() -> None:
    key = generate_key()
    assert set(key.public_jwk) == {"kty", "crv", "x", "alg", "use", "kid"}
    assert isinstance(key.private_jwk["d"], str)
    assert key.private_jwk["d"] not in repr(key)
    assert "private_jwk" not in repr(key)


@pytest.mark.parametrize(
    "kind",
    [
        "relative",
        "directory",
        "missing",
        "fifo",
        "large",
        "mode",
        "other_mode",
        "symlink",
    ],
)
def test_refuse_unsafe_input(kind: str) -> None:
    path = Path.home() / "private.json"
    if kind == "relative":
        path = Path("private.json")
    elif kind == "directory":
        path.mkdir()
    elif kind == "fifo":
        os.mkfifo(path, 0o600)
    elif kind != "missing":
        write_private_key(path, generate_key())
        if kind == "large":
            path.write_bytes(b" " * (65536 + 1))
        elif kind == "mode":
            path.chmod(0o640)
        elif kind == "other_mode":
            path.chmod(0o604)
        elif kind == "symlink":
            link = path.with_name("link.json")
            link.symlink_to(path)
            path = link
    with pytest.raises(RefusalError) as caught:
        read_private_key(path)
    refusal = caught.value.refusals[0]
    assert refusal.code == codes.AUTH_KEY
    assert refusal.field == "MB_PRIVATE_KEY_FILE"
    assert refusal.rule and refusal.suggestion


@pytest.mark.parametrize(
    "change",
    [
        "alg",
        "x",
        "curve",
        "use",
        "jwks",
        "rsa",
        "hmac",
        "truncated",
        "pem",
        "duplicate",
    ],
)
def test_malformed_key_fails_without_disclosing_material(change: str) -> None:
    key = generate_key()
    jwk: JsonObject = dict(key.private_jwk)
    if change == "alg":
        jwk["alg"] = "ES256"
    elif change == "x":
        jwk["x"] = generate_key().public_jwk["x"]
    elif change == "curve":
        jwk["crv"] = "X25519"
    elif change == "use":
        jwk["use"] = "enc"
    elif change == "jwks":
        jwk = {"keys": [jwk]}
    elif change == "rsa":
        jwk["kty"] = "RSA"
    elif change == "hmac":
        jwk["kty"] = "oct"
    data = json.dumps(jwk)
    if change == "truncated":
        data = data[:-2]
    elif change == "pem":
        data = "-----BEGIN PRIVATE KEY-----\n" + data
    elif change == "duplicate":
        data = data[:-1] + ',"alg":"EdDSA"}'
    path = Path.home() / "invalid.json"
    path.write_text(data)
    path.chmod(0o600)
    with pytest.raises(RefusalError) as caught:
        read_private_key(path)
    private = key.private_jwk["d"]
    assert isinstance(private, str)
    assert private not in str(caught.value)
    assert private not in repr(caught.value.refusals)
    assert caught.value.__cause__ is None
    assert caught.value.__suppress_context__


def test_existing_output_is_never_overwritten() -> None:
    path = Path.home() / "existing.json"
    key = generate_key()
    write_private_key(path, key)
    with pytest.raises(RefusalError):
        write_private_key(path, generate_key())
    link = Path.home() / "existing-link.json"
    link.symlink_to(path)
    with pytest.raises(RefusalError):
        write_private_key(link, generate_key())
    assert link.is_symlink()
    assert read_private_key(path) == key


def test_writer_returns_tightened_key_directories() -> None:
    key = generate_key()
    path = default_key_path("https://metrics.example.com", "loader", key.kid)
    root = Path.home() / ".config" / "mb"
    keys = root / "keys"
    keys.mkdir(parents=True, mode=0o700)
    root.chmod(0o755)
    keys.chmod(0o755)
    assert write_private_key(path, key) == (root, keys)


def test_failed_key_file_write_removes_the_new_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    key = generate_key()
    path = Path.home() / "key.json"
    original_fsync = os.fsync

    def fail_file_sync(descriptor: int) -> None:
        if os.fstat(descriptor).st_mode & 0o170000 == 0o100000:
            raise OSError("Synthetic disk failure")
        original_fsync(descriptor)

    monkeypatch.setattr(os, "fsync", fail_file_sync)
    with pytest.raises(RefusalError):
        write_private_key(path, key)
    assert not path.exists()


@pytest.mark.parametrize(
    "name,kid", [("../escape", "kid"), ("loader", "../escape"), ("/absolute", "kid")]
)
def test_default_path_rejects_traversal(name: str, kid: str) -> None:
    with pytest.raises(RefusalError):
        default_key_path("https://metrics.example.com", name, kid)


def test_wrong_owner_is_refused(monkeypatch: pytest.MonkeyPatch) -> None:
    path = Path.home() / "owned.json"
    write_private_key(path, generate_key())
    monkeypatch.setattr(os, "getuid", lambda: path.stat().st_uid + 1)
    with pytest.raises(RefusalError):
        read_private_key(path)


def test_private_value_disguised_as_kid_is_refused() -> None:
    key = generate_key()
    key.private_jwk["kid"] = key.private_jwk["d"]
    with pytest.raises(RefusalError) as caught:
        client_assertion(
            key, "sa:loader", "https://metrics.example.com/token", now=1000
        )
    private = key.private_jwk["d"]
    assert isinstance(private, str)
    assert private not in repr(caught.value.refusals)
