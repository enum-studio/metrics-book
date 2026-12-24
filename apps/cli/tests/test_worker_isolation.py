import json
import os
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path
from types import ModuleType

import pytest
import testkit
from cli_support import Repository, docker, project_name, resource_prefix

from metrics_book import __version__
from metrics_book.anfra_check.container import serving
from metrics_book.dev.images import base_images
from metrics_book.init import stack_yml
from metrics_book.project import load_project, parse_stack


def test_expensive_module_fixture_closures_are_grouped(repo_root: Path) -> None:
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            """
import pytest

class Groups:
    def pytest_collection_finish(self, session):
        expected = {
            'compiled', 'golden', 'fresh_checks', 'sample_drop_server',
            'sample_project_snapshot', 'project', 'semgrep_hits',
        }
        found = set()
        for item in session.items:
            fixtures = {
                name for name in expected.intersection(item.fixturenames)
                if session._fixturemanager.getfixturedefs(name, item)[-1].scope
                == 'module'
            }
            groups = [mark.args[0] for mark in item.iter_markers('xdist_group')]
            if fixtures:
                found.update(fixtures)
                values = getattr(item, 'callspec', None)
                suffix = ''.join(
                    f'_{name}_{values.params[name]}'
                    for name in sorted(fixtures)
                    if values is not None and name in values.params
                )
                assert groups == [item.path.stem + suffix], item.nodeid
            elif item.path.stem == 'test_templates_remove_signals':
                assert groups == [], item.nodeid
        assert found == expected, found

raise SystemExit(pytest.main([
    'apps/cli/tests/dbt_rules/test_dialect.py',
    'apps/cli/tests/templates/test_templates_remove_signals.py',
    'apps/cli/tests/project_check/test_fresh_project.py',
    'apps/cli/tests/templates/warehouse_drops_security_test.py',
    'apps/cli/tests/checks/anonymous_access_security_test.py',
    'apps/cli/tests/templates/test_installed_project.py',
    'apps/cli/tests/check/semgrep_paths_security_test.py',
    '--collect-only', '-q', '-m', '',
], plugins=[Groups()]))
""",
        ],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.parametrize("worker", ["main", "gw0", "gw31"])
def test_a_commit_named_checkout_gives_a_valid_project_name(worker: str) -> None:
    # The test VM names each checkout by its full 40-character commit.
    checkout = Path("/srv/checkouts/b0acdcd071eee71297dc50c5eb1e4e12b4637ce1")
    name = project_name(checkout, worker)
    parse_stack(stack_yml(json.dumps(name), __version__))
    other = checkout.with_name("b0acdcd071eeffffffffffffffffffffffffffff")
    assert project_name(other, worker) != name


def test_project_copies_have_independent_git_state(tmp_path: Path) -> None:
    first = testkit.project(tmp_path / "first", "copy_isolation")
    second = testkit.project(tmp_path / "second", "copy_isolation")
    before = (second / ".git/index").read_bytes()
    original = (second / "stack.yml").read_bytes()
    repository = Repository(first)
    repository.write("stack.yml", "changed\n")
    repository.commit("Change only the first copy")
    assert (second / "stack.yml").read_bytes() == original
    assert (second / ".git/index").read_bytes() == before
    assert subprocess.check_output(
        ["git", "rev-parse", "HEAD"], cwd=first
    ) != subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=second)


def test_module_fixtures_reach_the_loadgroup_scheduler(repo_root: Path) -> None:
    module = "apps/cli/tests/dbt_rules/test_registration.py::"
    layout = "apps/cli/tests/dbt_rules/test_layout_rules.py::"
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            "-n",
            "2",
            "--dist=loadgroup",
            "-vv",
            layout + "test_a_model_in_the_folder_of_its_package_and_layer_is_not_named",
            layout
            + "test_a_model_in_another_layer_than_its_prefix_says_where_it_belongs",
            module + "test_sql_outside_a_dbt_project_is_not_dbt_sql",
        ],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    reports = [line for line in result.stdout.splitlines() if " PASSED " in line]
    assert len(reports) == 3
    shared = [line for line in reports if "test_layout_rules.py::" in line]
    assert len(shared) == 2
    independent = next(line for line in reports if "test_registration.py::" in line)
    # Without their group the two would be the first two tests handed out, one to
    # each worker. pytest-xdist no longer prints a group in a test's name.
    [worker] = {line.split("]")[0] for line in shared}
    assert independent.split("]")[0] != worker, result.stdout


