"""proof_plan.py: the test files a diff needs, from git alone."""

import ast
import importlib.util
import os
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/proof_plan.py"
SPEC = importlib.util.spec_from_file_location("proof_plan", SCRIPT)
assert SPEC and SPEC.loader
proof_plan = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(proof_plan)

BASE = {
    "apps/cli/src/metrics_book/__init__.py": "",
    "apps/cli/src/metrics_book/pkg/__init__.py": "",
    "apps/cli/src/metrics_book/pkg/mod.py": "A = 1\n",
    "apps/cli/src/metrics_book/pkg/other.py": "B = 1\n",
    "apps/cli/src/metrics_book/lone/thing.py": "C = 1\n",
    "apps/cli/tests/pkg/test_mod.py": "from metrics_book.pkg.mod import A\n",
    "apps/cli/tests/pkg/test_other.py": "from metrics_book.pkg import other\n",
    "apps/cli/tests/pkg/guard_security_test.py": "def test_guard(): ...\n",
    "apps/cli/tests/elsewhere/test_unrelated.py": "import os\n",
    "apps/cli/tests/elsewhere/test_docker_thing.py": (
        "import pytest\n"
        "pytestmark = pytest.mark.docker\n"
        "from metrics_book.pkg.other import B\n"
    ),
    "apps/api/src/a/foo.ts": "export const foo = 1\n",
    "apps/api/src/a/foo.test.ts": "import { foo } from './foo.js'\n",
    "apps/api/src/b/bar_security_test.ts": "import { foo } from '../a/foo.js'\n",
    "apps/api/src/c/baz.test.ts": "import { foo } from '../x/foo.js'\n",
    "apps/api/src/c/qux.ts": "export const qux = 1\n",
    "docs/guide.md": "one\n",
    "stack/e2e/e2e_security_test.py": "def test_e2e(): ...\n",
    "apps/web/src/w_security_test.ts": "export {}\n",
    "apps/cli/pyproject.toml": "[project]\n",
    "templates/runner-tool.sh": "echo one\n",
    "apps/cli/tests/dev/test_runner_tool.py": "SCRIPT = 'templates/runner-tool.sh'\n",
}
CHANGED = {
    "apps/cli/src/metrics_book/pkg/mod.py": "A = 2\n",
    "apps/api/src/a/foo.ts": "export const foo = 2\n",
    "apps/api/src/c/qux.ts": "export const qux = 2\n",
    "apps/cli/src/metrics_book/lone/thing.py": "C = 2\n",
    "docs/guide.md": "two\n",
    "apps/cli/pyproject.toml": "[project]\nname = 'x'\n",
    "templates/runner-tool.sh": "echo two\n",
}


def git(root: Path, *arguments: str) -> str:
    done = subprocess.run(
        [
            "git",
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.com",
            "-c",
            "commit.gpgsign=false",
            *arguments,
        ],
        cwd=root,
        check=True,
        capture_output=True,
        text=True,
    )
    return done.stdout.strip()


def write(root: Path, files: dict[str, str]) -> None:
    for name, text in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)


@pytest.fixture
def repository(tmp_path: Path) -> tuple[Path, str]:
    git(tmp_path, "init", "-q", "-b", "main")
    write(tmp_path, BASE)
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-q", "-m", "base")
    git(tmp_path, "checkout", "-q", "-b", "branch")
    write(tmp_path, CHANGED)
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-q", "-m", "change")
    return tmp_path, git(tmp_path, "rev-parse", "HEAD")


def test_a_diff_maps_to_the_tests_that_import_its_code(
    repository: tuple[Path, str],
) -> None:
    root, sha = repository

    result = proof_plan.plan(root, "main", sha)

    assert set(result["files"]) == {
        "apps/cli/tests/pkg/guard_security_test.py",
        "apps/cli/tests/pkg/test_mod.py",
        "apps/cli/tests/dev/test_runner_tool.py",
        "apps/api/src/a/foo.test.ts",
        "apps/api/src/b/bar_security_test.ts",
    }
    assert result["files"]["apps/cli/tests/dev/test_runner_tool.py"] == (
        "names runner-tool.sh"
    )


