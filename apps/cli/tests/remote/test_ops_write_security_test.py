import json
import os
import stat
import sys
import time
from pathlib import Path

import pytest

from metrics_book.output.refusal import RefusalError
from metrics_book.remote import store


@pytest.mark.parametrize("source", ["api_key", "key_pair"])
def test_service_credentials_refuse_ops_without_a_request(
    source: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.ops.jobs import execute_job

    origin = "http://127.0.0.1:38171"
    monkeypatch.setenv("MB_URL", origin)
    if source == "api_key":
        monkeypatch.setenv("MB_API_KEY", "mb_sk_" + "x" * 43)
    else:
        monkeypatch.setenv("MB_CLIENT_ID", "sa:agent_readonly")
        monkeypatch.setenv("MB_PRIVATE_KEY_FILE", str(tmp_path / "unread.jwk"))
    connections: list[object] = []
    active = True

    def audit(event: str, args: tuple[object, ...]) -> None:
        if active and event == "socket.connect":
            connections.append(args)

    sys.addaudithook(audit)
    try:
        with pytest.raises(RefusalError) as caught:
            execute_job("ops_disk", {}, url=origin, wait_seconds=0, dry_run=False)
    finally:
        active = False
    assert caught.value.refusals[0].code == "access.person_required", caught.value
    assert connections == []


def test_write_grant_is_private_origin_bound_and_never_changes_read_login() -> None:
    from metrics_book.remote.authentication import write_credential
    from metrics_book.remote.store import WriteToken

    origin = "https://one.example"
    with store.login_lock(origin):
        store.write_login(
            origin,
            store.LoginToken(
                "synthetic-read",
                "synthetic-refresh",
                9999999999,
                "metrics:read offline_access",
            ),
        )
    before = store.credentials_path().read_bytes()
    token = WriteToken(
        "synthetic-write", int(time.time()) + 3600, "metrics:read ops:write"
    )
    with store.login_lock(origin):
        store.write_write_token(origin, token)
    path = store.ops_write_path()
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert path.stat().st_uid == os.getuid()
    assert store.credentials_path().read_bytes() == before
    document = json.loads(path.read_bytes())
    assert set(document) == {origin}
    assert set(document[origin]) == {"access_token", "expires_at", "scope"}
    assert "refresh_token" not in document[origin]
    assert store.read_write_token("https://other.example", now=0) is None
    assert store.read_write_token(origin, now=token.expires_at) is None
    assert write_credential("https://other.example") is None
    credential = write_credential(origin)
    assert credential is not None and credential.bearer == token.access_token
    assert token.access_token not in repr(token) + repr(credential)
    with store.login_lock(origin):
        assert store.delete_write_token("https://other.example") is False
        assert store.delete_write_token(origin) is True
    assert not path.exists()
    assert store.credentials_path().read_bytes() == before


@pytest.mark.parametrize(
    "hazard",
    [
        "mode",
        "symlink",
        "hardlink",
        "oversized",
        "duplicate",
        "refresh",
        "expiry",
        "scope",
    ],
)
def test_write_grant_refuses_unsafe_files(hazard: str, tmp_path: Path) -> None:
    from metrics_book.remote.store import WriteToken

    origin = "https://one.example"
    with store.login_lock(origin):
        store.write_write_token(
            origin, WriteToken("synthetic-write", 9999999999, "metrics:read ops:write")
        )
    path = store.ops_write_path()
    if hazard == "mode":
        path.chmod(0o644)
    elif hazard == "symlink":
        outside = tmp_path / "synthetic-other"
        path.rename(outside)
        path.symlink_to(outside)
    elif hazard == "hardlink":
        os.link(path, tmp_path / "synthetic-link")
    elif hazard == "oversized":
        path.write_bytes(path.read_bytes() + b" " * (1_048_576 + 1))
    elif hazard == "duplicate":
        entry = json.dumps(json.loads(path.read_bytes())[origin])
        path.write_text(f'{{"{origin}":{entry},"{origin}":{entry}}}')
    else:
        document = json.loads(path.read_bytes())
        entry = document[origin]
        if hazard == "refresh":
            entry["refresh_token"] = "synthetic-refresh"
        elif hazard == "expiry":
            entry["expires_at"] = True
        else:
            entry["scope"] = "metrics:read offline_access"
        path.write_text(json.dumps(document))
    with pytest.raises(RefusalError) as caught:
        store.read_write_token(origin, now=0)
    assert caught.value.refusals[0].code == "auth.storage"
    assert "synthetic-write" not in str(caught.value) + repr(caught.value.refusals)
