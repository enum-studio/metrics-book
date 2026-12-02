from pathlib import Path

import pytest
from remote_support import ApiStub


@pytest.fixture(autouse=True)
def isolated_remote_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    for name in ("MB_URL", "MB_API_KEY", "MB_CLIENT_ID", "MB_PRIVATE_KEY_FILE"):
        monkeypatch.delenv(name, raising=False)


@pytest.fixture
def api(monkeypatch: pytest.MonkeyPatch) -> ApiStub:
    import secrets

    from metrics_book.remote.contracts import WireReply
    from metrics_book.remote.store import LoginToken, write_login
    from metrics_book.remote.transport import Transport

    stub = ApiStub()
    write_login(
        stub.origin,
        LoginToken(
            secrets.token_urlsafe(32),
            secrets.token_urlsafe(32),
            4_000_000_000,
            "metrics:read",
        ),
    )

    def request(
        self: Transport,
        method: str,
        path: str,
        *,
        parameters: dict[str, str] | None = None,
        json_body: object = None,
        **_ignored: object,
    ) -> WireReply:
        query = "&".join(f"{key}={value}" for key, value in (parameters or {}).items())
        stub.calls.append((method, f"{path}?{query}" if query else path, json_body))
        status, data = stub.routes[(method, path)]
        return WireReply(status, data, "req-1", None)

    monkeypatch.setattr(Transport, "request", request)
    return stub