def test_the_areas_and_security_floor_come_from_the_release_rule(
    repository: tuple[Path, str],
) -> None:
    root, sha = repository
    release = proof_plan.load("release")

    result = proof_plan.plan(root, "main", sha)

    paths = proof_plan.changed_files(root, "main", sha)
    assert result["areas"] == sorted(release.areas_of_paths(paths, whole_stack=False))
    assert result["areas"] == ["apps/api", "apps/cli"]
    # The release adds the whole stack to these; a branch plan names it instead.
    assert result["optional_areas"] == ["stack/e2e", "stack/tests"]
    assert sorted(release.areas_of_paths(paths)) == [
        *result["areas"],
        *result["optional_areas"],
    ]
    # Their security tests are already among the files chosen for the diff.
    assert result["security_floor"] == []
    assert result["minutes"] == 10
    assert result["command"].startswith(
        f"stack/dev/test-vm.sh proof --minutes 10 --tests {sha} "
        "--areas apps/api,apps/cli "
    )
    assert "the release also runs the security tests of stack/e2e, stack/tests" in (
        proof_plan.render(result)
    )


def test_a_file_the_release_rule_cannot_place_plans_every_area(
    repository: tuple[Path, str],
) -> None:
    root, _ = repository
    write(root, {"unknown/place.txt": "x\n"})
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "unplaced")

    result = proof_plan.plan(root, "main", git(root, "rev-parse", "HEAD"))

    assert result["areas"] == "all"
    assert result["security_floor"] == [
        "apps/web/src/w_security_test.ts",
        "stack/e2e/e2e_security_test.py",
    ]
    assert " --areas all " in result["command"]
    assert "every area" in proof_plan.render(result)


def test_the_plan_needs_no_tags_in_the_clone(repository: tuple[Path, str]) -> None:
    root, sha = repository

    assert git(root, "tag", "--list") == ""
    assert proof_plan.plan(root, "main", sha)["command"]


def test_a_test_that_imports_a_different_folders_file_is_left_out(
    repository: tuple[Path, str],
) -> None:
    root, sha = repository

    result = proof_plan.plan(root, "main", sha)

    assert "apps/api/src/c/baz.test.ts" not in result["files"]
    assert "apps/cli/tests/pkg/test_other.py" not in result["files"]


def test_files_with_no_test_and_docs_are_named_not_widened(
    repository: tuple[Path, str],
) -> None:
    root, sha = repository

    result = proof_plan.plan(root, "main", sha)

    assert result["unmapped"] == [
        "apps/api/src/c/qux.ts",
        "apps/cli/pyproject.toml",
        "apps/cli/src/metrics_book/lone/thing.py",
    ]
    assert result["docs_only"] == 1


def test_minutes_follow_docker_and_the_whole_stack(
    repository: tuple[Path, str],
) -> None:
    root, sha = repository
    assert proof_plan.plan(root, "main", sha)["minutes"] == 10
    git(root, "checkout", "-q", "main")
    git(root, "checkout", "-q", "-b", "small")
    write(root, {"apps/cli/src/metrics_book/pkg/other.py": "B = 2\n"})
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "other")

    small = proof_plan.plan(root, "main", git(root, "rev-parse", "HEAD"))

    assert "apps/cli/tests/elsewhere/test_docker_thing.py" in small["files"]
    assert small["needs_docker"] == ["apps/cli/tests/elsewhere/test_docker_thing.py"]
    assert small["areas"] == ["apps/cli/tests/pkg"]
    assert small["minutes"] == 30
    git(root, "checkout", "-q", "main")
    git(root, "checkout", "-q", "-b", "wide")
    write(root, {"stack/e2e/e2e_security_test.py": "def test_e2e(): ...  # more\n"})
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "e2e")

    wide = proof_plan.plan(root, "main", git(root, "rev-parse", "HEAD"))

    assert wide["areas"] == ["stack/e2e"]
    assert wide["minutes"] == 60


