"""Projects as mb init makes them, optionally with a template installed."""

import os
import shutil
import stat
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import metrics_book
from metrics_book.init import FirstCommit, InitError, make_project
from metrics_book.templates.install import install_template
from metrics_book.templates.library import find_template, installed_templates
from testkit import cache

# A build started from a Git hook inherits the outer repository's index and
# directories; with them set, mb init would commit into that repository.
OUTER_REPOSITORY = ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR")
# Who commits the first commit of a cached project. Global and system Git
# config stay out, so nothing of the machine's lands in a shared entry.
GIT_ENVIRONMENT = {
    "GIT_CONFIG_GLOBAL": os.devnull,
    "GIT_CONFIG_NOSYSTEM": "1",
}
IDENTITY = {
    "GIT_AUTHOR_NAME": "Test",
    "GIT_AUTHOR_EMAIL": "test@example.com",
    "GIT_COMMITTER_NAME": "Test",
    "GIT_COMMITTER_EMAIL": "test@example.com",
}
CODE_OWNER = "@test-operator"
_SOURCES: dict[str, str] = {}
_BUILDING = threading.Lock()


def project(
    destination: Path,
    name: str = "acme",
    *,
    template: str | None = None,
    code_owner: str = CODE_OWNER,
    own_repository: bool = False,
) -> Path:
    """A copy of the project mb init makes called name, at destination.

    With template, the template is installed as mb templates install does it,
    left uncommitted, without dbt deps. The pristine project is built once per
    key: the name, the code owner, the template, every source file of mb and
    of the template, and uv.lock. Its Git repository comes along unless destination is
    already inside one, as mb init does; own_repository keeps it there too, for a
    test whose project must not see the enclosing repository. destination must be
    missing or empty.
    """
    if destination.exists() and any(destination.iterdir()):
        raise InitError(
            f"{destination} is not empty; mb init makes a project in a new or "
            "empty folder"
        )
    key = cache.digest(name, code_owner, template or "", _source_digest(template))

    def build(folder: Path) -> None:
        # The cache sits inside the checkout's repository; the ceiling makes
        # mb init give the project a repository of its own.
        with _environment(GIT_CEILING_DIRECTORIES=str(folder)):
            made, committed = make_project(folder / name, name, code_owner=code_owner)
        if committed is not FirstCommit.MADE:
            raise InitError(f"mb init did not commit {name}: {committed.name}")
        if template is not None:
            install_template(
                made,
                find_template(template),
                installed_templates(),
            )

    pristine = cache.entry("project", key, build) / name
    mode = stat.S_IMODE(destination.stat().st_mode) if destination.exists() else None
    nested = not own_repository and any(
        (parent / ".git").exists() for parent in destination.resolve().parents
    )
    shutil.copytree(
        pristine,
        destination,
        dirs_exist_ok=True,
        symlinks=True,
        ignore=shutil.ignore_patterns(".git") if nested else None,
    )
    if mode is not None:
        destination.chmod(mode)
    return destination


def _source_digest(template: str | None) -> str:
    # mb's source, this build code, the locked dependencies mb imports (dbt
    # writes the package lock) and the template's own files.
    sources = [
        Path(metrics_book.__file__).parent,
        Path(__file__).parent,
        cache.CHECKOUT / "uv.lock",
    ]
    if template is not None:
        folder = cache.CHECKOUT / "templates" / template
        if not folder.is_dir():
            raise InitError(f"no template folder {folder}")
        sources.append(folder)
    label = template or ""
    if label not in _SOURCES:
        _SOURCES[label] = cache.digest(sources)
    return _SOURCES[label]


def parse_project(root: Path) -> Path:
    """Copy a cached real dbt parse into the project's ignored target directory."""
    from metrics_book.dbt_rules.harness import dev_harness
    from metrics_book.definition_digest import definition_digest

    key = cache.digest(definition_digest(root), _source_digest(None))

    def build(folder: Path) -> None:
        with dev_harness(
            root / "transform", state=folder / "parse", timeout_seconds=60
        ) as harness:
            harness.dbt("parse")
            shutil.copyfile(harness.target / "manifest.json", folder / "manifest.json")

    parsed = cache.entry("dbt_parse", key, build) / "manifest.json"
    destination = root / "transform/target/manifest.json"
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(parsed, destination)
    return destination


@contextmanager
def _environment(**extra: str) -> Iterator[None]:
    """Sets the build's Git environment in os.environ for the block.

    os.environ belongs to the process, so threads take turns; pytest-xdist
    workers are processes, and cache.entry locks across them.
    """
    wanted = {**GIT_ENVIRONMENT, **IDENTITY, **extra}
    with _BUILDING:
        saved = {name: os.environ.get(name) for name in (*wanted, *OUTER_REPOSITORY)}
        for name in OUTER_REPOSITORY:
            os.environ.pop(name, None)
        os.environ.update(wanted)
        try:
            yield
        finally:
            for name, value in saved.items():
                if value is None:
                    os.environ.pop(name, None)
                else:
                    os.environ[name] = value
