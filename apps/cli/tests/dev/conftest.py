"""A project and a core checkout in a temporary folder, and a stand-in for docker."""

from pathlib import Path

import pytest
import testkit
from dev_support import FakeExecutor, make_core


@pytest.fixture
def acme(tmp_path: Path) -> Path:
    testkit.project(tmp_path / "acme", "acme")
    (tmp_path / "acme/access/assignments.yml").write_text("[]")
    return tmp_path / "acme"


@pytest.fixture
def core(tmp_path: Path) -> Path:
    return make_core(tmp_path / "core")


@pytest.fixture
def executor(monkeypatch: pytest.MonkeyPatch) -> FakeExecutor:
    """The executor both commands use, so no test runs docker or reads Git."""
    fake = FakeExecutor()
    monkeypatch.delenv("DOCKER_HOST", raising=False)
    monkeypatch.delenv("DOCKER_CONTEXT", raising=False)
    monkeypatch.setattr("metrics_book.commands.dev.executor", fake)
    monkeypatch.setattr("metrics_book.commands.build.executor", fake)
    return fake


@pytest.fixture
def in_acme(acme: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.chdir(acme)
    return acme