def test_the_text_names_the_floor_the_unmapped_files_and_the_command(
    repository: tuple[Path, str],
) -> None:
    root, sha = repository

    text = proof_plan.render(proof_plan.plan(root, "main", sha))

    assert "no test found for these changed files" in text
    assert "not the full security floor" in text
    assert f"--tests {sha} --areas apps/api" in text


def test_the_script_prints_the_plan_of_the_checked_out_commit(
    repository: tuple[Path, str],
) -> None:
    root, sha = repository
    result = subprocess.run(
        [sys.executable, str(SCRIPT), "--base", "main"],
        cwd=root,
        check=True,
        capture_output=True,
        text=True,
        env={**os.environ, "PYTHONPATH": str(SCRIPT.parents[1] / "src")},
    )
    assert f"plan for {sha[:12]} against main" in result.stdout


def test_a_diff_of_docs_alone_needs_no_server_run(
    tmp_path: Path,
) -> None:
    git(tmp_path, "init", "-q", "-b", "main")
    write(tmp_path, {"docs/a.md": "one\n"})
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-q", "-m", "base")
    git(tmp_path, "checkout", "-q", "-b", "branch")
    write(tmp_path, {"docs/a.md": "two\n"})
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-q", "-m", "docs")

    text = proof_plan.render(
        proof_plan.plan(tmp_path, "main", git(tmp_path, "rev-parse", "HEAD"))
    )

    assert "nothing to run on a server for this diff" in text


def test_a_change_to_test_vm_alone_is_its_own_area_not_every_area(
    tmp_path: Path,
) -> None:
    git(tmp_path, "init", "-q", "-b", "main")
    write(
        tmp_path,
        {
            "stack/dev/test-vm.sh": "echo one\n",
            "apps/cli/tests/dev/test_test_vm.py": "SCRIPT = 'stack/dev/test-vm.sh'\n",
            "stack/e2e/e2e_security_test.py": "def test_e2e(): ...\n",
        },
    )
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-q", "-m", "base")
    git(tmp_path, "checkout", "-q", "-b", "branch")
    write(tmp_path, {"stack/dev/test-vm.sh": "echo two\n"})
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-q", "-m", "change")
    sha = git(tmp_path, "rev-parse", "HEAD")

    result = proof_plan.plan(tmp_path, "main", sha)
    text = proof_plan.render(result)

    assert result["areas"] == []
    assert result["own_areas"] == ["stack/dev/test-vm.sh"]
    assert result["security_floor"] == []
    assert list(result["files"]) == ["apps/cli/tests/dev/test_test_vm.py"]
    assert result["minutes"] == 10
    assert "--areas" not in result["command"]
    assert "area of its own" in text
    assert "not the full security floor" in text


def test_test_vm_beside_an_unplaced_file_still_plans_every_area(
    tmp_path: Path,
) -> None:
    git(tmp_path, "init", "-q", "-b", "main")
    write(tmp_path, {"stack/dev/test-vm.sh": "a\n", "unknown/place.txt": "a\n"})
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-q", "-m", "base")
    git(tmp_path, "checkout", "-q", "-b", "branch")
    write(tmp_path, {"stack/dev/test-vm.sh": "b\n", "unknown/place.txt": "b\n"})
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-q", "-m", "change")

    result = proof_plan.plan(tmp_path, "main", git(tmp_path, "rev-parse", "HEAD"))

    assert result["areas"] == "all"


def test_no_security_test_exercises_test_vm_so_it_hides_none() -> None:
    """The reason test-vm.sh may be an area of its own: if a security test ever
    names it, this fails and the exception must go."""
    root = Path(__file__).resolve().parents[4]
    named = [
        path
        for path in subprocess.run(
            ["git", "ls-files", "*_security_test*"],
            cwd=root,
            check=True,
            capture_output=True,
            text=True,
        ).stdout.split()
        if "test-vm" in (root / path).read_text(errors="replace")
    ]
    assert named == []


