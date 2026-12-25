"""The open demo with its Orders app is built and started as a release deploys it.

Each half had tests of its own, and 0.6.0 went out with a demo that could not be
built with the app, and whose sender would not have started. This runs the script of
stack/dev/demo.sh itself, up to the sample data, which no part of either needs.
"""

import contextlib
import importlib.util
import json
import os
import shutil
import tempfile
from collections.abc import Iterator
from pathlib import Path
from types import ModuleType

import pytest
from e2e_support import (
    CORE_ROOT,
    MB,
    docker_builds,
    e2e_name,
    run,
    stack_port,
    tear_down,
)

APP = "app_starter"
ORIGIN = "https://demo.example.com"
APP_ORIGIN = "https://orders.example.com"
VERSION = "0.0.0"


def script() -> ModuleType:
    path = CORE_ROOT / "stack/dev/demo_stack.py"
    spec = importlib.util.spec_from_file_location("demo_stack", path)
    assert spec is not None and spec.loader is not None
    demo_stack = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(demo_stack)
    return demo_stack


def remove_images(project: Path) -> None:
    if not (project / ".git").is_dir():
        return
    commit = run(["git", "rev-parse", "HEAD"], cwd=project).strip()
    for service in ("anfra", "api", "cerbos", "jobs"):
        # One that the build did not reach is not there to remove.
        with contextlib.suppress(Exception):
            run(["docker", "image", "rm", f"metrics_book_demo-{service}:{commit}"])


@pytest.fixture
def folder(docker_engine: None) -> Iterator[Path]:
    """What demo.sh try makes for a commit: its settings, the core and an mb."""
    # Outside this checkout, as on a host: inside it mb init makes no repository of
    # its own, and the demo's commit would be one of the checkout's.
    root = Path(tempfile.mkdtemp(prefix=e2e_name("test_demo_with_app") + "_")).resolve()
    assert not root.is_relative_to(CORE_ROOT)
    project = root / "project"
    try:
        (root / "stack.env").write_text(
            f"version={VERSION}\ncommit={'0' * 40}\napp_origin={APP_ORIGIN}\n"
        )
        (root / "core").symlink_to(CORE_ROOT)
        (root / "venv/bin").mkdir(parents=True)
        (root / "venv/bin/mb").symlink_to(MB)
        yield root
    finally:
        os.chdir(CORE_ROOT)
        # Each step runs whether or not the one before it worked.
        try:
            if (project / "stack.yml").is_file():
                tear_down(project)
        finally:
            try:
                remove_images(project)
            finally:
                shutil.rmtree(root)


def test_the_demo_with_its_app_builds_starts_and_can_send(
    folder: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    demo_stack = script()
    for name in ("AUTHOR", "COMMITTER"):
        monkeypatch.setenv(f"GIT_{name}_NAME", "Metrics Book demo")
        monkeypatch.setenv(f"GIT_{name}_EMAIL", "demo@example.com")
    monkeypatch.setenv("DEMO_ORIGIN", ORIGIN)
    monkeypatch.setenv("DEMO_CODE_OWNER", "@demo-owner")
    monkeypatch.setenv("SOURCES__SAMPLE_ECOMMERCE__SCALE", "0.01")
    monkeypatch.setattr(demo_stack, "chain", lambda *_: None)
    port = str(stack_port())
    # build sets it for its own process, which here is the test's.
    monkeypatch.setenv("MB_DEV_PORT", port)

    with docker_builds():
        demo_stack.build(VERSION, str(folder), port)

    # It says so only once jobs reports a running action worker.
    stages = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert {"stage": "sender", "worker": "running"} in stages
    # And a visitor is offered the app, with what its order sends.
    code, _, body = demo_stack.request(f"http://127.0.0.1:{port}", "/api/v1/shell")
    assert code == 200
    [app] = demo_stack.as_json(body)["apps"]
    assert (app["name"], app["origin"], app["guest"]) == (APP, APP_ORIGIN, True)
    [send] = [each for each in app["actions"] if each["name"] == demo_stack.ACTION]
    assert send["fields"] == [
        {"name": "wanted_by", "type": "date"},
        {"name": "amount", "type": "number", "unit": "DKK"},
    ]
