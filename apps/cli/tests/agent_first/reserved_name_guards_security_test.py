"""The two guards of reserved names run on every pull request and light run.

A light run drops a path that is gone, and pytest exits 0 on a skipped test, so
without this file a guard could stop running and no check would fail. The two
names are written out here: a list emptied elsewhere must not empty this one.
"""

import os
import shlex
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

from metrics_book.checks.light import light_invocations, select_tests

COMPOSE_NAMES = (
    "apps/cli/tests/secrets/host_launch_security_test.py"
    "::test_every_compose_interpolation_is_reserved_for_projects"
)
SERVICE_READS = (
    "apps/cli/tests/secrets/test_core_secrets.py"
    "::test_every_variable_a_core_container_reads_is_declared_or_not_a_secret"
)
GUARDS = {COMPOSE_NAMES, SERVICE_READS}


def test_both_guards_exist() -> None:
    root = Path(__file__).resolve().parents[4]
    for guard in GUARDS:
        path, test = guard.split("::")
        assert f"\ndef {test}(" in (root / path).read_text()


@pytest.mark.parametrize("changed", ["apps/api/src/config.ts", "README.md"])
def test_every_light_run_names_both_guards(
    monkeypatch: pytest.MonkeyPatch, changed: str
) -> None:
    monkeypatch.chdir(Path(__file__).resolve().parents[4])
    planned, _ = light_invocations(select_tests([Path(changed)]))
    assert {token for invocation in planned for token in invocation.argv} >= GUARDS


@pytest.mark.parametrize("workflow", ["ci.yml", "release-checks.yml"])
def test_the_pull_request_gate_and_the_release_checks_name_both_guards(
    workflow: str,
) -> None:
    root = Path(__file__).resolve().parents[4]
    document = yaml.safe_load((root / ".github/workflows" / workflow).read_text())
    [command] = [
        shlex.split(step["run"])
        for step in document["jobs"]["python"]["steps"]
        if "pytest" in step.get("run", "")
    ]
    assert set(command) >= GUARDS


def test_the_agents_guide_names_both_guards() -> None:
    guide = (Path(__file__).resolve().parents[4] / "AGENTS.md").read_text()
    assert all(guard in guide for guard in GUARDS)


def test_the_root_conftest_loads_the_plugin_for_both_guards(
    request: pytest.FixtureRequest,
) -> None:
    from testkit import name_guards

    assert name_guards.GUARDS == GUARDS
    assert request.config.pluginmanager.is_registered(name_guards)


@pytest.mark.parametrize("workers", [(), ("-n", "1", "--dist", "loadgroup")])
@pytest.mark.parametrize(
    ("body", "options", "said"),
    [
        ("@pytest.mark.skip\ndef {test}(): ...", (), "must run, and it was skipped"),
        ("def {test}(): pytest.skip()", (), "must run, and it was skipped"),
        (
            "@pytest.mark.xfail\ndef {test}(): assert False",
            (),
            "must run, and it was skipped",
        ),
        (
            "@pytest.mark.docker\ndef {test}(): ...",
            ("-m", "not docker"),
            "was left out of a run that names it",
        ),
        ("def test_renamed(): ...", (), "not found"),
    ],
)
def test_a_guard_that_does_not_run_fails_the_run(
    tmp_path: Path,
    body: str,
    options: tuple[str, ...],
    said: str,
    workers: tuple[str, ...],
) -> None:
    path, test = SERVICE_READS.split("::")
    (tmp_path / "pytest.ini").write_text("[pytest]\nmarkers = docker\n")
    (tmp_path / path).parent.mkdir(parents=True)
    (tmp_path / path).write_text("import pytest\n\n" + body.format(test=test) + "\n")
    # Another test passes, as the rest of the fast suite would.
    (tmp_path / "test_other.py").write_text("def test_other(): ...\n")
    environment = {
        "PATH": os.environ["PATH"],
        "PYTHONPATH": str(Path(__file__).resolve().parents[4] / "stack/testkit/src"),
    }
    result = subprocess.run(
        [
            *(sys.executable, "-m", "pytest", "-p", "testkit.name_guards"),
            *("-p", "no:sugar", "-p", "no:cacheprovider", *workers, *options),
            *("test_other.py", SERVICE_READS),
        ],
        cwd=tmp_path,
        env=environment,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert result.returncode != 0, result.stdout
    assert said in result.stdout + result.stderr
