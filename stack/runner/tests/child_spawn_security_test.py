"""Runner modules start children only through identity's spawn functions."""

import json
import os
import sys
from collections.abc import Sequence

import pytest

from metrics_book_runner import identity

PRINT_ENVIRONMENT = "import json,os; print(json.dumps(dict(os.environ)))"


@pytest.mark.parametrize(
    "argv", ["python -c 1", [], [sys.executable, 1], (sys.executable, None)]
)
def test_malformed_argv_starts_nothing(
    argv: Sequence[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    def started(*arguments: object, **options: object) -> None:
        raise AssertionError("a child started")

    monkeypatch.setattr("subprocess.Popen", started)
    monkeypatch.setattr("subprocess.run", started)
    for spawn in (
        lambda: identity.start_child(argv, environment={}),
        lambda: identity.run_child(argv, environment={}, timeout=5),
    ):
        with pytest.raises(ValueError, match="child_argv"):
            spawn()


@pytest.mark.parametrize("maintenance", [False, True])
def test_every_child_gets_the_identity_wrapper(
    maintenance: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    wrapped: list[tuple[list[str], bool]] = []

    def child_command(argv: Sequence[str], *, maintenance: bool = False) -> list[str]:
        wrapped.append((list(argv), maintenance))
        return list(argv)

    monkeypatch.setattr(identity, "child_command", child_command)
    argv = [sys.executable, "-I", "-c", "print('ran')"]
    result = identity.run_child(
        argv, environment={"PATH": os.defpath}, timeout=30, maintenance=maintenance
    )
    process = identity.start_child(
        argv, environment={"PATH": os.defpath}, maintenance=maintenance
    )
    assert process.wait(timeout=30) == 0
    assert result.returncode == 0 and result.stdout == "ran\n"
    assert wrapped == [(argv, maintenance), (argv, maintenance)]


def test_children_receive_only_the_given_environment(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MB_SPAWN_PROBE", "parent only")
    given = {"PATH": os.defpath, "MB_GIVEN": "child"}
    result = identity.run_child(
        [sys.executable, "-I", "-c", PRINT_ENVIRONMENT], environment=given, timeout=30
    )
    process = identity.start_child(
        [sys.executable, "-I", "-c", PRINT_ENVIRONMENT],
        environment=given,
        stdout=identity.PIPE,
    )
    assert process.stdout is not None
    started = process.stdout.read()
    process.stdout.close()
    assert process.wait(timeout=30) == 0
    for seen in (json.loads(result.stdout), json.loads(started)):
        assert "MB_SPAWN_PROBE" not in seen
        assert seen["PATH"] == os.defpath and seen["MB_GIVEN"] == "child"


@pytest.mark.parametrize("new_session", [False, True])
def test_new_session_is_explicit(new_session: bool) -> None:
    process = identity.start_child(
        [sys.executable, "-I", "-c", "import os; print(os.getsid(0))"],
        environment={"PATH": os.defpath},
        stdout=identity.PIPE,
        new_session=new_session,
    )
    assert process.stdout is not None
    session = int(process.stdout.read())
    process.stdout.close()
    assert process.wait(timeout=30) == 0
    assert (session == process.pid) is new_session
    assert (session == os.getsid(0)) is not new_session


def test_timeout_raises_the_exported_exception() -> None:
    with pytest.raises(identity.ChildTimeout):
        identity.run_child(
            [sys.executable, "-I", "-c", "import time; time.sleep(30)"],
            environment={"PATH": os.defpath},
            timeout=0.5,
        )