def make(tmp_path: Path, base: dict[str, str], changed: dict[str, str | None]):
    """A repository with a base commit and one commit on a branch; None deletes."""
    git(tmp_path, "init", "-q", "-b", "main")
    write(tmp_path, base)
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-q", "-m", "base")
    git(tmp_path, "checkout", "-q", "-b", "branch")
    for name, text in changed.items():
        if text is None:
            (tmp_path / name).unlink()
        else:
            write(tmp_path, {name: text})
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-q", "-m", "change")
    return proof_plan.plan(tmp_path, "main", git(tmp_path, "rev-parse", "HEAD"))


SRC = "apps/cli/src/metrics_book/pkg/"


def test_a_deleted_or_renamed_file_plans_the_tests_that_import_it(
    tmp_path: Path,
) -> None:
    result = make(
        tmp_path,
        {
            f"{SRC}__init__.py": "",
            f"{SRC}gone.py": "A = 1\n",
            f"{SRC}lonely.py": "B = 1\n",
            "apps/cli/tests/test_gone.py": "from metrics_book.pkg.gone import A\n",
        },
        {f"{SRC}gone.py": None, f"{SRC}lonely.py": None},
    )

    assert list(result["files"]) == ["apps/cli/tests/test_gone.py"]
    assert result["unmapped"] == [f"{SRC}lonely.py (deleted or renamed away)"]


def test_a_deleted_test_is_named_not_planned(tmp_path: Path) -> None:
    result = make(
        tmp_path,
        {"apps/cli/tests/test_old.py": "x = 1\n"},
        {"apps/cli/tests/test_old.py": None},
    )

    assert result["files"] == {}
    assert result["deleted_tests"] == ["apps/cli/tests/test_old.py"]
    assert "deleted test files, nothing to run" in proof_plan.render(result)


def test_a_changed_conftest_plans_the_tests_of_its_folder(tmp_path: Path) -> None:
    result = make(
        tmp_path,
        {
            "apps/cli/tests/sub/conftest.py": "A = 1\n",
            "apps/cli/tests/sub/test_a.py": "import os\n",
            "apps/cli/tests/sub/deep/test_b.py": "import os\n",
            "apps/cli/tests/other/test_c.py": "import os  # conftest.py\n",
        },
        {"apps/cli/tests/sub/conftest.py": "A = 2\n"},
    )

    assert sorted(result["files"]) == [
        "apps/cli/tests/sub/deep/test_b.py",
        "apps/cli/tests/sub/test_a.py",
    ]


def test_a_files_name_with_a_space_is_quoted_in_the_command(tmp_path: Path) -> None:
    result = make(
        tmp_path,
        {"apps/cli/tests/odd name/test_x.py": "x = 1\n"},
        {"apps/cli/tests/odd name/test_x.py": "x = 2\n"},
    )

    assert "'apps/cli/tests/odd name/test_x.py'" in result["command"]


def test_a_shared_helper_plans_its_importers_in_other_apps(tmp_path: Path) -> None:
    result = make(
        tmp_path,
        {
            "stack/testkit/src/testkit/helper.py": "A = 1\n",
            "apps/cli/tests/test_uses.py": "from testkit.helper import A\n",
            "stack/runner/tests/test_uses_too.py": "import testkit.helper\n",
        },
        {"stack/testkit/src/testkit/helper.py": "A = 2\n"},
    )

    assert sorted(result["files"]) == [
        "apps/cli/tests/test_uses.py",
        "stack/runner/tests/test_uses_too.py",
    ]


