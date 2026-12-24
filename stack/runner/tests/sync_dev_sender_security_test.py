"""A development stack with actions and no sender login starts with no sender.
Every other stack is held to the startup checks, as before."""

from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from metrics_book_runner import sync_startup
from metrics_book_runner.sync_preview import SyncRefusedError

LOCAL = "http://localhost:3999"
MARKED = {"MB_DEV_STACK": "1"}
DEVELOPMENT = {**MARKED, "PUBLIC_BASE_URL": LOCAL}


@pytest.fixture
def project(monkeypatch: pytest.MonkeyPatch) -> Any:
    for name in (
        "MB_DEV_STACK",
        "PUBLIC_BASE_URL",
        "SYNC_GRANT_DATABASE_URL",
        "MB_SYNC_ENABLED",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(sync_startup, "has_connection_actions", lambda _: True)
    monkeypatch.setattr(sync_startup, "lane_environment", lambda *_: {})
    return SimpleNamespace(
        root=Path("/"), syncs=(), stack=SimpleNamespace(notifications={})
    )


def test_a_development_stack_without_the_login_starts_no_sender(
    project: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("MB_DEV_STACK", "1")
    monkeypatch.setenv("PUBLIC_BASE_URL", LOCAL)

    assert sync_startup.sync_worker_command(project) is None


@pytest.mark.parametrize(
    ("environment", "syncs", "notifications"),
    [
        # A deployed stack behind a tunnel has a loopback address and no mark.
        ({"PUBLIC_BASE_URL": LOCAL}, (), {}),
        ({**MARKED, "PUBLIC_BASE_URL": "https://metrics.example.com"}, (), {}),
        (MARKED, (), {}),
        ({**DEVELOPMENT, "SYNC_GRANT_DATABASE_URL": "x"}, (), {}),
        (DEVELOPMENT, (SimpleNamespace(),), {}),
        (DEVELOPMENT, (), {"email": True}),
    ],
)
def test_every_other_stack_is_still_checked(
    project: Any,
    monkeypatch: pytest.MonkeyPatch,
    environment: dict[str, str],
    syncs: tuple[object, ...],
    notifications: dict[str, bool],
) -> None:
    for name, value in environment.items():
        monkeypatch.setenv(name, value)
    project.syncs = syncs
    project.stack.notifications = notifications

    with pytest.raises(SyncRefusedError):
        sync_startup.sync_worker_command(project)
