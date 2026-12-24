"""mb apps try --queued: what it checks before it takes a send, on which engine and
stack, and what it says. The database's part is app_local_delivery_security_test.py in
the runner."""

import base64
import json
import re
import time
from collections.abc import Sequence
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from typer.testing import CliRunner

from metrics_book.app_backends import local_delivery
from metrics_book.app_backends.local_delivery import (
    ASK,
    FINISH,
    FINISH_RECORDED,
    READ,
    SESSION,
    TAKE,
    WAITING,
)
from metrics_book.app_backends.try_operation import Exchange
from metrics_book.cli import app
from metrics_book.commands import dev
from metrics_book.dev import DevError
from metrics_book.output import codes
from metrics_book.project import FORMAT

NAME = "CONNECTION__PURCHASING__SIGNING_KEY"
PLAIN = base64.b64encode(b"synthetic-signing-key-of-32-byte").decode()
HERE = "http://purchasing.localhost:5174"
QUEUED = ("purchasing", "--queued", "--app", HERE)
CRM = {"id": "s-2", "action": "create_task", "connection": "crm", "operation": "add"}
MINE = {
    "id": "s-1",
    "action": "receive_order",
    "connection": "purchasing",
    "operation": "receive_order",
}


class Docker:
    """The local engine, with a stack whose queue holds what a test puts there."""

    def __init__(self) -> None:
        self.endpoint = "unix:///synthetic_local.sock"
        self.running = "postgres\njobs\napi\n"
        self.mark = "1\nhttp://localhost:3999"
        self.waiting: list[dict[str, str]] = []
        # What the first polls find, one each, before `waiting`.
        self.polls: list[list[dict[str, str]]] = []
        # How many polls fail first.
        self.failing = 0
        self.commands: list[tuple[str, ...]] = []
        self.environments: list[dict[str, str]] = []
        self.statements: list[str] = []

    def capture(
        self,
        argv: Sequence[str],
        cwd: Path,
        env: dict[str, str] | None = None,
        *,
        stdin: str | None = None,
        **_: object,
    ) -> str:
        if argv[:3] == ["docker", "context", "inspect"]:
            return self.endpoint
        self.commands.append(tuple(argv))
        self.environments.append(env or {})
        if argv[0] == "ps":
            return self.running
        if "jobs" in argv:
            return self.mark
        assert stdin is not None
        self.statements.append(stdin)
        if not stdin.endswith(WAITING):
            return ""
        if self.failing:
            self.failing -= 1
            raise DevError("synthetic private text")
        return json.dumps(self.polls.pop(0) if self.polls else self.waiting)


