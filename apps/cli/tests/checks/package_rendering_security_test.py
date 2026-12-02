import json
import os
import shutil
import subprocess
import sys
from dataclasses import replace
from pathlib import Path

import pytest
import testkit


@pytest.mark.parametrize(
    "package",
    [
        {"package": "{{ 1 | as_native }}", "version": "1.3.0"},
        {"package": False, "version": "{{ '1.3.0' }}"},
    ],
)
def test_rendered_package_schema_failure_is_invalid(package: dict[str, object]) -> None:
    from metrics_book.dbt_packages import pinned_lock
    from metrics_book.output.refusal import RefusalError

    with pytest.raises(RefusalError) as error:
        pinned_lock({"packages": [package]})
    assert error.value.refusals[0].value == "invalid"


def test_empty_git_environment_discovery_refuses(tmp_path: Path) -> None:
    (tmp_path / "git").symlink_to("/usr/bin/true")
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            "from metrics_book.dbt_packages import "
            "package_git_environment; package_git_environment()",
        ],
        env={**os.environ, "PATH": str(tmp_path)},
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode != 0
    assert "Git repository environment cannot be determined" in result.stderr


def test_partial_git_environment_discovery_strips_redirects(tmp_path: Path) -> None:
    git = tmp_path / "git"
    git.write_text("#!/bin/sh\nprintf 'GIT_DIR\\n'\n")
    git.chmod(0o700)
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            "from metrics_book.dbt_packages import "
            "package_git_environment; "
            "assert 'GIT_WORK_TREE' not in "
            "package_git_environment({'GIT_WORK_TREE': 'redirect'})",
        ],
        env={**os.environ, "PATH": str(tmp_path), "PYTHONOPTIMIZE": "0"},
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr


def test_partial_git_discovery_strips_every_fixed_name(tmp_path: Path) -> None:
    git = tmp_path / "git"
    git.write_text("#!/bin/sh\nprintf 'GIT_DIR\\n'\n")
    git.chmod(0o700)
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            """
from metrics_book.dbt_packages import package_git_environment
names = '''GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG GIT_CONFIG_PARAMETERS
GIT_CONFIG_COUNT GIT_OBJECT_DIRECTORY GIT_DIR GIT_WORK_TREE GIT_IMPLICIT_WORK_TREE
GIT_GRAFT_FILE GIT_INDEX_FILE GIT_NO_REPLACE_OBJECTS GIT_REPLACE_REF_BASE GIT_PREFIX
GIT_SHALLOW_FILE GIT_COMMON_DIR GIT_NAMESPACE'''.split()
source = dict.fromkeys(names, 'redirect')
source['GIT_CONFIG_COUNT'] = '1'
clean = package_git_environment(source)
assert not source.keys() & clean.keys(), source.keys() & clean.keys()
assert {name for name in clean if name.startswith('GIT_')} == {'GIT_TERMINAL_PROMPT'}
assert clean['GIT_TERMINAL_PROMPT'] == '0'
source = {'GIT_CONFIG_COUNT': '1', 'GIT_CONFIG_KEY_0': 'core.worktree'}
assert 'GIT_CONFIG_COUNT' not in package_git_environment(source)
""",
        ],
        env={**os.environ, "PATH": str(tmp_path), "PYTHONOPTIMIZE": "0"},
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr


def test_jinja_in_a_boolean_package_field_is_unrenderable() -> None:
    from metrics_book.dbt_packages import pinned_lock
    from metrics_book.output.refusal import RefusalError

    declarations: dict[str, object] = {
        "packages": [
            {
                "git": "https://example.com/helper.git",
                "revision": "a" * 40,
                "warn-unpinned": "{{ var('x') }}",
            }
        ]
    }
    with pytest.raises(RefusalError) as error:
        pinned_lock(declarations)
    assert error.value.refusals[0].value == "unrenderable"
    assert error.value.refusals[0].field == "transform/packages.yml"


@pytest.mark.parametrize("failure", ["schema", "render", "dependencies", "lock"])
def test_package_refusal_names_the_source_and_failure(failure: str) -> None:
    from metrics_book.dbt_packages import pinned_lock
    from metrics_book.output.refusal import RefusalError

    package = {"package": "dbt-labs/dbt_utils"}
    if failure == "render":
        package["version"] = "{{ missing }}"
    source = "dependencies.yml" if failure == "dependencies" else "packages.yml"
    with pytest.raises(RefusalError) as error:
        pinned_lock(
            {"packages": [package]},
            "[]" if failure == "lock" else "",
            render=failure != "dependencies",
        )
    refusal = error.value.refusals[0]
    assert refusal.value == ("unrenderable" if failure == "render" else "invalid")
    assert refusal.field == (
        "transform/package-lock.yml" if failure == "lock" else f"transform/{source}"
    )


@pytest.fixture
def installed_canary_project(tmp_path: Path, hub_packages: Path) -> Path:
    root = tmp_path / "project"
    testkit.project(root, "canary", code_owner="@your-github-handle")
    shutil.copytree(hub_packages / "dbt_packages", root / "transform/dbt_packages")
    return root


