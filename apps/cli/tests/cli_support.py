"""Helpers the CLI tests share. Fixtures stay in conftest.py; helpers live here,
since `conftest` is not a unique module name once two test folders have one."""

import json
import os
import shutil
import subprocess
import sys
import zipfile
from collections.abc import Sequence
from pathlib import Path
from typing import Any, NamedTuple

import pytest
import yaml
from docker_test_support import remove_image_tags
from test_rotation_support import rotation_cases as rotation_cases
from testkit import names

from metrics_book.checks.runner import Outcome
from metrics_book.dbt_packages import package_git_environment
from metrics_book.dev.test_resources import owned_arguments
from metrics_book.semantic_rules.aml import AmlBlock, Parser, resolve_files, tokenize

remove_images = remove_image_tags


def link_node_packages(
    package: Path, repo_root: Path, names: Sequence[str], source: Path
) -> None:
    """Gives package these installed packages of the core, and pnpm the core's pin.

    pnpm 11 installs before `exec` and prunes what its package.json does not
    name, so a link to the core's whole node_modules would empty the checkout.
    Each package is linked alone; Node resolves its dependencies from where the
    link points."""
    manager = json.loads((repo_root / "package.json").read_text())["packageManager"]
    manifest = package / "package.json"
    document = json.loads(manifest.read_text()) if manifest.exists() else {}
    manifest.write_text(json.dumps({**document, "packageManager": manager}) + "\n")
    bins = package / "node_modules/.bin"
    bins.mkdir(parents=True, exist_ok=True)
    for name in names:
        (package / "node_modules" / name).symlink_to(source / name)
        declared = json.loads((source / name / "package.json").read_text())["bin"]
        commands = {name: declared} if isinstance(declared, str) else declared
        for command, target in commands.items():
            (bins / command).symlink_to(Path("..", name, target))


def use_local_hub_packages(
    root: Path, hub_packages: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    config = root / "package-git-config"

    def setting(key: str, value: str) -> None:
        subprocess.run(
            ["git", "config", "--file", str(config), key, value],
            cwd=root,
            env=package_git_environment(),
            check=True,
            capture_output=True,
        )

    # The harness preserves this config file for every real dbt child process.
    setting("protocol.allow", "never")
    setting("protocol.file.allow", "always")
    setting("url.http://127.0.0.1:9/.insteadOf", "https://github.com/")
    entries = yaml.safe_load((hub_packages / "package-lock.yml").read_text())[
        "packages"
    ]
    for entry in entries:
        checkout = (hub_packages / "dbt_packages" / entry["name"]).as_uri()
        setting(f"url.{checkout}.insteadOf", entry["git"])
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(config))
    blocked = subprocess.run(
        ["git", "ls-remote", "https://github.com/dbt-labs/unlisted-package.git"],
        cwd=root,
        env=package_git_environment(),
        capture_output=True,
        text=True,
        check=False,
    )
    assert blocked.returncode != 0 and "transport 'http' not allowed" in blocked.stderr


def write_review_owner(root: Path) -> None:
    path = root / ".github/CODEOWNERS"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        (Path(__file__).parents[1] / "src/metrics_book/assets/project/codeowners")
        .read_text()
        .replace("{{owner}}", "@test-operator")
    )


def resource_prefix() -> str:
    checkout = Path(__file__).resolve().parents[3].name
    worker = os.environ.get("PYTEST_XDIST_WORKER", "main")
    return f"mb-{checkout}-{worker}"


def checkout_label(
    separator: str, root: Path | None = None, worker: str | None = None
) -> str:
    """This checkout and worker as one name of at most 40 characters, so a VM
    checkout named by a 40-character sha fits."""
    root = root or Path(__file__).resolve().parents[3]
    worker = worker or os.environ.get("PYTEST_XDIST_WORKER", "main")
    return names.label(
        "mb",
        names.checkout_id(root, separator),
        worker,
        separator=separator,
        limit=40,
    )


def dev_namespace() -> str:
    """This checkout and worker as an MB_DEV_NAMESPACE."""
    return checkout_label("-")


def project_name(root: Path | None = None, worker: str | None = None) -> str:
    """This checkout and worker as a project name."""
    return checkout_label("_", root, worker)


def read_aml(path: Path) -> tuple[AmlBlock, ...]:
    """One AML file read alone: its datasets' `relationship(...)` entries resolve
    only against the Relationship blocks in that file. A project's semantic
    folder is read with read_repo, which resolves them across every file."""
    return resolve_files([Parser(path, tokenize(path.read_text(), path)).read()])


def copy_core_checkout(source: Path, destination: Path) -> Path:
    """Give a real CLI build its own checkout identity without changing product tags."""
    tracked = subprocess.check_output(
        ["git", "ls-files", "-z"], cwd=source, env=package_git_environment(), text=True
    ).split("\0")
    for relative in filter(None, tracked):
        path = Path(relative)
        if any(part.startswith(".env") for part in path.parts) or path.suffix == ".key":
            continue
        original = source / path
        if not original.is_file() or original.is_symlink():
            continue
        target = destination / path
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(original, target)
    destination.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["git", "init", "--quiet"],
        cwd=destination,
        env=package_git_environment(),
        check=True,
    )
    subprocess.run(
        ["git", "fetch", "--quiet", "--depth=1", str(source), "HEAD"],
        cwd=destination,
        env=package_git_environment(),
        check=True,
    )
    subprocess.run(
        ["git", "update-ref", "HEAD", "FETCH_HEAD"],
        cwd=destination,
        env=package_git_environment(),
        check=True,
    )
    return destination


