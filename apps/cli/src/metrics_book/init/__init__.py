"""mb init: a new project, in the layout of project format 1."""

import json
import re
import subprocess
from enum import StrEnum
from pathlib import Path

import yaml

from metrics_book import __version__
from metrics_book.assets import ASSETS
from metrics_book.checks.changes import ChangesError, repository_root
from metrics_book.dbt_packages import pinned_lock
from metrics_book.init.agent_configs import agent_config_files
from metrics_book.init.agents import agents_md
from metrics_book.init.compose import STACK, project_compose
from metrics_book.init.managed_lock import write_lock
from metrics_book.perf.format import format_rules
from metrics_book.project import (
    STACK_FILE,
    Project,
    ProjectError,
    load_project,
    parse_stack,
    parse_yaml,
)

# Files mb init copies from assets/project as they are, by where they go.
COPIED = {
    ".gitignore": "gitignore",
    ".claude/settings.json": "claude_settings.json",
    # The stack for Claude Code's preview browser: mb dev up on the port it gives.
    ".claude/launch.json": "claude_launch.json",
    "secrets.yml": "secrets.yml",
    "shell.yml": "shell.yml",
    "labels.yml": "labels.yml",
    "access/service_accounts.yml": "service_accounts.yml",
    "access/domains.yml": "domains.yml",
    "perf/budgets.yml": "perf/budgets.yml",
    "transform/packages.yml": "transform_packages.yml",
    "transform/macros/generate_schema_name.sql": "generate_schema_name.sql",
    "transform/macros/profiling.sql": "profiling.sql",
    "transform/macros/json_values.sql": "json_values.sql",
    "transform/seeds/dbt_project_evaluator_exceptions.csv": "evaluator_exceptions.csv",
}
# A model folder describes itself in a README.md (mb check warns without one),
# so the two folders every project has come with theirs, copied from assets/project.
MODEL_READMES = {
    "transform/models/README.md": "models/README.md",
    "transform/models/templates/README.md": "models/templates_README.md",
}
# The placeholder in assets/project/transform_dbt_project.yml for the project's name.
DBT_PROJECT_NAME = "PROJECT_NAME"

# The default access policies and their tests, copied whole into access/. The
# project owns them from then on (docs/decisions/access.md in the core).
ACCESS = ASSETS / "project" / "access"

# Folders that start empty; Git keeps a folder only while it holds a file.
FOLDERS = (
    "actions",
    "records",
    "connections",
    "alerts",
    "pipelines",
    "transform/tests",
    "semantic/models",
    "semantic/datasets",
    "semantic/apps",
    "terms",
    "pages",
    "jobs",
    "perf",
    "secrets",
)

STANDARDS = ".metrics_book/standards"
AGENT_TOPICS = ".metrics_book/agents"

FIRST_COMMIT_MESSAGE = "Start the project with mb init"


class InitError(Exception):
    pass


class FirstCommit(StrEnum):
    """Whether mb init committed the project, and if not, why not."""

    MADE = "made"
    NO_GIT_IDENTITY = "no_git_identity"
    INSIDE_A_REPOSITORY = "inside_a_repository"


def init_project(path: Path, name: str) -> Project:
    """Writes a new project into path, which must be missing or empty.

    stack.yml pins the core to this mb's version. Unless path is already
    inside a Git repository, as examples/ecommerce is inside the core's, the
    project gets a repository of its own with the project as its first commit.
    """
    project, _ = make_project(path, name)
    return project


def make_project(
    path: Path,
    name: str,
    *,
    code_owner: str = "@your-github-handle",
    bootstrap: tuple[str, str] | None = None,
) -> tuple[Project, FirstCommit]:
    """init_project, saying whether the project was committed."""
    root = path.resolve()
    if root.is_file():
        raise InitError(f"{root} is a file; mb init makes a project in a folder")
    if root.is_dir() and any(root.iterdir()):
        raise InitError(
            f"{root} is not empty; mb init makes a project in a new or empty folder"
        )
    # Nothing is written before the name is known to hold. Quoted, it is read as
    # one string and checked against the schema; unquoted, as stack.yml holds
    # it, it must read back as that same string.
    parse_stack(stack_yml(json.dumps(name), __version__))
    require_name_reads_as_text(name)

    copied = {
        target: (ASSETS / "project" / source).read_text()
        for target, source in COPIED.items()
    }
    files = {
        STACK_FILE: stack_yml(name, __version__),
        "AGENTS.md": agents_md(name),
        ".github/CODEOWNERS": (ASSETS / "project/codeowners")
        .read_text()
        .replace("{{owner}}", code_owner),
        **copied,
        "transform/package-lock.yml": pinned_lock(
            parse_yaml("transform/packages.yml", copied["transform/packages.yml"])
        ),
        **access_files(),
        "transform/dbt_project.yml": (ASSETS / "project/transform_dbt_project.yml")
        .read_text()
        .replace(DBT_PROJECT_NAME, name),
        **agent_config_files(name, __version__),
        **{f"{folder}/.gitkeep": "" for folder in FOLDERS},
        **{
            target: (ASSETS / "project" / source).read_text()
            for target, source in MODEL_READMES.items()
        },
        **managed_files(name),
    }
    for relative, text in files.items():
        write_file(root / relative, text)
    if bootstrap is not None:
        write_file(
            root / ".metrics_book/state/bootstrap.json",
            json.dumps({"email": bootstrap[0], "provider": bootstrap[1]}) + "\n",
        )
    (root / "backups").mkdir(mode=0o700)
    format_rules(root, write=True)
    write_lock(root, __version__)
    return load_project(root), commit_first(root)


