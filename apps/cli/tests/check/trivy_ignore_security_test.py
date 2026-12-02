import json
from pathlib import Path

import pytest
from check_support import Scanner
from cli_support import Repository, argv

from metrics_book.checks.registry import checks_for, invocations
from metrics_book.checks.tools import ToolUnavailableError


def test_a_committed_trivyignore_cannot_silence_a_finding(
    scan: Scanner,
    repository: Repository,
) -> None:
    repository.write("Dockerfile", "FROM scratch\nUSER root\n")
    for planted in (False, True):
        if planted:
            repository.write(".trivyignore", "DS-0002\nAVD-DS-0002\n")
            repository.commit("Plant an untrusted scanner ignore file")
        result = scan(
            repository,
            argv("trivy config --exit-code 1 --severity HIGH --format json ."),
        )
        assert result.returncode == 1, result.stdout + result.stderr
        report, _ = json.JSONDecoder().raw_decode(result.stdout)
        assert {
            finding["ID"]
            for target in report["Results"]
            for finding in target["Misconfigurations"]
        } == {"DS-0002"}


@pytest.mark.parametrize(
    "configuration",
    ["severity: [LOW]\n", "scan:\n  skip-dirs: [unsafe]\n"],
    ids=["severity", "skip-directory"],
)
def test_a_project_trivy_config_cannot_silence_a_finding(
    scan: Scanner, repository: Repository, configuration: str
) -> None:
    repository.write("unsafe/Dockerfile", "FROM scratch\nUSER root\n")
    paths = [Path("unsafe/Dockerfile")]
    check = next(
        check for check in checks_for(paths, all=True) if check.name == "trivy_config"
    )
    (invocation,) = invocations(check, paths)
    for planted in (False, True):
        if planted:
            repository.write("trivy.yaml", configuration)
            repository.commit("Plant an untrusted scanner configuration")
        result = scan(repository, [*invocation.argv, "--format", "json"])
        assert result.returncode == 1, result.stdout + result.stderr
        report, _ = json.JSONDecoder().raw_decode(result.stdout)
        assert "DS-0002" in {
            finding["ID"]
            for target in report["Results"]
            for finding in target["Misconfigurations"]
        }


@pytest.mark.parametrize("identifier", ["DS-0002", "AVD-DS-0002"])
def test_inline_trivy_ignore_cannot_silence_ds_0002(
    scan: Scanner, repository: Repository, identifier: str
) -> None:
    directive = f"trivy:ignore:{identifier}"
    repository.write("Dockerfile", f"FROM scratch\n# {directive}\nUSER root\n")
    repository.commit("Plant an inline scanner suppression")
    paths = [Path("Dockerfile")]
    check = next(
        check for check in checks_for(paths, all=True) if check.name == "trivy_config"
    )
    (invocation,) = invocations(check, paths)
    try:
        result = scan(repository, invocation.argv)
    except ToolUnavailableError as refused:
        assert "DS-0002" in str(refused)
    else:
        assert result.returncode == 1
        assert "DS-0002" in result.stdout + result.stderr
