"""The product and untrusted policy grader retain network isolation."""

import subprocess
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

import pytest
from test_cerbos_check import DATASET_POLICY, check
from test_cerbos_check import borrow_compiler as borrow_compiler
from test_cerbos_check import compiler as compiler
from test_cerbos_check import project as project

from metrics_book.dev.images import base_images


def test_product_compiler_requests_no_network(
    project: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    real_run = subprocess.run
    commands: list[list[str]] = []

    def record(argv: Sequence[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        if list(argv[:2]) == ["docker", "run"]:
            commands.append(list(argv))
        return real_run(argv, **kwargs)

    monkeypatch.setattr(subprocess, "run", record)
    assert check(capsys, DATASET_POLICY) == (0, "")
    [command] = commands
    # Docker accepts --net as an alias, and the last value wins.
    networks = [
        command[index + 1] if "=" not in argument else argument.split("=", 1)[1]
        for index, argument in enumerate(command)
        if argument.split("=", 1)[0] in {"--network", "--net"}
    ]
    assert networks == ["none"]


def test_untrusted_policy_tool_has_no_network(
    tool_container: Callable[[str], str], repo_root: Path
) -> None:
    name = tool_container(base_images(repo_root / "stack/compose.yml")["cerbos"])
    result = subprocess.run(
        ["docker", "inspect", "--format", "{{.HostConfig.NetworkMode}}", name],
        capture_output=True,
        text=True,
        check=True,
    )
    assert result.stdout.strip() == "none"