def test_workers_keep_independent_containers(
    docker: Callable[..., str],
    tmp_path: Path,
    repo_root: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    image = base_images(repo_root / "stack/compose.yml")["anfra"]
    monkeypatch.setenv("PYTEST_XDIST_WORKER", "gw0")
    with serving(image, tmp_path) as first:
        assert first.startswith(resource_prefix() + "-anfra-check-")
        monkeypatch.setenv("PYTEST_XDIST_WORKER", "gw1")
        with serving(image, tmp_path) as second:
            assert second.startswith(resource_prefix() + "-anfra-check-")
            assert first != second
            assert (
                docker("inspect", "--format", "{{.State.Running}}", first).strip()
                == "true"
            )
        assert (
            docker("inspect", "--format", "{{.State.Running}}", first).strip() == "true"
        )


def test_core_builds_keep_other_suites_and_workers_images(
    tmp_path: Path, repo_root: Path, build_core_checkout: Path
) -> None:
    from cli_support import copy_core_checkout

    from metrics_book.dev.images import core_images
    from metrics_book.dev.workspace import Workspace

    project = load_project(testkit.project(tmp_path / "project", "image_isolation"))
    image = base_images(repo_root / "stack/compose.yml")["anfra"]
    assert os.environ["MB_CLI_RUN_ID"] in build_core_checkout.name
    assert os.environ.get("PYTEST_XDIST_WORKER", "main") in build_core_checkout.name
    assert (build_core_checkout / ".git").is_dir()
    assert subprocess.check_output(
        ["git", "rev-parse", "HEAD"], cwd=build_core_checkout
    ) == subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo_root)
    assert subprocess.check_output(
        ["git", "rev-parse", "--absolute-git-dir"], cwd=build_core_checkout, text=True
    ).strip() == str(build_core_checkout / ".git")
    checkouts = [build_core_checkout, copy_core_checkout(repo_root, tmp_path / "gw1")]
    tags = [core_images(Workspace(project, checkout)) for checkout in checkouts]
    shared = core_images(Workspace(project, repo_root))
    assert len({tag.api for tag in [*tags, shared]}) == 3
    assert len({tag.jobs for tag in [*tags, shared]}) == 3
    created = [value for tag in tags for value in (tag.api, tag.jobs)]
    try:
        for tag in created:
            docker("tag", image, tag)
        docker("image", "rm", tags[0].api, tags[0].jobs)
        created = [tags[1].api, tags[1].jobs]
        for tag in created:
            assert docker("image", "inspect", "--format={{.Id}}", tag) == docker(
                "image", "inspect", "--format={{.Id}}", image
            )
    finally:
        docker("image", "rm", *created)


def test_dead_checkout_sweep_preserves_a_live_owner(
    subprocess: ModuleType, tmp_path: Path, repo_root: Path
) -> None:
    # The sweep removes the dead checkout's images through the Docker CLI.
    from cli_support import copy_core_checkout, sweep_core_checkouts

    dead = tmp_path / "cli-core-dead-main"
    live = tmp_path / "cli-core-live-main"
    for root in (dead, live):
        copy_core_checkout(repo_root, root)
    child = subprocess.Popen([sys.executable, "-c", "pass"])
    child.wait(timeout=10)
    (dead / "owner.pid").write_text(str(child.pid))
    (live / "owner.pid").write_text(str(os.getpid()))
    sweep_core_checkouts(tmp_path)
    assert not dead.exists()
    assert (live / ".git").is_dir()


@pytest.mark.parametrize("content", [b"", b"unfinished-pid", b"\xff"])
def test_checkout_sweep_retains_an_unreadable_owner(
    tmp_path: Path, content: bytes
) -> None:
    from cli_support import sweep_core_checkouts

    root = tmp_path / "cli-core-unreadable-main"
    root.mkdir()
    (root / "owner.pid").write_bytes(content)
    sweep_core_checkouts(tmp_path)
    assert root.exists()


def test_checkout_sweep_treats_a_permission_denied_owner_as_alive(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from cli_support import sweep_core_checkouts

    root = tmp_path / "cli-core-protected-main"
    root.mkdir()
    (root / "owner.pid").write_text(str(os.getpid()))

    def denied(pid: int, signal: int) -> None:
        assert pid == os.getpid()
        assert signal == 0
        raise PermissionError("owner is alive but belongs to another user")

    monkeypatch.setattr("cli_support.os.kill", denied)
    sweep_core_checkouts(tmp_path)
    assert root.exists()