def semgrep_scan_path(repo_root: Path) -> Path:
    return (
        repo_root
        / ".metrics_book/state"
        / f"{resource_prefix()}-{os.environ['MB_CLI_RUN_ID']}-semgrep-scan"
    )


def minimal_compose() -> dict[str, Any]:
    core = Path(__file__).resolve().parents[3] / "stack/compose.yml"
    document = yaml.safe_load(core.read_text())
    return {
        "x-base-images": document["x-base-images"],
        "services": {"postgres": {"image": document["services"]["postgres"]["image"]}},
    }


def old_shape(document: dict[str, object]) -> dict[str, object]:
    """A JSON document without the result keys every command added beside its own."""
    added = {
        "command",
        "ok",
        "changed",
        "checks",
        "refusals",
        "error",
        "dry_run",
        "diff",
    }
    return {key: value for key, value in document.items() if key not in added}


REFUSAL_FIELDS = {"code", "field", "value", "rule", "suggestion"}


def assert_result(document: dict[str, Any]) -> None:
    """The result every command prints with --json: ok, changed, checks, refusals."""
    assert isinstance(document["command"], str)
    assert document["ok"] is (not document["refusals"])
    assert all(isinstance(path, str) for path in document["changed"])
    assert all(
        REFUSAL_FIELDS | {"passed"} <= set(check) for check in document["checks"]
    )
    assert all(set(refusal) == REFUSAL_FIELDS for refusal in document["refusals"])


def argv(command: str) -> list[str]:
    """A command line written as one string, for readable expectations."""
    return command.split()


def docker(*arguments: str) -> str:
    """The Docker CLI's output; a failure names the subcommand and its stderr."""
    result = subprocess.run(
        ["docker", *owned_arguments(arguments)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, f"docker {arguments[0]}: {result.stderr[-2000:]}"
    return result.stdout


def sweep_core_checkouts(state: Path) -> None:
    for root in state.glob("cli-core-*"):
        if not root.is_dir() or root.is_symlink():
            continue
        owner = root / "owner.pid"
        if not owner.exists():
            continue
        try:
            os.kill(int(owner.read_text()), 0)
        except (PermissionError, ValueError, FileNotFoundError):
            # An inaccessible owner or incomplete marker does not prove a dead run.
            continue
        except ProcessLookupError:
            from metrics_book.dev.identity import derive_dev_identity

            tag = derive_dev_identity(root, namespace="").project_name
            remove_images(
                f"metrics-book-api:{tag}",
                f"metrics-book-jobs:{tag}",
                checkout=state.parents[1],
            )
            shutil.rmtree(root)


class FakeRunner:
    """Stands in for the subprocess runner.

    Records each command and fails the ones that hold a word in `failing`.
    """

    def __init__(self) -> None:
        self.failing: set[str] = set()
        self.failure_output = "first line\nsecond line"
        self.calls: list[list[str]] = []
        self.directories: list[Path] = []

    def __call__(self, command: Sequence[str], cwd: Path) -> Outcome:
        self.calls.append(list(command))
        self.directories.append(cwd)
        if self.failing.intersection(command):
            return Outcome(1, self.failure_output)
        if command[0] == "semgrep":
            return Outcome(0, '{"results": [], "errors": []}')
        return Outcome(0, "all good")


class Repository:
    """A real Git repository in a temporary directory, on a branch called main."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.git("init", "--quiet", "--initial-branch=main")
        self.git("config", "user.name", "Test")
        self.git("config", "user.email", "test@example.com")
        self.git("config", "commit.gpgsign", "false")

    def git(self, *arguments: str) -> str:
        completed = subprocess.run(
            ["git", *arguments],
            cwd=self.root,
            env=package_git_environment(),
            capture_output=True,
            text=True,
            check=True,
        )
        return completed.stdout

    def write(self, name: str, text: str = "x\n") -> None:
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def commit(self, message: str = "commit") -> None:
        self.git("add", "--all")
        self.git("commit", "--quiet", "-m", message)


LEFTOVERS = {
    "dbt_packages",
    "target",
    "logs",
    "__pycache__",
    ".metrics_book",
    ".venv",
    "node_modules",
    ".DS_Store",
    ".claude",
    ".agents",
}
# What dbt leaves beside dbt_project.yml; a folder deeper with the name is an author's.
DBT_OUTPUTS = {"dbt_packages", "target", "logs"}


class Shipped(NamedTuple):
    wanted: set[str]
    """Every file under templates/ except what a build leaves and symlinks."""
    wheel: set[str]
    """The files the wheel holds under the package's templates/library, there."""
    path: Path
    sdist: set[str]
    """The files the sdist holds under its templates/, there."""


def installed_wheel(wheel: Path, target: Path) -> dict[str, str]:
    """An environment that runs mb from the wheel's own files on this test's locked
    Python, with the wheel unpacked into target.

    A pure Python wheel installs by unpacking, keeping the executable bit as uv and
    pip do. Installing it with uv instead resolves its dependencies against the
    index on every run, so the test's time and result would hang on the network
    and on what the index serves that day.
    """
    with zipfile.ZipFile(wheel) as archive:
        for info in archive.infolist():
            path = Path(archive.extract(info, target))
            if (info.external_attr >> 16) & 0o111:
                path.chmod(path.stat().st_mode | 0o111)
    environment = {**os.environ, "PYTHONPATH": str(target)}
    loaded = subprocess.run(
        [sys.executable, "-c", "import metrics_book; print(metrics_book.__file__)"],
        env=environment,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()
    assert Path(loaded).is_relative_to(target), loaded
    return environment


def under(names: list[str], prefix: str) -> set[str]:
    return {name.removeprefix(prefix) for name in names if name.startswith(prefix)}