@pytest.mark.parametrize(
    ("command", "failure"),
    [
        (command, failure)
        for command in ("check", "build", "lock")
        for failure in ("version", "render", "raise")
    ]
    + [("installed", "none")],
)
def test_package_rendering_never_prints_environment_values(
    installed_canary_project: Path, repo_root: Path, command: str, failure: str
) -> None:
    root = installed_canary_project
    owners = root / ".github/CODEOWNERS"
    owners.write_text(owners.read_text().replace("@your-github-handle", "@operator"))
    suffix = {
        "none": "1.4.1",
        "version": "invalid-version",
        "render": "{{ exceptions.raise_compiler_error(env_var('MB_CANARY')) }}",
        "raise": "{{ [].index(env_var('MB_CANARY')) }}",
    }[failure]
    version = (
        suffix
        if failure == "raise"
        else "{{ log(env_var('MB_CANARY'), info=True) }}" + suffix
    )
    (root / "transform/packages.yml").write_text(
        "packages:\n  - package: dbt-labs/dbt_project_evaluator\n"
        f'    version: "{version}"\n'
    )
    canary = "made_up_package_rendering_canary"
    environment = {**os.environ, "MB_CANARY": canary}
    if failure == "none":
        locked = subprocess.run(
            [sys.executable, "-m", "metrics_book", "packages", "lock", "--json"],
            cwd=root,
            env=environment,
            capture_output=True,
            text=True,
            check=False,
        )
        assert canary not in locked.stdout and canary not in locked.stderr
        assert locked.returncode == 0, locked.stderr
        assert json.loads(locked.stdout)["ok"]
    arguments = {
        "check": ["metrics_book", "check"],
        "build": ["metrics_book", "build", "--core", str(repo_root)],
        "lock": ["metrics_book", "packages", "lock"],
        "installed": ["metrics_book.dbt_packages", str(root / "transform")],
    }[command]
    result = subprocess.run(
        [sys.executable, "-m", *arguments, *([] if failure == "none" else ["--json"])],
        cwd=root,
        env=environment,
        capture_output=True,
        text=True,
        check=False,
    )
    assert canary not in result.stdout
    assert canary not in result.stderr
    if failure == "none":
        assert result.returncode == 0, result.stderr
        return
    assert result.returncode == 1, result.stderr
    document = json.loads(result.stdout)
    assert document["refusals"] if command != "check" else document["checks"]
    if failure == "raise":
        refusals = (
            document["checks"][0]["findings"]
            if command == "check"
            else document["refusals"]
        )
        assert refusals[0]["code"] == (
            "sync.package_contents_unpinned"
            if command == "lock"
            else "project.unusable"
        )
        assert refusals[0]["value"] == "unrenderable"


def test_installed_package_rendering_never_prints_environment_values(
    installed_canary_project: Path,
    monkeypatch: pytest.MonkeyPatch,
    capfd: pytest.CaptureFixture[str],
) -> None:
    from dbt_common.events.base_types import EventLevel
    from dbt_common.events.event_manager_client import get_event_manager
    from dbt_common.events.functions import get_stdout_config
    from dbt_common.events.logger import LineFormat

    from metrics_book.dbt_packages import (
        pinned_lock,
        read_declarations,
        validate_installed,
        validate_lock,
    )

    root = installed_canary_project
    transform = root / "transform"
    canary = "made_up_installed_rendering_canary"
    monkeypatch.setenv("MB_CANARY", canary)
    packages = transform / "packages.yml"
    packages.write_text(
        packages.read_text().replace(
            "version: 1.4.1",
            "version: \"{{ log(env_var('MB_CANARY'), info=True) }}1.4.1\"",
        )
    )
    assert "MB_CANARY" in packages.read_text()
    declarations, _source = read_declarations(transform)
    (transform / "package-lock.yml").write_text(pinned_lock(declarations))
    manager = get_event_manager()
    loggers = list(manager.loggers)
    # The import-time logger can retain an earlier pytest capture stream.
    manager.add_logger(
        replace(
            get_stdout_config(LineFormat.PlainText, False, EventLevel.INFO, False),
            name="package_rendering_security",
        )
    )
    try:
        validate_lock(root)
        validate_installed(transform)
    finally:
        manager.loggers = loggers
    captured = capfd.readouterr()
    assert canary not in captured.out
    assert canary not in captured.err


@pytest.mark.parametrize(
    "version",
    [
        "{{ [].index(env_var('MB_CANARY')) }}",
        "{{ namespace(value=env_var('MB_CANARY')) }}",
        "{{ env_var('MB_CANARY').split }}",
        "{{ missing }}",
    ],
    ids=["exception", "namespace", "method", "undefined"],
)
def test_rendering_exceptions_have_a_fixed_project_error(
    monkeypatch: pytest.MonkeyPatch,
    version: str,
) -> None:
    from metrics_book.dbt_packages import _render_declarations
    from metrics_book.project import ProjectError

    canary = "made_up_rendering_exception_canary"
    monkeypatch.setenv("MB_CANARY", canary)
    with pytest.raises(
        ProjectError, match=r"^Invalid dbt package declarations$"
    ) as error:
        _render_declarations(
            {
                "packages": [
                    {
                        "package": "dbt-labs/dbt_utils",
                        "version": version,
                    }
                ]
            }
        )
    assert error.value.value is None
    assert error.value.__cause__ is None
    context_absent = error.value.__context__ is None
    assert context_absent, "Rendering error retained its context"
    assert error.value.__suppress_context__
    assert canary not in str(error.value)


def test_unrenderable_lock_has_a_fixed_refusal() -> None:
    from metrics_book.dbt_packages import pinned_lock
    from metrics_book.output.refusal import RefusalError

    package = {"package": "dbt-labs/dbt_utils", "version": "{{ missing }}"}
    with pytest.raises(RefusalError) as error:
        pinned_lock({"packages": [package]})
    refusal = error.value.refusals[0]
    assert refusal.code == "sync.package_contents_unpinned"
    assert refusal.value == "unrenderable"