def require_name_reads_as_text(name: str) -> None:
    """Refuses a name that stack.yml, which holds it unquoted, reads as a value.

    null, true and false, and in YAML 1.1 also yes, no, on and off, match the
    name pattern and are not text in a plain scalar. PyYAML reads YAML 1.1, a
    superset of what load_project treats as a value, so a name that comes
    back as text here does in load_project too.
    """
    if yaml.safe_load(stack_yml(name, __version__))["name"] != name:
        raise ProjectError(
            f"{STACK_FILE}: name is {json.dumps(name)}; YAML reads that word as "
            "a value and not as text, so a project cannot be called that"
        )


def commit_first(root: Path) -> FirstCommit:
    """Makes root a repository on main and commits all of it, unless it is in one.

    Without an identity to commit as, the repository is made and left empty:
    the files are written, and committing them is the user's to do.
    """
    try:
        repository_root(root)
        return FirstCommit.INSIDE_A_REPOSITORY
    except ChangesError:
        _git(root, "init", "--quiet", "--initial-branch=main")
    for identity in ("GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"):
        known = subprocess.run(
            ["git", "var", identity],
            cwd=root,
            capture_output=True,
            check=False,
            stdin=subprocess.DEVNULL,
        )
        if known.returncode != 0:
            return FirstCommit.NO_GIT_IDENTITY
    _git(root, "add", "--all")
    _git(root, "commit", "--quiet", "--message", FIRST_COMMIT_MESSAGE)
    return FirstCommit.MADE


def _git(root: Path, *arguments: str) -> None:
    completed = subprocess.run(
        ["git", *arguments],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
        stdin=subprocess.DEVNULL,
    )
    if completed.returncode != 0:
        raise InitError(
            f"git {' '.join(arguments)} failed in {root}: {completed.stderr.strip()}"
        )


def write_file(target: Path, text: str) -> None:
    """Writes text to target; a new file is 0644 whatever the umask, and a shell
    script is 0755.

    The postgres entrypoint runs an executable init script and sources any
    other into its own shell. mb check compares the host monitoring files'
    modes exactly, and Ubuntu's default umask 002 would leave them 0664. An
    existing file keeps its mode, as mb upgrade's write keeps it.
    """
    target.parent.mkdir(parents=True, exist_ok=True)
    created = not target.exists()
    target.write_text(text)
    if target.suffix == ".sh":
        target.chmod(0o755)
    elif created:
        target.chmod(0o644)


def access_files() -> dict[str, str]:
    """The default policies and their tests, by their path in the project."""
    return {
        f"access/{source.relative_to(ACCESS).as_posix()}": source.read_text()
        for source in sorted(ACCESS.rglob("*"))
        if source.is_file()
    }


def managed_files(name: str) -> dict[str, str]:
    """The files mb writes and rewrites in full, by their path in the project."""
    standards = sorted((ASSETS / "standards").glob("*.md"))
    topics = sorted((ASSETS / "agents").glob("*.md"))
    stack = sorted(path for path in (ASSETS / "stack").rglob("*") if path.is_file())
    return {
        "compose.yml": project_compose(name),
        "compose.warehouse_gateway.yml": project_compose(
            name, "compose.warehouse_gateway.yml"
        ),
        **{f"{STANDARDS}/{source.name}": source.read_text() for source in standards},
        **{f"{AGENT_TOPICS}/{source.name}": source.read_text() for source in topics},
        **{
            f"{STACK}/{source.relative_to(ASSETS / 'stack').as_posix()}": (
                source.read_text()
            )
            for source in stack
        },
    }


def name_from_directory(path: Path) -> str:
    """The folder's name in snake_case: acme-shop becomes acme_shop."""
    return re.sub(r"[^a-z0-9]+", "_", path.resolve().name.lower()).strip("_")


def stack_yml(name: str, core: str) -> str:
    return f"""\
# This project's stack: the core version it runs on, its warehouse, where its
# secrets come from, when its jobs run, how search embeds, and the checks it
# turns off. Project format 4; mb check validates it.
format: 4
name: {name}
core: {core}
warehouse:
  type: duckdb
  settings: {{}}
secrets:
  provider: sops
schedules:
  - job: chain
    cron: "0 * * * *"
    max_wait_seconds: 600
search:
  provider: openai
  model: text-embedding-3-large
sign_in:
  # The options the sign-in page shows, in this order: google, microsoft,
  # oidc and password. Each but password needs its client id and secret;
  # mb help sign_in says how.
  providers: []
checks:
  off: []
"""
