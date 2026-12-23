"""mb build stamps an image with a commit only when the image holds that commit.

The worker takes two images with one stamp for the same code, policy tags included.
"""

import json
import os
import subprocess
import sys
from collections.abc import Callable, Iterator, Mapping, Sequence
from pathlib import Path

import pytest
import testkit
from dev_support import FakeExecutor
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.dev.build_inputs import (
    READ_BY_MB,
    BuildContext,
    ignore_lines,
    refuse_uncommitted,
)
from metrics_book.dev.images import (
    CoreImages,
    base_images,
    build_images,
    project_build_commands,
)
from metrics_book.dev.process import SubprocessExecutor
from metrics_book.dev.workspace import locate

MODEL = "transform/models/orders.sql"
ANONYMOUS = "version: 1\nroles: [viewer]\n"


class RealGit(FakeExecutor):
    """The stand-in for docker, with the project's own git."""

    def capture(
        self,
        argv: Sequence[str],
        cwd: Path,
        env: Mapping[str, str] | None = None,
        **options: object,
    ) -> str:
        if argv[0] == "git":
            return SubprocessExecutor().capture(argv, cwd, env)
        return super().capture(argv, cwd, env)


def git(root: Path, *arguments: str) -> str:
    identity = ("-c", "user.name=Test", "-c", "user.email=test@example.com")
    return subprocess.run(
        ["git", *identity, *arguments],
        cwd=root,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


def commit_all(root: Path) -> None:
    git(root, "add", "--all")
    git(root, "commit", "--quiet", "--no-verify", "--message", "Change the project")


@pytest.fixture
def executor(monkeypatch: pytest.MonkeyPatch) -> FakeExecutor:
    fake = RealGit()
    monkeypatch.delenv("DOCKER_HOST", raising=False)
    monkeypatch.delenv("DOCKER_CONTEXT", raising=False)
    monkeypatch.setattr("metrics_book.commands.build.executor", fake)
    return fake


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = testkit.project(tmp_path / "acme", "acme", own_repository=True)
    for name, text in {
        MODEL: "select 1 as order_id\n",
        "README.md": "Acme\n",
        "brand/notes.txt": "Drawn in June\n",
    }.items():
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_text(text)
    commit_all(root)
    monkeypatch.chdir(root)
    return root


def build() -> tuple[int, dict[str, object]]:
    result = CliRunner().invoke(app, ["build", "--json"])
    return result.exit_code, json.loads(result.stdout)


def refused_files(executor: FakeExecutor) -> list[str]:
    code, document = build()
    assert code == 1, document
    refusals = document["refusals"]
    assert isinstance(refusals, list)
    (refusal,) = refusals
    assert refusal["code"] == "build.uncommitted_files"
    details = document["details"]
    assert isinstance(details, dict)
    files = details["files"]
    assert refusal["field"] == files[0] and refusal["value"] == len(files)
    assert all(name in refusal["rule"] for name in files)
    assert "Commit them" in refusal["suggestion"]
    assert executor.runs() == []
    return files


def write(name: str, text: str = "changed\n") -> Callable[[Path], None]:
    def change(root: Path) -> None:
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_text(text)

    return change


def staged(root: Path) -> None:
    write(MODEL)(root)
    git(root, "add", MODEL)


def staged_new_file(root: Path) -> None:
    write("transform/models/new.sql")(root)
    git(root, "add", "transform/models/new.sql")


def deleted(root: Path) -> None:
    (root / MODEL).unlink()


def hidden(mark: str) -> Callable[[Path], None]:
    def change(root: Path) -> None:
        git(root, "update-index", mark, MODEL)
        write(MODEL)(root)

    return change


def ignored(root: Path) -> None:
    (root / ".git/info/exclude").write_text("*.local.sql\n")
    write("transform/models/tags.local.sql")(root)


def repository_inside(root: Path) -> None:
    write("transform/models/inner/orders_inner.sql")(root)
    git(root / "transform/models/inner", "init", "--quiet")


@pytest.mark.parametrize(
    ("change", "files"),
    [
        (write(MODEL), [MODEL]),
        (staged, [MODEL]),
        (staged_new_file, ["transform/models/new.sql"]),
        (deleted, [MODEL]),
        (hidden("--skip-worktree"), [MODEL]),
        (hidden("--assume-unchanged"), [MODEL]),
        (write("transform/models/new.sql"), ["transform/models/new.sql"]),
        (ignored, ["transform/models/tags.local.sql"]),
        (repository_inside, ["transform/models/inner/orders_inner.sql"]),
        (write("terms/net sales.txt"), ["terms/net sales.txt"]),
        # No image's context has these; mb build reads them itself.
        (write("access/anonymous.yml", ANONYMOUS), ["access/anonymous.yml"]),
        (write("brand/notes.txt"), ["brand/notes.txt"]),
        (write("palettes/acme.txt"), ["palettes/acme.txt"]),
    ],
)
def test_a_file_the_commit_does_not_hold_stops_the_build(
    project: Path,
    executor: FakeExecutor,
    change: Callable[[Path], None],
    files: list[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The sample check on anonymous.yml has its own tests and refuses first.
    monkeypatch.setattr(
        "metrics_book.dev.images.require_sample_project", lambda root: ""
    )
    monkeypatch.setattr("metrics_book.commands.build.validate_project_build", id)
    change(project)

    assert refused_files(executor) == files


def test_a_committed_project_builds_whatever_lies_beside_it(
    project: Path, executor: FakeExecutor
) -> None:
    for name in (
        "README.md",
        "notes/todo.md",
        ".env.local",
        ".metrics_book/state/dev/note.txt",
        "transform/target/manifest.json",
        "transform/dbt_packages/dbt_utils/macro.sql",
        "transform/models/.DS_Store",
        "brand/.DS_Store",
        "pipelines/__pycache__/load.pyc",
        "semantic/notes.md",
    ):
        write(name)(project)

    code, document = build()

    assert code == 0, document
    assert len(executor.runs()) == 4
    tags = [call.argv[call.argv.index("--tag") + 1] for call in executor.runs()]
    head = git(project, "rev-parse", "HEAD")
    assert {tag.partition(":")[2] for tag in tags} == {head}


def test_committing_the_named_files_lets_the_build_through(
    project: Path, executor: FakeExecutor
) -> None:
    write(MODEL)(project)
    assert refused_files(executor) == [MODEL]

    commit_all(project)

    assert build()[0] == 0


def test_a_project_in_a_larger_repository_is_compared_alone(
    tmp_path: Path, executor: FakeExecutor, monkeypatch: pytest.MonkeyPatch
) -> None:
    outer = tmp_path / "outer"
    outer.mkdir()
    git(outer, "init", "--quiet")
    root = testkit.project(outer / "analytics", "acme")
    write("transform/models/beside.sql")(outer)
    commit_all(outer)
    write("transform/models/beside.sql", "select 2\n")(outer)
    monkeypatch.chdir(root)
    assert build()[0] == 0

    executor.calls.clear()
    write("terms/revenue.txt")(root)
    assert refused_files(executor) == ["terms/revenue.txt"]


def test_the_checkouts_own_index_is_left_as_it_was(
    project: Path, executor: FakeExecutor
) -> None:
    staged(project)
    before = git(project, "ls-files", "--stage")

    refused_files(executor)

    assert git(project, "ls-files", "--stage") == before


def test_a_git_that_never_refreshes_its_index_still_compares_the_contents(
    project: Path, executor: FakeExecutor
) -> None:
    git(project, "config", "diff.autoRefreshIndex", "false")
    assert build()[0] == 0

    executor.calls.clear()
    write(MODEL)(project)
    assert refused_files(executor) == [MODEL]


def test_a_long_list_is_cut_in_the_sentence_and_whole_in_the_details(
    project: Path, executor: FakeExecutor
) -> None:
    names = [f"transform/models/new_{number:02}.sql" for number in range(12)]
    for name in names:
        write(name)(project)

    code, document = build()

    assert code == 1
    refusals, details = document["refusals"], document["details"]
    assert isinstance(refusals, list) and isinstance(details, dict)
    assert details["files"] == names
    assert refusals[0]["rule"].endswith(" and 2 more")
    assert executor.runs() == []


def test_a_name_cannot_write_to_the_terminal() -> None:
    (refusal,) = refuse_uncommitted(["terms/a\x1b[2J.md"], "c" * 40).refusals

    assert refusal.field == "terms/a\\x1b[2J.md"
    assert "\x1b" not in refusal.rule


def test_mb_dev_up_builds_the_files_as_they_are(
    project: Path, executor: FakeExecutor
) -> None:
    write(MODEL)(project)

    build_images(locate(project), executor)

    assert len(executor.runs()) == 4


OPENED: list[str] = []
RECORDING = [False]


def _record(event: str, arguments: tuple[object, ...]) -> None:
    if RECORDING[0] and event == "open" and isinstance(arguments[0], str | os.PathLike):
        OPENED.append(os.path.abspath(os.fspath(arguments[0])))


@pytest.fixture
def opened() -> Iterator[list[str]]:
    """The files Python opens once the test sets RECORDING. A hook cannot be taken
    off, so one is added once and listens only then."""
    if not getattr(sys, "_mb_build_opens", False):
        sys.addaudithook(_record)
        sys._mb_build_opens = True  # type: ignore[attr-defined]
    OPENED.clear()
    yield OPENED
    RECORDING[0] = False


def test_every_file_a_build_reads_is_compared_with_the_commit(
    tmp_path: Path, opened: list[str]
) -> None:
    """A new file mb build reads must be in an image's context or in READ_BY_MB."""
    root = testkit.example(tmp_path / "example").resolve()
    git(root, "init", "--quiet")
    commit_all(root)
    RECORDING[0] = True
    workspace = locate(root)
    commands = project_build_commands(
        workspace,
        "0" * 40,
        CoreImages("api", "jobs"),
        base_images(root / "compose.yml"),
    )
    contexts = [
        BuildContext(
            ignore_lines(
                Path(argv[argv.index("--file") + 1] + ".dockerignore").read_text()
            )
        )
        for argv in commands
    ]

    read = {
        Path(name).relative_to(root).as_posix()
        for name in opened
        if Path(name).is_relative_to(root) and Path(name).is_file()
    }

    assert "stack.yml" in read and "compose.yml" in read
    assert {
        name
        for name in read
        if not any(context.holds(name) for context in contexts)
        and not name.startswith(tuple(READ_BY_MB))
        and not name.startswith((".git/", ".metrics_book/state/"))
    } == {
        # Checked with the project; no image holds anything made from them.
        "labels.yml",
        "perf/budgets.yml",
    }
