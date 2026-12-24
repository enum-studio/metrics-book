"""A deployment that sets CONNECTION_ORIGINS sends there and nowhere else. The
sender reads it from its own environment, and admits one origin for an operation."""

from dataclasses import replace
from pathlib import Path

import pytest
from action_lane_security_test import delivered, operation_project, redeclare
from connection_sign_in_security_test import (
    CREDENTIALS,
    ID,
    SECRET,
    Service,
    send,
    service,
    tls,
    token_answer,
)

from metrics_book.project import ProjectError
from metrics_book.project.connection_operations import load_connection_operation
from metrics_book_runner import sync_sender

__all__ = ["service", "tls"]

VARIABLE = "CONNECTION_ORIGINS"
# The files name a host that nothing here serves; the deployment names one that does.
FILE = "https://crm.example.com"
DEPLOYED = "https://public.test"


def project(root: Path, token_url: str) -> Path:
    root = operation_project(root / "project")
    settings = {"url": token_url, "client_id": ID, "client_secret": SECRET}
    redeclare(
        root,
        origin=FILE,
        secret_names=[ID, SECRET],
        auth={"client_credentials": settings},
    )
    return root


@pytest.mark.parametrize(
    "token_url,token_host",
    [
        (f"{FILE}/oauth/token", "public.test"),
        ("https://login.test/oauth/token", "login.test"),
    ],
)
def test_a_send_and_its_token_go_to_the_deployments_origin(
    tmp_path: Path,
    service: Service,
    monkeypatch: pytest.MonkeyPatch,
    token_url: str,
    token_host: str,
) -> None:
    root = project(tmp_path, token_url)
    service.answers["public.test"] = token_answer()
    monkeypatch.setenv(VARIABLE, f"crm={DEPLOYED}")
    assert send(root, CREDENTIALS).reason == "ok"
    assert [each[0] for each in service.requests] == [token_host, "public.test"]
    assert [host for host, _ in service.dialled] == [token_host, "public.test"]


@pytest.mark.parametrize("value", ["", f"crm={DEPLOYED}"])
def test_the_sender_admits_one_origin_and_no_third(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    root = operation_project(tmp_path / "project")
    redeclare(root, origin=FILE)
    monkeypatch.setenv(VARIABLE, value)
    operation = load_connection_operation(root, "crm", "create_task")
    used = DEPLOYED if value else FILE
    sync_sender.SyncSender(operation, used)
    for other in (FILE if value else DEPLOYED, "https://third.example.com"):
        with pytest.raises(ValueError, match="refused"):
            sync_sender.SyncSender(operation, other)
        # Nor a descriptor that was made to name it.
        with pytest.raises(ValueError, match="refused"):
            sync_sender.SyncSender(replace(operation, origin=other), other)


def test_a_bad_value_makes_no_sender_for_the_files_origin(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = operation_project(tmp_path / "project")
    monkeypatch.delenv(VARIABLE, raising=False)
    operation = load_connection_operation(root, "crm", "create_task")
    monkeypatch.setenv(VARIABLE, "crm=http://public.test")
    with pytest.raises(ProjectError):
        sync_sender.SyncSender(operation, operation.origin)


@pytest.mark.parametrize(
    "value,outcome,dialled",
    [
        (f"crm={DEPLOYED}", ("done", None), ["login.test", "public.test"]),
        ("crm=http://public.test", ("failed", "connection_changed"), []),
    ],
)
def test_a_queued_send_leaves_for_the_deployment_or_not_at_all(
    tmp_path: Path,
    database,
    service: Service,
    monkeypatch: pytest.MonkeyPatch,
    value: str,
    outcome: tuple[str, str | None],
    dialled: list[str],
) -> None:
    root = project(tmp_path, "https://login.test/oauth/token")
    files = load_connection_operation(root, "crm", "create_task", {})
    # Queued where nothing is set, so bound to the file's digest, and taken where the
    # variable is. delivered() reads the digest for its queue, which a bad value
    # would refuse, so it is handed the file's.
    monkeypatch.setattr(
        "action_lane_security_test.load_connection_operation", lambda *_: files
    )
    monkeypatch.setenv(VARIABLE, value)
    assert delivered(database, root, CREDENTIALS) == outcome
    assert [host for host, _ in service.dialled] == dialled