def test_shipped_markdown_with_a_test_is_planned_and_a_doc_is_not(
    tmp_path: Path,
) -> None:
    result = make(
        tmp_path,
        {
            "apps/cli/src/metrics_book/assets/agents_managed_block.md": "one\n",
            "apps/cli/tests/test_block.py": "NAME = 'agents_managed_block.md'\n",
            "docs/note.md": "one\n",
        },
        {
            "apps/cli/src/metrics_book/assets/agents_managed_block.md": "two\n",
            "docs/note.md": "two\n",
        },
    )

    assert list(result["files"]) == ["apps/cli/tests/test_block.py"]
    assert result["docs_only"] == 1


def test_a_markdown_name_many_files_share_plans_only_tests_of_this_file(
    tmp_path: Path,
) -> None:
    tests = {
        "apps/cli/tests/test_root.py": "TEXT = (ROOT / 'SHARED.md').read_text()\n",
        "apps/cli/tests/test_every.py": "FILES = ls('*/SHARED.md')\n",
        "apps/cli/tests/test_nested.py": "TEXT = read('apps/web/SHARED.md')\n",
        "apps/cli/tests/test_own.py": "(tmp_path / 'SHARED.md').write_text('')\n",
        "apps/cli/tests/test_comment.py": "# SHARED.md rule 4\n",
    }
    tests = {path: text.replace("'", '"') for path, text in tests.items()}
    before = {**tests, "SHARED.md": "one\n", "apps/web/SHARED.md": "one\n"}

    for name in ("a", "b"):
        (tmp_path / name).mkdir()
    root = make(tmp_path / "a", before, {"SHARED.md": "two\n"})
    nested = make(tmp_path / "b", before, {"apps/web/SHARED.md": "two\n"})

    assert list(root["files"]) == [
        "apps/cli/tests/test_every.py",
        "apps/cli/tests/test_root.py",
    ]
    assert list(nested["files"]) == [
        "apps/cli/tests/test_every.py",
        "apps/cli/tests/test_nested.py",
    ]


def test_a_test_of_the_built_site_is_named_with_its_check_not_planned(
    tmp_path: Path,
) -> None:
    result = make(
        tmp_path,
        {
            "apps/cli/src/metrics_book/pkg/mod.py": "A = 1\n",
            "apps/site/src/pages/test_page.py": "from metrics_book.pkg.mod import A\n",
        },
        {"apps/cli/src/metrics_book/pkg/mod.py": "A = 2\n"},
    )

    assert not result["files"]
    assert result["site_tests"] == ["apps/site/src/pages/test_page.py"]
    assert not result["unmapped"]
    assert "site_pages builds it and runs them" in proof_plan.render(result)


def test_uncommitted_changes_are_said_not_planned(
    repository: tuple[Path, str],
) -> None:
    root, sha = repository
    write(root, {"apps/cli/src/metrics_book/pkg/mod.py": "A = 3\n"})

    result = proof_plan.plan(root, "main", sha)

    assert result["uncommitted"] == 1
    assert "1 uncommitted files are not in this plan: commit first" in (
        proof_plan.render(result)
    )


