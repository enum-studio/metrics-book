"""The jobs container's report on its own secrets holds no value, and the thread
that sends it holds one login and delays nothing (S1 and security tests 3 and 8 of
docs/specs/2026-12-15-secrets-screen.md). secret_report_container_security_test.py
runs the real container."""

import json
import socket
import subprocess
import sys
import threading
from collections.abc import Iterator, Mapping
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml
from runner_support import GIT_SHA, wait_until, write_project
from testkit.planted import planted, traces

from metrics_book.project import Project, load_project
from metrics_book.secrets import load_manifest
from metrics_book_runner import secret_report as reporter

TOKEN = "SOURCES__SHOP__TOKEN"
UNMARKED = "SOURCES__SHOP__KEY"


@pytest.fixture
def shop(tmp_path: Path) -> Project:
    root = write_project(tmp_path / "project")
    entries = yaml.safe_load((root / "secrets.yml").read_text())
    entries += [
        {**entries[0], "name": TOKEN, "hint": "last4"},
        {**entries[0], "name": UNMARKED},
    ]
    (root / "secrets.yml").write_text(yaml.safe_dump(entries))
    return load_project(root)


def environment(project: Project) -> dict[str, str]:
    names = load_manifest(project.root).applying_to(project.stack)
    return {
        **{name: planted(name) for name in names.environment_names("jobs")},
        "GIT_SHA": GIT_SHA,
    }


def assert_no_piece(environ: Mapping[str, str], text: str) -> None:
    found = [
        name
        for name, value in environ.items()
        if value and name != "GIT_SHA" and any(trace in text for trace in traces(value))
    ]
    assert found == []


def test_the_report_says_what_is_set_and_hints_only_at_marked_tokens(
    shop: Project,
) -> None:
    environ = environment(shop)
    environ["GATUS_TOKEN"] = ""
    del environ["BACKUP_DATABASE_URL"]
    report = reporter.secret_report(shop, environ)
    items = {item["name"]: item for item in json.loads(report.items)}
    manifest = load_manifest(shop.root).applying_to(shop.stack)
    assert tuple(items) == manifest.environment_names("jobs")
    missing = {"GATUS_TOKEN", "BACKUP_DATABASE_URL"}
    for name, item in items.items():
        if name in missing:
            assert item == {"name": name, "state": "missing"}
        else:
            assert set(item) == {"name", "state", "hint", "change_mark"}
            assert item["state"] == "set"
    assert {name: item["hint"] for name, item in items.items() if item.get("hint")} == {
        TOKEN: environ[TOKEN][-4:],
        "OPENAI_API_KEY": environ["OPENAI_API_KEY"][-4:],
    }
    assert report.commit == GIT_SHA
    assert report.key_mark == items["DATABASE_URL"]["change_mark"]
    assert_no_piece(environ, repr(report))


@pytest.fixture
def silent_server() -> Iterator[str]:
    """A login to a server that takes the connection and never answers."""
    with socket.create_server(("127.0.0.1", 0)) as listener:
        port = listener.getsockname()[1]
        yield f"postgresql://jobs_rw:{planted('login')}@127.0.0.1:{port}/app"


# The test ends the thread with SystemExit.
@pytest.mark.filterwarnings("ignore::pytest.PytestUnhandledThreadExceptionWarning")
def test_the_thread_holds_the_report_and_its_login_and_no_other_value(
    shop: Project,
    silent_server: str,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    waits: list[int] = []

    def stop(seconds: int) -> None:
        waits.append(seconds)
        raise SystemExit

    # The thread ends where it would wait, so none outlives the test.
    monkeypatch.setattr(reporter, "time", SimpleNamespace(sleep=stop))
    environ = {**environment(shop), "DATABASE_URL": silent_server}
    before = set(threading.enumerate())
    reporter.start_secret_report(shop, environ)
    (thread,) = set(threading.enumerate()) - before
    assert thread.daemon
    held = ""

    def sending() -> bool:
        """Reads everything the thread and the reporter's frames in it name."""
        nonlocal held
        assert thread.ident is not None
        frame = sys._current_frames().get(thread.ident)
        functions, texts = set(), [repr(vars(thread))]
        while frame is not None:
            if frame.f_code.co_filename == reporter.__file__:
                functions.add(frame.f_code.co_name)
                texts.append(repr(frame.f_locals))
            frame = frame.f_back
        held = "\n".join(texts)
        return functions == {"keep_reporting", "send"}

    wait_until(sending)
    others = {name: value for name, value in environ.items() if name != "DATABASE_URL"}
    assert silent_server in held
    assert_no_piece(others, held)
    thread.join(timeout=20)
    assert waits == [reporter.RETRY_SECONDS]
    assert capsys.readouterr().err == (
        "mbr: secrets.report_unavailable (ConnectionTimeout)\n"
    )


def test_a_report_that_cannot_be_built_is_one_line_and_starts_no_thread(
    shop: Project, capsys: pytest.CaptureFixture[str]
) -> None:
    environ = environment(shop)
    del environ["GIT_SHA"]
    before = set(threading.enumerate())
    reporter.start_secret_report(shop, environ)
    assert set(threading.enumerate()) == before
    assert capsys.readouterr().err == "mbr: secrets.report_unavailable (KeyError)\n"


def test_a_report_in_flight_does_not_delay_a_stop(
    shop: Project, silent_server: str
) -> None:
    script = (
        "import os, sys\n"
        "from pathlib import Path\n"
        "from metrics_book.project import load_project\n"
        "from metrics_book_runner.secret_report import start_secret_report\n"
        "start_secret_report(load_project(Path(sys.argv[1])), os.environ)\n"
        "print('stopping', flush=True)\n"
    )
    stopped = subprocess.run(
        [sys.executable, "-c", script, str(shop.root)],
        env={"DATABASE_URL": silent_server, "GIT_SHA": GIT_SHA},
        capture_output=True,
        text=True,
        # Less than the 30 seconds the thread would wait before its next try.
        timeout=reporter.RETRY_SECONDS - 5,
        check=False,
    )
    assert (stopped.returncode, stopped.stdout) == (0, "stopping\n"), stopped.stderr
