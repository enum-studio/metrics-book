"""A deployment that sets CONNECTION_ORIGINS sends there and nowhere else. The
sender reads it from its own environment, and admits one origin for an operation."""

from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml
from action_lane_security_test import (
    declare_action,
    delivered,
    operation_project,
    redeclare,
)
from connection_sign_in_security_test import (
    CREDENTIALS,
    ID,
    REFRESH,
    SECRET,
    Handler,
    Service,
    pem,
    send,
    service,
    tls,
    token_answer,
)
from cryptography.hazmat.primitives.asymmetric import ec

from metrics_book.project import ProjectError
from metrics_book.project.action_kinds import load_declared_action
from metrics_book.project.action_sends import bind
from metrics_book.project.action_tests import handler_process
from metrics_book.project.connection_operations import load_connection_operation
from metrics_book_runner import sync_sender
from metrics_book_runner.handler_lane import deliver_handler
from metrics_book_runner.sync_worker import report_connection_origins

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


BOTH = f"crm={DEPLOYED}"
ELSEWHERE = "crm=https://other.example.com"


@pytest.mark.parametrize(
    "queued,taken,outcome,dialled",
    [
        (BOTH, BOTH, ("done", None), ["login.test", "public.test"]),
        # The api alone holds the variable, the lane alone does, both hold different
        # ones, the value changed while the send waited, or cannot be read.
        (BOTH, "", ("failed", "connection_changed"), []),
        ("", BOTH, ("failed", "connection_changed"), []),
        (ELSEWHERE, BOTH, ("failed", "connection_changed"), []),
        (BOTH, "crm=http://public.test", ("failed", "connection_changed"), []),
    ],
)
def test_a_queued_send_leaves_where_it_was_queued_for_or_not_at_all(
    tmp_path: Path,
    database,
    service: Service,
    monkeypatch: pytest.MonkeyPatch,
    queued: str,
    taken: str,
    outcome: tuple[str, str | None],
    dialled: list[str],
) -> None:
    root = project(tmp_path, "https://login.test/oauth/token")
    monkeypatch.setenv(VARIABLE, queued)
    bound = bind(root, "create_task", "crm", "create_task").digest
    monkeypatch.setattr(
        "action_lane_security_test.load_connection_operation",
        lambda *_: SimpleNamespace(digest=bound),
    )
    monkeypatch.setenv(VARIABLE, taken)
    assert delivered(database, root, CREDENTIALS) == outcome
    assert [host for host, _ in service.dialled] == dialled


@pytest.mark.parametrize("grant", ["jwt", "refresh_token"])
def test_a_token_address_of_every_grant_moves(
    tmp_path: Path, service: Service, monkeypatch: pytest.MonkeyPatch, grant: str
) -> None:
    url = f"{FILE}/oauth/token"
    if grant == "jwt":
        key = ec.generate_private_key(ec.SECP256R1())
        settings = {
            "algorithm": "ES256",
            "key": SECRET,
            "issuer": "app-1",
            "exchange": {"url": url, "grant": "bearer", "token": "access_token"},
        }
        names, secrets = [SECRET], {SECRET: pem(key)}
    else:
        settings = {
            "url": url,
            "client_id": ID,
            "client_secret": SECRET,
            "refresh_token": REFRESH,
            "changes": False,
        }
        names = [ID, SECRET, REFRESH]
        secrets = {**CREDENTIALS, REFRESH: "synthetic-refresh"}
    root = operation_project(tmp_path / "project")
    redeclare(root, origin=FILE, secret_names=names, auth={grant: settings})
    service.answers["public.test"] = token_answer()
    monkeypatch.setenv(VARIABLE, BOTH)
    assert send(root, secrets).reason == "ok"
    assert [(each[0], each[1]) for each in service.requests] == [
        ("public.test", "/oauth/token"),
        ("public.test", "/tasks/one"),
    ]