FOLDERS = {
    "apps/cli/src/metrics_book/checks/lint.py": "A = 1\n",
    "apps/cli/src/metrics_book/checks/lonely.py": "B = 1\n",
    "apps/cli/src/metrics_book/commands/dev.py": "C = 1\n",
    "apps/cli/src/metrics_book/commands/lonely.py": "D = 1\n",
    "apps/cli/src/metrics_book/shared.py": "E = 1\n",
    "apps/cli/pyproject.toml": "[project]\n",
    "apps/cli/src/metrics_book/assets/checks/domain.yaml": "x: 1\n",
    "apps/cli/tests/cli_support.py": "x = 1\n",
    "apps/cli/tests/slow/fixtures/case.yaml": "x: 1\n",
    "templates/checks/policy.yaml": "x: 1\n",
    # Each of these files is named by a test, so it is reached: what decides
    # its plan is where it sits, never a folder name that only looks alike.
    "apps/cli/scripts/lonely.py": "x = 1\n",
    "apps/cli/README.md": "# metrics-book\n",
    "apps/cli/src/metrics_book/commands/query.py": "Q = 1\n",
    "apps/cli/tests/slow/test_query.py": "from metrics_book.commands.query import Q\n",
    "apps/cli/src/metrics_book/checks/access.py": "G = 1\n",
    "stack/tests/test_names.py": 'NAMED = "app/checks/access.py"\n',
    "apps/cli/src/metrics_book/checks/guard.py": "H = 1\n",
    "apps/cli/src/metrics_book/checks/multi.py": "M = 1\n",
    "apps/cli/src/metrics_book/checks/__init__.py": '"""Checks."""\n',
    "apps/cli/tests/dev/test_multi.py": (
        "from metrics_book.checks import (\n    lint,\n    multi,\n)\n"
    ),
    "apps/cli/src/metrics_book/checks/stack_only.py": "S = 1\n",
    "stack/tests/test_imports.py": "from metrics_book.checks.stack_only import S\n",
    "apps/cli/src/metrics_book/checks/rules.json": "{}\n",
    "apps/cli/scripts/named.py": "x = 1\n",
    "apps/cli/tests/slow/test_script.py": 'SCRIPT = "apps/cli/scripts/named.py"\n',
    "apps/cli/tests/dev/test_named.py": (
        'NAMED = ["apps/cli/src/metrics_book/assets/checks/domain.yaml",'
        ' "apps/cli/src/metrics_book/checks/rules.json", "other/guard.py",'
        ' "apps/cli/tests/cli_support.py", "apps/cli/tests/slow/fixtures/case.yaml",'
        ' "templates/checks/policy.yaml"]\n'
    ),
    "apps/cli/tests/root_security_test.py": "x = 1\n",
    "apps/cli/tests/checks/a_security_test.py": "x = 1\n",
    "apps/cli/tests/dev/b_security_test.py": "x = 1\n",
    "apps/cli/tests/dev/test_plain.py": "from metrics_book.commands.dev import C\n",
    "apps/cli/tests/slow/c_security_test.py": "x = 1\n",
    "apps/cli/tests/slow/d_security_test.py": (
        "from metrics_book.shared import E\nfrom metrics_book.checks.lint import A\n"
    ),
}


def planned_security(result: dict[str, object]) -> set[str]:
    files, floor = result["files"], result["security_floor"]
    assert isinstance(files, dict) and isinstance(floor, list)
    return {path for path in [*files, *floor] if "_security_test" in path}


