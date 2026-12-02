import json
import os
import time
from pathlib import Path

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.output.refusal import RefusalError
from metrics_book.remote import store
from metrics_book.remote.authentication import access_credential

ORIGIN = "https://metrics.example.com"


def test_access_grant_is_separate_private_and_never_refreshes_read_login() -> None:
    with store.login_lock(ORIGIN):
        store.write_login(
            ORIGIN, store.LoginToken("read", "refresh", 1, "metrics:read")
        )
        store.write_write_token(
            ORIGIN, store.WriteToken("ops", 9999999999, "metrics:read ops:write")
        )
        store.write_write_token(
            ORIGIN,
            store.WriteToken("access", 9999999999, "metrics:read access:write"),
            scope="access:write",
        )
    before = store.credentials_path().read_bytes()
    path = store.write_token_path("access:write")
    assert path.name == "access-write.json"
    assert path.stat().st_mode & 0o777 == 0o600
    assert set(json.loads(path.read_bytes())[ORIGIN]) == {
        "access_token",
        "expires_at",
        "scope",
    }
    credential = access_credential(ORIGIN)
    assert credential.bearer == "access"
    assert store.credentials_path().read_bytes() == before
    assert store.read_write_token(ORIGIN, now=0).access_token == "ops"
    with pytest.raises(RefusalError) as caught:
        access_credential("https://other.example.com")
    assert caught.value.refusals[0].code == "access.scope_required"
    assert "--url https://other.example.com" in caught.value.refusals[0].suggestion


@pytest.mark.parametrize("offset", [None, 20], ids=["expired", "within_skew"])
def test_expired_access_grant_cannot_fall_back_to_ops_or_read(
    offset: int | None,
) -> None:
    expiry = 0 if offset is None else int(time.time()) + offset
    with store.login_lock(ORIGIN):
        store.write_write_token(
            ORIGIN,
            store.WriteToken("access", expiry, "metrics:read access:write"),
            scope="access:write",
        )
        store.write_write_token(
            ORIGIN, store.WriteToken("ops", 9999999999, "metrics:read ops:write")
        )
    with pytest.raises(RefusalError) as caught:
        access_credential(ORIGIN)
    refusal = caught.value.refusals[0]
    assert refusal.code == "access.scope_required"
    assert refusal.field == "scope"
    assert refusal.suggestion == f"mb login --scopes access:write --url {ORIGIN}"


@pytest.mark.parametrize("hazard", ["mode", "symlink", "hardlink", "scope", "refresh"])
def test_access_store_keeps_existing_file_defenses(hazard: str, tmp_path: Path) -> None:
    with store.login_lock(ORIGIN):
        store.write_write_token(
            ORIGIN,
            store.WriteToken(
                "synthetic-access", 9999999999, "metrics:read access:write"
            ),
            scope="access:write",
        )
    path = store.write_token_path("access:write")
    if hazard == "mode":
        path.chmod(0o644)
    elif hazard == "symlink":
        outside = tmp_path / "outside"
        path.rename(outside)
        path.symlink_to(outside)
    elif hazard == "hardlink":
        os.link(path, tmp_path / "outside")
    else:
        document = json.loads(path.read_bytes())
        document[ORIGIN]["scope" if hazard == "scope" else "refresh_token"] = (
            "ops:write"
        )
        path.write_text(json.dumps(document))
    with pytest.raises(RefusalError) as caught:
        access_credential(ORIGIN)
    assert caught.value.refusals[0].code == "auth.storage"
    assert caught.value.refusals[0].field == "access-write.json"
    assert "synthetic-access" not in str(caught.value)


def test_access_login_dry_run_and_logout_preserve_other_origins() -> None:
    with store.login_lock(ORIGIN):
        store.write_login(
            ORIGIN, store.LoginToken("read", "refresh", 1, "metrics:read")
        )
    before = store.credentials_path().read_bytes()
    result = CliRunner().invoke(
        app,
        ["login", "--scopes", "access:write", "--url", ORIGIN, "--dry-run", "--json"],
    )
    assert result.exit_code == 0, result.stdout
    assert "access-write.json" in result.stdout
    assert store.credentials_path().read_bytes() == before
    assert not store.write_token_path("access:write").exists()
    for origin in (ORIGIN, "https://other.example.com"):
        with store.login_lock(origin):
            store.write_write_token(
                origin,
                store.WriteToken("access", 9999999999, "metrics:read access:write"),
                scope="access:write",
            )
    result = CliRunner().invoke(app, ["logout", "--url", ORIGIN, "--json"])
    assert result.exit_code == 0, result.stdout
    assert store.read_write_token(ORIGIN, now=0, scope="access:write") is None
    assert store.read_write_token(
        "https://other.example.com", now=0, scope="access:write"
    )