def two_connections(root: Path) -> Path:
    """A handler that reads crm twice and writes to books, both behind files that
    name hosts nothing here serves."""
    root = project(root, f"{FILE}/oauth/token")
    redeclare(
        root,
        allow=[{"operation": "find", "method": "GET", "path": "/tasks"}],
    )
    books = {
        "kind": "http",
        "origin": "https://books.example.com",
        "secret_names": ["CONNECTION__BOOKS__TOKEN"],
        "allow": [{"operation": "add", "method": "POST", "path": "/items"}],
    }
    (root / "connections/books.yml").write_text(yaml.safe_dump(books))
    entries = yaml.safe_load((root / "secrets.yml").read_text())
    entries.append({**entries[-1], "name": "CONNECTION__BOOKS__TOKEN"})
    (root / "secrets.yml").write_text(yaml.safe_dump(entries))
    (root / "handlers").mkdir()
    (root / "handlers/create_task.py").write_text(
        "def run(action, call):\n"
        "    call('crm.find')\n"
        "    call('crm.find')\n"
        "    call('books.add', json={})\n"
        "    return action.done()\n"
    )
    declare_action(
        root,
        target={"connections": ["crm", "books"], "handler": "create_task"},
        does="update",
        uses=["crm.find", "books.add"],
    )
    return root


MOVED = f"crm={DEPLOYED},books=https://login.test"


def test_a_handler_calls_every_connection_at_the_origin_in_use_also_after_a_401(
    tmp_path: Path, service: Service, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = two_connections(tmp_path)
    token = token_answer()
    ok = (200, {}, b"{}")
    # The second read is refused with a kept token, so it is made once more.
    script = {"public.test": [token, ok, (401, {}, b"{}"), token, ok]}
    script["login.test"] = [ok]

    def respond(self: Handler) -> None:
        length = int(self.headers.get("Content-Length", "0"))
        host = self.headers["Host"]
        self.server.requests.append(
            (host, self.path, dict(self.headers), self.rfile.read(length))
        )
        status, _, body = script[host].pop(0)
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    for method in ("GET", "POST"):
        monkeypatch.setattr(Handler, f"do_{method}", respond, raising=False)
    monkeypatch.setenv(VARIABLE, MOVED)
    with handler_process() as channel:
        ending = deliver_handler(
            channel,
            load_declared_action(root, "create_task"),
            send_id="send-1",
            action={
                "id": "send-1",
                "entity_key": "entity",
                "fields": {"note": "one"},
                "row": {},
                "person": {"id": "ida", "email": None, "roles": []},
                "state": {},
                "chain_id": "send-1",
            },
            credentials={**CREDENTIALS, "CONNECTION__BOOKS__TOKEN": "synthetic"},
            stepped=lambda *_: None,
            waited=lambda *_: False,
        )
    assert (ending.status, ending.reason) == ("done", None), ending
    assert [(each[0], each[1]) for each in service.requests] == [
        ("public.test", "/oauth/token"),
        ("public.test", "/tasks"),
        ("public.test", "/tasks"),
        ("public.test", "/oauth/token"),
        ("public.test", "/tasks"),
        ("login.test", "/items"),
    ]
    assert {host for host, _ in service.dialled} == {"public.test", "login.test"}


def test_a_handlers_send_is_bound_to_the_origins_and_to_nothing_on_a_bad_value(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = two_connections(tmp_path)

    def digest(value: str) -> str | None:
        monkeypatch.setenv(VARIABLE, value)
        return bind(root, "create_task", "crm", "create_task").digest

    files = digest("")
    assert files == load_declared_action(root, "create_task").digest
    assert digest(MOVED) not in (None, files)
    # Partial, unreadable, or naming a connection the project does not have.
    for bad in (BOTH, f"{MOVED},x", f"{MOVED},billing={DEPLOYED}"):
        assert digest(bad) is None, bad


@pytest.mark.parametrize(
    "value,said",
    [
        ("", ""),
        (BOTH, ""),
        ("billing=https://a.example.com", "names a connection that"),
        ("crm=https://login.test", "crm: connection_token_url"),
    ],
)
def test_the_lane_says_at_its_start_why_nothing_would_leave(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    value: str,
    said: str,
) -> None:
    root = project(tmp_path, "https://login.test/tasks/token")
    redeclare(
        root,
        allow=[{"operation": "create_task", "method": "POST", "path": "/tasks/{note}"}],
    )
    monkeypatch.setenv(VARIABLE, value)
    report_connection_origins(root)
    written = capsys.readouterr().err
    assert (said in written) if said else written == ""
    assert "https://" not in written