@pytest.mark.parametrize(
    ("changed", "areas", "security", "left"),
    [
        # Its folder, and the test elsewhere that imports it.
        (
            "apps/cli/src/metrics_book/checks/lint.py",
            ["apps/cli/tests/checks"],
            {"checks/a", "slow/d", "root"},
            2,
        ),
        # No test reaches it: a folder of the same name proves nothing.
        (
            "apps/cli/src/metrics_book/checks/lonely.py",
            ["apps/cli"],
            {"checks/a", "dev/b", "slow/c", "slow/d", "root"},
            0,
        ),
        (
            "secrets/checks.yml",
            ["apps/cli"],
            {"checks/a", "dev/b", "slow/c", "slow/d", "root"},
            0,
        ),
        # A command touches the test folder of its own name.
        (
            "apps/cli/src/metrics_book/commands/dev.py",
            ["apps/cli/tests/dev"],
            {"dev/b", "root"},
            3,
        ),
        (
            "apps/cli/tests/dev/test_plain.py",
            ["apps/cli/tests/dev"],
            {"dev/b", "root"},
            3,
        ),
        # A module directly in src/metrics_book has no folder of its own.
        (
            "apps/cli/src/metrics_book/shared.py",
            ["apps/cli"],
            {"checks/a", "dev/b", "slow/c", "slow/d", "root"},
            0,
        ),
        # Outside apps/cli, though the release counts it as apps/cli.
        (
            "templates/checks/policy.yaml",
            ["apps/cli"],
            {"checks/a", "dev/b", "slow/c", "slow/d", "root"},
            0,
        ),
        # Data the app reads at run time, in a folder that looks like a test's.
        (
            "apps/cli/src/metrics_book/assets/checks/domain.yaml",
            ["apps/cli"],
            {"checks/a", "dev/b", "slow/c", "slow/d", "root"},
            0,
        ),
        # Imported, but no test folder carries its package or its name.
        (
            "apps/cli/src/metrics_book/commands/query.py",
            ["apps/cli"],
            {"checks/a", "dev/b", "slow/c", "slow/d", "root"},
            0,
        ),
        # Named by file name alone, by a test outside apps/cli: another file
        # of that name, so it is not reached.
        (
            "apps/cli/src/metrics_book/checks/access.py",
            ["apps/cli"],
            {"checks/a", "dev/b", "slow/c", "slow/d", "root"},
            0,
        ),
        # A package's __init__.py runs for every import of a module in it.
        (
            "apps/cli/src/metrics_book/checks/__init__.py",
            ["apps/cli"],
            {"checks/a", "dev/b", "slow/c", "slow/d", "root"},
            0,
        ),
        # Imported in a parenthesised list over several lines.
        (
            "apps/cli/src/metrics_book/checks/multi.py",
            ["apps/cli/tests/checks"],
            {"checks/a", "root"},
            3,
        ),
        # Only a test outside apps/cli imports it.
        (
            "apps/cli/src/metrics_book/checks/stack_only.py",
            ["apps/cli"],
            {"checks/a", "dev/b", "slow/c", "slow/d", "root"},
            0,
        ),
        # An apps/cli test names its file name but none imports it.
        (
            "apps/cli/src/metrics_book/checks/guard.py",
            ["apps/cli"],
            {"checks/a", "dev/b", "slow/c", "slow/d", "root"},
            0,
        ),
        # Data in a package folder that carries a test folder's name.
        (
            "apps/cli/src/metrics_book/checks/rules.json",
            ["apps/cli"],
            {"checks/a", "dev/b", "slow/c", "slow/d", "root"},
            0,
        ),
        # The PyPI readme plans no folder: the release runs them all.
        ("apps/cli/README.md", [], set(), 5),
        # A helper beside every test folder.
        (
            "apps/cli/tests/cli_support.py",
            ["apps/cli"],
            {"checks/a", "dev/b", "slow/c", "slow/d", "root"},
            0,
        ),
        # A script touches the folders of the tests that name it.
        (
            "apps/cli/scripts/named.py",
            ["apps/cli/tests/slow"],
            {"slow/c", "slow/d", "root"},
            2,
        ),
        (
            "apps/cli/scripts/lonely.py",
            ["apps/cli"],
            {"checks/a", "dev/b", "slow/c", "slow/d", "root"},
            0,
        ),
        # A fixture deep in a test folder touches that folder.
        (
            "apps/cli/tests/slow/fixtures/case.yaml",
            ["apps/cli/tests/slow"],
            {"slow/c", "slow/d", "root"},
            2,
        ),
        # Neither a folder nor a test: every security test, never fewer.
        (
            "apps/cli/src/metrics_book/commands/lonely.py",
            ["apps/cli"],
            {"checks/a", "dev/b", "slow/c", "slow/d", "root"},
            0,
        ),
        # A file that sets up the whole app.
        (
            "apps/cli/pyproject.toml",
            ["apps/cli"],
            {"checks/a", "dev/b", "slow/c", "slow/d", "root"},
            0,
        ),
    ],
)
def test_a_cli_change_plans_the_security_tests_of_the_folders_it_touches(
    tmp_path: Path, changed: str, areas: list[str], security: set[str], left: int
) -> None:
    result = make(tmp_path, FOLDERS, {changed: "changed = 1\n"})

    assert result["areas"] == areas
    assert planned_security(result) == {
        f"apps/cli/tests/{name}_security_test.py" for name in security
    }
    assert result["left_to_release"] == left
    text = proof_plan.render(result)
    assert ("only the release runs them" in text) == bool(left)
    # The plan lists each file it leaves to the release.
    unplanned = result["left_to_release_files"]
    assert isinstance(unplanned, list) and len(unplanned) == left
    assert all(f"\n  {path}" in text for path in unplanned)
    # The proof adds exactly the files the plan counts.
    extra = proof_plan.load("proof_tests").floor_files(tmp_path, ",".join(areas))
    assert set(extra) | planned_security(result) == planned_security(result)


