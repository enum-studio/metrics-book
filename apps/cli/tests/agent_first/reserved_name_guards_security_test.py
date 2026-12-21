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
    # The release checks run this file with the fast suite's folder.
    here = "apps/cli/tests/agent_first"
    assert {f"{here}/{Path(__file__).name}", here} & set(command)


def test_the_agents_guide_names_both_guards() -> None:
    root = Path(__file__).resolve().parents[4]
    guide = (root / "AGENTS.md").read_text()
    guide += (root / "docs/agents/checking.md").read_text()
    assert all(guard in guide for guard in GUARDS)


def test_the_root_conftest_loads_the_plugin_for_both_guards(
    request: pytest.FixtureRequest,
) -> None:
    from testkit import name_guards

    assert name_guards.GUARDS == GUARDS
    assert request.config.pluginmanager.is_registered(name_guards)


LEFT_OUT = '@pytest.mark.docker\ndef {test}(): pytest.fail("left out and run")'
SKIPPED = "must run, and it was skipped"
WORKER = ("-n", "1", "--dist", "loadgroup")


@pytest.mark.parametrize(
    ("body", "options", "exit_code", "said"),
    [
        ("def {test}(): ...", (), 0, "2 passed"),
        ("def {test}(): ...", WORKER, 0, "2 passed"),
        ("@pytest.mark.skip\ndef {test}(): ...", (), 1, SKIPPED),
        ("@pytest.mark.skip\ndef {test}(): ...", WORKER, 1, SKIPPED),
        ("def {test}(): pytest.skip()", (), 1, SKIPPED),
        ("@pytest.mark.xfail\ndef {test}(): assert False", (), 1, SKIPPED),
        # Left out by an option, it runs all the same, and here it fails.
        (LEFT_OUT, ("-m", "not docker"), 1, "left out and run"),
        (LEFT_OUT, ("-m", "not docker", *WORKER), 1, "left out and run"),
        (LEFT_OUT, ("--deselect", SERVICE_READS), 1, "left out and run"),
        # However the command writes the path.
        (LEFT_OUT, ("-m", "not docker", "named=./{guard}"), 1, "left out and run"),
        (LEFT_OUT, ("-m", "not docker", "named={root}/{guard}"), 1, "left out and run"),
        # pytest's own refusal of a name that is gone: 4, and 5 from a worker.
        ("def test_renamed(): ...", (), 4, "not found"),
        ("def test_renamed(): ...", WORKER, 5, "no tests ran"),
    ],
)
def test_a_run_that_names_a_guard_cannot_pass_without_it(
    tmp_path: Path, body: str, options: tuple[str, ...], exit_code: int, said: str
) -> None:
    path, test = SERVICE_READS.split("::")
    (tmp_path / "pytest.ini").write_text("[pytest]\nmarkers = docker\n")
    (tmp_path / path).parent.mkdir(parents=True)
    (tmp_path / path).write_text("import pytest\n\n" + body.format(test=test) + "\n")
    # Another test passes, as the rest of the fast suite would.
    (tmp_path / "test_other.py").write_text("def test_other(): ...\n")
    form = next((o[6:] for o in options if o.startswith("named=")), "{guard}")
    options = tuple(o for o in options if not o.startswith("named="))
    environment = {
        "PATH": os.environ["PATH"],
        "PYTHONPATH": str(Path(__file__).resolve().parents[4] / "stack/testkit/src"),
        "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1",
    }
    result = subprocess.run(
        [
            *(sys.executable, "-m", "pytest", "-p", "testkit.name_guards"),
            *("-p", "xdist.plugin", "-p", "no:cacheprovider", *options),
            *("test_other.py", form.format(root=tmp_path, guard=SERVICE_READS)),
        ],
        cwd=tmp_path,
        env=environment,
        capture_output=True,
        text=True,
        # A stop for a run that hangs, far from what a busy machine needs.
        timeout=600,
        check=False,
    )
    output = result.stdout + result.stderr
    assert (result.returncode, said in output) == (exit_code, True), output