@pytest.fixture
def docker(monkeypatch: pytest.MonkeyPatch) -> Docker:
    made = Docker()
    monkeypatch.setattr(dev, "executor", made)
    for name in ("DOCKER_HOST", "DOCKER_CONTEXT"):
        monkeypatch.delenv(name, raising=False)
    return made


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, docker: Docker) -> Path:
    project = tmp_path / "project"
    project.mkdir()
    (project / "stack.yml").write_text(f"format: {FORMAT}\n")
    monkeypatch.chdir(project)
    for name in ("PUBLIC_BASE_URL", "APP_ORIGINS", NAME, "MB_DEV_NAMESPACE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("MB_DEV_PORT", "3999")
    made = CliRunner().invoke(app, ["apps", "new", "purchasing", "--json"])
    assert made.exit_code == 0, made.output
    (project / ".env.local").write_text(f"{NAME}=whsec_{PLAIN}\n")
    monkeypatch.setattr(
        dev,
        "workspace_here",
        lambda: SimpleNamespace(project=SimpleNamespace(root=project)),
    )
    monkeypatch.setattr(
        local_delivery,
        "existing_stack",
        lambda *_: SimpleNamespace(
            root=project, environment=dict, compose=lambda *arguments: arguments
        ),
    )
    return project


@pytest.fixture(autouse=True)
def nothing_is_sent(monkeypatch: pytest.MonkeyPatch) -> list[object]:
    sent: list[object] = []

    def exchange(address: object, request: object, **_: object) -> Exchange:
        sent.append((address, request))
        return Exchange("ok", 200, 1, True, b"ok")

    monkeypatch.setattr(local_delivery, "exchange", exchange)
    return sent


def run(*arguments: str, exit_code: int = 0) -> tuple[dict[str, Any], str]:
    result = CliRunner().invoke(app, ["apps", "try", *arguments, "--json"])
    assert result.exit_code == exit_code, result.output
    return json.loads(result.stdout), result.output


def refused(document: dict[str, Any]) -> tuple[str, str]:
    [refusal] = document["refusals"]
    return refusal["code"], refusal["field"]


@pytest.mark.parametrize(
    "address",
    ["https://purchasing.example.com", "http://192.0.2.1:5174", "http://127.0.0.2"],
)
def test_an_app_elsewhere_is_refused_before_the_stack_is_asked(
    root: Path, docker: Docker, address: str
) -> None:
    document, _ = run("purchasing", "--queued", "--app", address, exit_code=1)

    assert refused(document) == (codes.APPS_TRY_NOT_LOCAL, "--app")
    assert docker.commands == []


def test_a_deployed_stack_is_refused_before_the_stack_is_asked(
    root: Path, docker: Docker, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PUBLIC_BASE_URL", "https://metrics.example.com")
    document, _ = run(*QUEUED, exit_code=1)

    assert refused(document) == (codes.APPS_TRY_NOT_LOCAL, "PUBLIC_BASE_URL")
    assert docker.commands == []


def test_without_the_local_key_nothing_is_taken(root: Path, docker: Docker) -> None:
    (root / ".env.local").unlink()
    document, _ = run(*QUEUED, exit_code=1)

    assert refused(document)[0] == codes.APPS_TRY_NO_KEY
    assert docker.commands == []


@pytest.mark.parametrize(
    "endpoint", ["ssh://operator@stack.example.com", "tcp://192.0.2.1:2376"]
)
def test_a_remote_engine_is_refused(root: Path, docker: Docker, endpoint: str) -> None:
    docker.endpoint = endpoint
    document, _ = run(*QUEUED, exit_code=1)

    assert refused(document)[0] == codes.DEV_REMOTE_TARGET
    assert docker.commands == []


@pytest.mark.parametrize(
    "mark",
    [
        "\nhttp://localhost:3999",
        "0\nhttp://localhost:3999",
        "1\nhttps://metrics.example.com",
        "1\n",
    ],
)
def test_a_stack_without_the_mark_or_with_a_public_address_is_refused(
    root: Path, docker: Docker, mark: str
) -> None:
    docker.mark = mark
    document, _ = run(*QUEUED, exit_code=1)

    assert refused(document) == (codes.APPS_TRY_NOT_LOCAL, "stack")
    assert docker.statements == []


def test_a_stopped_stack_is_refused(root: Path, docker: Docker) -> None:
    docker.running = "postgres\n"
    document, _ = run(*QUEUED, exit_code=1)

    assert refused(document)[0] == codes.DEV_STACK_STOPPED
    assert docker.statements == []


def test_the_engine_that_was_checked_is_the_one_that_is_used(
    root: Path, docker: Docker
) -> None:
    run(*QUEUED)

    assert docker.environments
    for environment in docker.environments:
        assert environment["DOCKER_HOST"] == docker.endpoint
        assert environment["DOCKER_CONTEXT"] == ""


def test_a_send_to_a_connection_is_told_of_and_never_taken(
    root: Path, docker: Docker, nothing_is_sent: list[object]
) -> None:
    docker.waiting = [CRM]
    document, _ = run(*QUEUED)

    assert document["sends"] == [
        {
            "id": "s-2",
            "action": "create_task",
            "operation": "add",
            "to": "crm",
            "outcome": "left_waiting",
        }
    ]
    assert all(each.endswith(WAITING) for each in docker.statements)
    assert nothing_is_sent == []


def test_every_statement_begins_by_giving_up_the_operators_rights(
    root: Path, docker: Docker
) -> None:
    run(*QUEUED)

    first = SESSION.strip().splitlines()[0]
    assert first == "set session authorization sync_grant_consumer;"
    for text in docker.statements:
        given, _, rest = text.partition("\n")
        assert re.fullmatch(r"\\set request '[A-Za-z0-9+/=]*'", given)
        assert rest.startswith(SESSION)


def test_the_statements_call_only_what_the_deployed_sender_calls() -> None:
    called = set()
    for statement in (WAITING, ASK, READ, TAKE, FINISH, FINISH_RECORDED):
        assert "reset" not in statement
        assert "authorization" not in statement
        called |= set(re.findall(r"public\.(\w+)", statement))

    assert called == {
        "action_send_pending",
        "action_send_recover",
        "action_send_next",
        "action_send_take",
        "action_send_finish",
    }


def test_an_error_of_the_database_is_not_repeated(
    root: Path, docker: Docker, monkeypatch: pytest.MonkeyPatch
) -> None:
    capture = docker.capture

    def failing(argv: Sequence[str], *arguments: Any, **options: Any) -> str:
        if options.get("stdin") is not None:
            raise DevError("synthetic private text")
        return capture(argv, *arguments, **options)

    monkeypatch.setattr(docker, "capture", failing)
    document, output = run(*QUEUED, exit_code=1)

    assert refused(document)[0] == codes.DEV_REFUSED
    assert "synthetic private text" not in output
    assert PLAIN not in output


@pytest.mark.parametrize(
    "arguments",
    [
        ("purchasing", "--watch"),
        ("purchasing", "receive_order", "--queued"),
        ("purchasing", "--queued", "--object", "PO-1042"),
        ("purchasing", "--queued", "--field", "comment=x"),
        ("purchasing", "--queued", "--attribute", "markets=DK"),
        ("purchasing", "--queued", "--expect", "refused"),
    ],
)
def test_what_was_pressed_is_never_replaced(
    root: Path, docker: Docker, arguments: tuple[str, ...]
) -> None:
    document, _ = run(*arguments, exit_code=2)

    assert refused(document)[0] == codes.USAGE_CONFLICT
    [refusal] = document["refusals"]
    assert "--app purchasing=http://purchasing.localhost:5174" in refusal["suggestion"]
    assert docker.commands == []


def stop_after(monkeypatch: pytest.MonkeyPatch, sleeps: int) -> None:
    """Ctrl-C in the given wait."""
    waited: list[float] = []

    def stopped(seconds: float) -> None:
        waited.append(seconds)
        if len(waited) == sleeps:
            raise KeyboardInterrupt

    monkeypatch.setattr(time, "sleep", stopped)


def watched(exit_code: int = 0) -> tuple[dict[str, Any], str]:
    """The one line a watch printed, and what it said beside it."""
    result = CliRunner().invoke(app, ["apps", "try", *QUEUED, "--watch", "--json"])
    assert result.exit_code == exit_code, result.output
    [line] = result.stdout.splitlines()
    return json.loads(line), result.stderr


def test_watch_prints_a_line_a_send_and_ends_well_when_stopped(
    root: Path, docker: Docker, monkeypatch: pytest.MonkeyPatch
) -> None:
    docker.waiting = [CRM]
    stop_after(monkeypatch, 2)
    document, _ = watched()

    assert document["ok"] is True
    [send] = document["sends"]
    assert send["outcome"] == "left_waiting"


def test_a_watched_send_that_is_not_done_carries_its_refusal(
    root: Path, docker: Docker, monkeypatch: pytest.MonkeyPatch
) -> None:
    # It waits, the database does not let it go, and then it waits no more.
    docker.polls = [[MINE], []]
    stop_after(monkeypatch, 1)
    document, _ = watched()

    assert document["ok"] is False
    assert refused(document) == (codes.APPS_TRY_UNEXPECTED, "s-1")
    assert document["sends"][0]["outcome"] == "not_sent"


def test_a_failed_send_is_told_by_its_line_without_json(
    root: Path, docker: Docker
) -> None:
    docker.polls = [[MINE], []]
    result = CliRunner().invoke(app, ["apps", "try", *QUEUED])

    assert result.exit_code == 1, result.output
    assert "s-1  receive_order: ended without being sent" in result.stderr


def test_a_watch_bears_a_few_failed_polls(
    root: Path, docker: Docker, monkeypatch: pytest.MonkeyPatch
) -> None:
    docker.waiting = [CRM]
    docker.failing = 3
    stop_after(monkeypatch, 4)
    document, said = watched()

    assert document["sends"][0]["outcome"] == "left_waiting"
    assert said.count("Asking again") == 3
    assert "synthetic private text" not in said


def test_a_watch_gives_up_after_several_failed_polls_in_one_line(
    root: Path, docker: Docker, monkeypatch: pytest.MonkeyPatch
) -> None:
    docker.failing = 100
    monkeypatch.setattr(time, "sleep", lambda _: None)
    document, _ = watched(exit_code=1)

    assert refused(document) == (codes.DEV_REFUSED, "stack")
    assert docker.failing == 96
    assert all(each.endswith(WAITING) for each in docker.statements)


def test_the_printed_watch_names_where_a_new_app_runs(root: Path) -> None:
    made = CliRunner().invoke(app, ["apps", "new", "stock_count", "--json"])

    assert "--app stock_count=http://stock-count.localhost:5174" in made.stdout