@pytest.mark.parametrize(
    ("importers", "areas"),
    [
        (proof_plan.SHARED_MODULE - 1, ["apps/cli/tests/checks"]),
        (proof_plan.SHARED_MODULE, ["apps/cli"]),
    ],
)
def test_a_module_many_tests_import_plans_every_cli_folder(
    tmp_path: Path, importers: int, areas: list[str]
) -> None:
    wide = "from metrics_book.checks.wide import W\n"
    base = {
        **FOLDERS,
        "apps/cli/src/metrics_book/checks/wide.py": "W = 1\n",
        **{f"apps/cli/tests/dev/test_wide_{n}.py": wide for n in range(importers)},
    }

    result = make(
        tmp_path, base, {"apps/cli/src/metrics_book/checks/wide.py": "W = 2\n"}
    )

    assert result["areas"] == areas


def test_a_cli_change_beside_an_unplaced_file_still_plans_every_area(
    tmp_path: Path,
) -> None:
    result = make(
        tmp_path,
        FOLDERS,
        {
            "apps/cli/src/metrics_book/checks/lint.py": "A = 2\n",
            "unknown/place.txt": "x\n",
        },
    )

    assert result["areas"] == "all"
    assert result["left_to_release"] == 0
    assert len(planned_security(result)) == 5


def imported_modules(text: str) -> set[str]:
    """Every dotted name a test imports, in any form, or names in a string."""
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return set()
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names |= {alias.name for alias in node.names}
        elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
            names.add(node.module)
            names |= {f"{node.module}.{alias.name}" for alias in node.names}
        elif isinstance(node, ast.Constant) and isinstance(node.value, str):
            names.add(node.value)
    return names


def test_a_narrowed_plan_holds_every_cli_test_that_imports_the_module() -> None:
    """On the real tree: a change to any module of apps/cli plans each apps/cli
    test that imports it directly, or plans all of apps/cli.

    This proves the import detection and the __init__.py rule, not the whole
    narrowing rule: a test that reaches a module through another module, or
    drives a command without importing it, is outside what it checks."""
    root = Path(__file__).resolve().parents[4]
    sha = proof_plan.git(root, "rev-parse", "HEAD").strip()
    tree = proof_plan.Tree(root, sha)
    release = proof_plan.load("release")
    proof_tests = proof_plan.load("proof_tests")
    imports = {
        test: imported_modules(tree.read(test))
        for test in tree.tests
        if test.startswith(proof_plan.CLI_TESTS) and test.endswith(".py")
    }
    modules = [
        path
        for path in tree.files
        if path.startswith(proof_plan.CLI_SOURCE) and path.endswith(".py")
    ]
    assert len(modules) > 100
    missed: dict[str, list[str]] = {}
    for path in modules:
        picked = proof_plan.select(tree, release, proof_tests, [path])
        areas = picked["areas"]
        if areas is None or "apps/cli" in areas:
            continue
        location = proof_plan.python_location(path)
        assert location is not None
        dotted = location[1]
        readers = {
            test
            for test, names in imports.items()
            if any(name == dotted or name.startswith(f"{dotted}.") for name in names)
        }
        planned = set(picked["chosen"]) | set(picked["floor"])
        if readers - planned:
            missed[path] = sorted(readers - planned)
    assert not missed
