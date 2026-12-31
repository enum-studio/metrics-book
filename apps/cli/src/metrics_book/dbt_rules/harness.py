"""A dbt project set up to be parsed, built or linted on a throwaway DuckDB.

The profile is the one metrics_book.dbt_profile writes, shared with dev_build.sh, so
any dbt project can be parsed, built or linted with or without the template.

Everything dbt writes goes to a temporary folder, so a check leaves nothing in the
repository except the verified `dbt_packages/` checkout. Read-only projects use
a private copy with fresh packages. Managed project checks
refuse missing or stale locks and never rewrite the reviewed lock.
"""

import fcntl
import os
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from sqlglot import exp

from metrics_book import duckdb_open, lake
from metrics_book.agent_evals.process import run_command
from metrics_book.checks.registry import CHECK_DEADLINE_SECONDS, check_deadline
from metrics_book.dbt_dotenv import NO_DOTENV
from metrics_book.dbt_packages import (
    package_git_environment,
    read_declarations,
    validate_installed,
    validate_lock,
)
from metrics_book.dbt_profile import (
    DEV_TARGET,
    DUCKDB_LOCK,
    Target,
    duckdb_target,
    write_profile,
)
from metrics_book.dbt_rules import sealed as sealed_plugin
from metrics_book.dbt_rules.downloads import core_checkout, downloads_environment
from metrics_book.dbt_rules.projects import dbt_project_of
from metrics_book.dbt_rules.rules import Document
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, refuse
from metrics_book.output.result import sentence
from metrics_book.project import STACK_FILE
from metrics_book.project.pipelines import RAW_LAKE_DATABASE
from metrics_book.project.syncs import safe_input

SAMPLE_DATA_SCRIPT = "load_sample_data.py"
# The template's dlt source, as mb templates install puts it in a project, and
# the loader of mb's own that reads it there.
INSTALLED_SAMPLE_SOURCE = "pipelines/sample_ecommerce"
SAMPLE_LOADER = "metrics_book.templates.sample_loader"
# What dev_build.sh loads, so a check sees the same rows on every run.
SAMPLE_SCALE = "0.1"
SAMPLE_END_DATE = "2026-10-24"
OUTPUT_TAIL_LINES = 25
# Set to "1", every harness of the process and its children runs sealed. The
# agent eval grader sets it for its file phase, so a check misclassified there
# that ran agent Jinja with `execute` on still cannot read or write a file
# outside its own lake, another check's private copy included.
SEALED_ENVIRONMENT = "MB_DBT_SEALED"


class HarnessError(Exception):
    def __init__(self, message: str, *, exit_code: int | None = None) -> None:
        super().__init__(message)
        self.tool_exit_code = exit_code

    @classmethod
    def failed(
        cls, what: str, output: str, *, exit_code: int | None = None
    ) -> "HarnessError":
        """what failed, with the end of the output it printed."""
        tail = "\n".join(output.rstrip().splitlines()[-OUTPUT_TAIL_LINES:])
        return cls(f"{what} failed:\n{tail}", exit_code=exit_code)


CHILD_BOUND_SUGGESTION = (
    "Remove compile-time warehouse queries or increase --timeout-seconds"
)


def run_end_suggestion() -> str:
    """The advice that would pass; raising the deadline only if it can be raised."""
    advice = (
        "The lint run reached its share of the check deadline: remove "
        "compile-time warehouse queries"
    )
    if check_deadline() < CHECK_DEADLINE_SECONDS:
        return (
            f"{advice} or set MB_CHECK_DEADLINE_SECONDS up to {CHECK_DEADLINE_SECONDS}"
        )
    return advice


class HarnessTimeoutError(HarnessError):
    def __init__(self, what: str, seconds: float, *, run_ended: bool = False) -> None:
        """run_ended: the run's end, not the per-child bound, was the bound."""
        self.refusal = Refusal(
            codes.DBT_CHILD_TIMEOUT,
            what,
            seconds,
            "A dbt or lint child must finish within its timeout in seconds",
            run_end_suggestion() if run_ended else CHILD_BOUND_SUGGESTION,
        )
        super().__init__(sentence(self.refusal))


def installed_pipelines(dbt_project: Path) -> Path | None:
    """The pipelines/ of the project dbt_project is in, if it has the sample source.

    A project without the template has no sample data, so there is nothing to load.
    """
    for directory in dbt_project.parents:
        if (directory / STACK_FILE).is_file():
            installed = directory / INSTALLED_SAMPLE_SOURCE
            return installed.parent if (installed / "__init__.py").is_file() else None
    return None


def raw_lake_beside(database: Path) -> Path:
    return database.parent / RAW_LAKE_DATABASE / f"{RAW_LAKE_DATABASE}.duckdb"


@dataclass(frozen=True)
class Harness:
    project: Path
    state: Path
    env: Mapping[str, str]
    timeout_seconds: float | None = None
    # When a run of children must be over, on clock(); a child gets the time left.
    end_seconds: float | None = None
    clock: Callable[[], float] = time.monotonic

    @property
    def database(self) -> Path:
        return self.state / "build.duckdb"

    @property
    def lake(self) -> Path:
        """The lake beside the build file, which the marts are built in."""
        return lake.folder_of(self.database)

    @property
    def raw_lake(self) -> Path:
        """A plain DuckDB file in place of the raw lake. Nothing loads into it
        here: it holds the empty tables of the sources that name the lake. A
        folder of its own, which a sealed DuckDB may open."""
        return raw_lake_beside(self.database)

    @property
    def target(self) -> Path:
        return self.state / "target"

    def child_bound(self) -> tuple[float | None, bool]:
        """Seconds the next child may run, and whether the run's end is that bound.

        The bound is None when nothing bounds the child. The clock is read once.
        """
        if self.end_seconds is None:
            return self.timeout_seconds, False
        left = self.end_seconds - self.clock()
        if self.timeout_seconds is None or left < self.timeout_seconds:
            return left, True
        return self.timeout_seconds, False

    def run(
        self, argv: Sequence[str], *, what: str, check: bool = True
    ) -> subprocess.CompletedProcess[str]:
        """Runs argv with the harness's environment, stdout and stderr merged.

        A non-zero exit raises HarnessError with the end of the output, unless the
        caller reads the exit code itself with check=False. A child is bounded by
        the smaller of timeout_seconds and the time left to end_seconds. One still
        running then is ended with its process group and raises
        HarnessTimeoutError, as does one that would start with no time left.
        """
        try:
            bound, run_ended = self.child_bound()
            if bound is None:
                completed = run_command(list(argv), self.project, dict(self.env))
            elif bound <= 0:
                raise HarnessTimeoutError(what, 0.0, run_ended=run_ended)
            else:
                try:
                    completed = run_command(
                        list(argv), self.project, dict(self.env), timeout=bound
                    )
                except subprocess.TimeoutExpired as error:
                    raise HarnessTimeoutError(
                        what, bound, run_ended=run_ended
                    ) from error
        except OSError as error:
            raise HarnessError(
                "DBT_TOOL_FAILED exit_code=unavailable "
                f"exception={type(error).__name__}"
            ) from error
        if completed.returncode in (-9, 137):
            raise SystemExit(137)
        completed.stdout += completed.stderr
        if check and completed.returncode != 0:
            raise HarnessError.failed(
                what, completed.stdout, exit_code=completed.returncode
            )
        return completed

    def dbt(
        self, *arguments: str, check: bool = True
    ) -> subprocess.CompletedProcess[str]:
        completed = self.run(
            [sys.executable, "-m", "dbt.cli.main", *arguments],
            what=f"dbt {arguments[0]}",
            check=check and arguments[0] != "deps",
        )
        if arguments[0] == "deps":
            completed.stdout = f"dbt deps exited {completed.returncode}"
            completed.stderr = ""
            if check and completed.returncode:
                raise HarnessError(completed.stdout, exit_code=completed.returncode)
        return completed

    def load_sample_rows(self) -> None:
        """Loads the template's sample data, where the project has any.

        In a project the template's source is in its own pipelines/, which mb's
        loader reads. A dbt project that is not in a project may have a loader of
        its own in scripts/.
        """
        pipelines = installed_pipelines(self.project)
        script = next(self.project.glob(f"scripts/{SAMPLE_DATA_SCRIPT}"), None)
        if pipelines is not None:
            loader = [sys.executable, "-m", SAMPLE_LOADER, "--source-root"]
            loader.append(str(pipelines))
            what = "the sample data loader"
        elif script is not None:
            loader = [sys.executable, str(script), "--warehouse", "duckdb"]
            what = script.name
        else:
            return
        self.run(
            [
                *loader,
                "--duckdb-path",
                str(self.database),
                "--scale",
                SAMPLE_SCALE,
                "--end-date",
                SAMPLE_END_DATE,
                "--pipelines-dir",
                str(self.state / "pipelines"),
            ],
            what=what,
        )

    def create_empty_sources(self, manifest: Document) -> None:
        in_lake: list[Any] = []
        in_build: list[Any] = []
        for source in manifest["sources"].values():
            # DuckDB reads a database's name in any case, and so does mb check.
            named = str(source.get("database")).casefold() == RAW_LAKE_DATABASE
            (in_lake if named else in_build).append(source)
        self._create_empty_tables(self.database, in_build)
        if in_lake:
            self._create_empty_tables(self.raw_lake, in_lake)

    def _create_empty_tables(self, database: Path, sources: list[Any]) -> None:
        with duckdb_open.connect(str(database)) as connection:
            for source in sources:
                schema, table = source["schema"], source["identifier"]
                if connection.execute(
                    "select 1 from information_schema.tables "
                    "where table_catalog = current_database() "
                    "and table_schema = ? and table_name = ?",
                    [schema, table],
                ).fetchone():
                    continue
                columns = source["columns"]
                missing = next(
                    (
                        name
                        for name, column in columns.items()
                        if not column["data_type"]
                    ),
                    None,
                )
                if not columns or missing is not None:
                    raise HarnessError(
                        f"{source['source_name']}.{source['name']}."
                        f"{missing or 'columns'}: declare the column "
                        "with data_type in sources.yml"
                    )
                # DDL cannot bind identifiers or types; build typed expressions so
                # source declarations cannot introduce extra SQL statements.
                connection.execute(
                    exp.Create(
                        this=exp.Table(db=exp.to_identifier(schema, quoted=True)),
                        kind="SCHEMA",
                        exists=True,
                    ).sql(dialect="duckdb")
                )
                connection.execute(
                    exp.Create(
                        this=exp.Schema(
                            this=exp.table_(table, db=schema, quoted=True),
                            expressions=[
                                exp.ColumnDef(
                                    this=exp.to_identifier(name, quoted=True),
                                    kind=exp.DataType.build(
                                        column["data_type"], dialect="duckdb"
                                    ),
                                )
                                for name, column in columns.items()
                            ],
                        ),
                        kind="TABLE",
                    ).sql(dialect="duckdb")
                )


@contextmanager
def _packages_lock(project: Path, end_seconds: float | None) -> Iterator[None]:
    # Hold the stable project directory inode through installation and reads.
    safe_input(project.parent, f"{project.name}/dbt_project.yml", optional=True)
    started = time.monotonic()
    deadline = end_seconds if end_seconds is not None else started + check_deadline()
    try:
        descriptor = os.open(project, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError as error:
        raise refuse(
            codes.PROJECT_UNUSABLE,
            "The project must be an existing directory, not a link",
            field=str(project),
            value=type(error).__name__,
            suggestion="Point at an existing project directory, not a link",
        ) from None
    try:
        while True:
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                waited = time.monotonic() - started
                if started + waited >= deadline:
                    raise refuse(
                        codes.DBT_PACKAGES_LOCKED,
                        "One run installs or reads a project's dbt_packages at a time",
                        field=str(project),
                        value=waited,
                        suggestion=f"Wait for the other check or test using {project}, "
                        "or run in your own worktree",
                    ) from None
                time.sleep(0.05)
        yield
    finally:
        os.close(descriptor)


@contextmanager
def dev_harness(
    project: Path,
    target: Target | None = None,
    *,
    state: Path | None = None,
    catalog: Path | None = None,
    timeout_seconds: float | None = None,
    end_seconds: float | None = None,
    sealed: bool = False,
) -> Iterator[Harness]:
    """The project with a dev profile on a DuckDB file, its packages installed.

    Sealed, its DuckDB runs with external access off and its configuration
    locked, and dbt runs no Python, as `SEALED_ENVIRONMENT` makes every harness."""
    sealed = sealed or os.environ.get(SEALED_ENVIRONMENT) == "1"
    project = dbt_project_of(project) or Path(os.path.abspath(project))
    managed_project = os.path.lexists(project.parent / STACK_FILE)
    if managed_project:
        safe_input(project.parent, STACK_FILE)
        validate_lock(project.parent)
    if (project / "dbt_packages").is_file():
        validate_installed(project)
    with (
        _packages_lock(project, end_seconds),
        nullcontext(str(state))
        if state
        else tempfile.TemporaryDirectory(prefix="mb-dbt-") as directory,
        downloads_environment(core_checkout()) as downloads,
    ):
        state = Path(directory)
        if managed_project and not os.access(project, os.W_OK):
            # A read-only checkout still gets freshly installed packages. No
            # pre-existing package code is trusted or made writable in place.
            snapshot = state / "project"
            shutil.copytree(
                project,
                snapshot / "transform",
                ignore=shutil.ignore_patterns(
                    ".git",
                    "dbt_packages",
                    ".metrics_book",
                    ".venv",
                    "node_modules",
                    ".env*",
                    "*.key",
                ),
            )
            shutil.copyfile(project.parent / STACK_FILE, snapshot / STACK_FILE)
            pipelines = installed_pipelines(project)
            if pipelines is not None:
                shutil.copytree(pipelines, snapshot / "pipelines")
            (snapshot / "transform").chmod(0o700)
            with dev_harness(
                snapshot / "transform",
                target,
                state=state / "check",
                catalog=catalog,
                timeout_seconds=timeout_seconds,
                end_seconds=end_seconds,
                sealed=sealed,
            ) as harness:
                yield harness
            return
        run_id = str(uuid.uuid4())
        harness = Harness(
            project=project.resolve(),
            timeout_seconds=timeout_seconds,
            end_seconds=end_seconds,
            state=state,
            env={
                **package_git_environment(),
                **downloads,
                "DBT_PROJECT_DIR": str(project.resolve()),
                "DBT_PROFILES_DIR": str(state),
                "DBT_TARGET_PATH": str(state / "target"),
                "DBT_LOG_PATH": str(state / "logs"),
                "DBT_SEND_ANONYMOUS_USAGE_STATS": "false",
                **NO_DOTENV,
                "PYTHONHASHSEED": "0",
                "RUNTIME__DLTHUB_TELEMETRY": "false",
                "MB_RUN_ID": run_id,
            },
        )
        moved = False
        if catalog is not None:
            shutil.copyfile(catalog, harness.database)
            # A catalog built with its marts comes with the lake beside it.
            built = lake.folder_of(catalog)
            if lake.catalog_of(built).is_file():
                lake.copy(built, harness.lake)
                moved = True
            raw = raw_lake_beside(catalog)
            if raw.is_file():
                harness.raw_lake.parent.mkdir(parents=True)
                shutil.copyfile(raw, harness.raw_lake)
        if target is None:
            harness.raw_lake.parent.mkdir(parents=True, exist_ok=True)
            duckdb_open.connect(str(harness.raw_lake)).close()
            target = duckdb_target(harness.database, moved=moved)
            attached = target["attach"]
            assert isinstance(attached, list)
            attached.append(
                {
                    "path": str(harness.raw_lake),
                    "alias": RAW_LAKE_DATABASE,
                    "read_only": True,
                }
            )
            lake.prepare(harness.lake, moved=moved)
            if sealed:
                # Untrusted Jinja stays in this file and the lake. The plugin
                # turns external access off and then locks DuckDB, so the
                # profile's own lock, and what it leaves open, come out.
                options = target["config_options"]
                assert isinstance(options, Mapping)
                target = {
                    **target,
                    "config_options": {
                        name: value
                        for name, value in options.items()
                        if name not in DUCKDB_LOCK
                    },
                    "plugins": [
                        {
                            "module": sealed_plugin.MODULE,
                            "config": {
                                "allowed_directories": [
                                    f"{harness.lake}/",
                                    f"{harness.raw_lake.parent}/",
                                ]
                            },
                        }
                    ],
                }
        elif sealed:
            raise refuse(
                codes.DBT_SEALED_TARGET,
                "a sealed harness compiles on its own DuckDB catalog, "
                "which only the harness can lock",
                field="target",
                value=None if target.get("type") is None else str(target["type"]),
                suggestion=(
                    "A sealed run compiles only on the harness's own DuckDB "
                    "catalog. Lint with a dialect that has no vendor function "
                    "list, or run without the catalog."
                ),
            )
        write_profile(state, target, DEV_TARGET)
        if (
            read_declarations(project)[0]
            and (managed_project or not (project / "dbt_packages").is_dir())
            and (not managed_project or (project / "package-lock.yml").is_file())
        ):
            if managed_project:
                dependencies = state / "dependencies" / "transform"
                dependencies.mkdir(parents=True)
                for name in (
                    "dbt_project.yml",
                    "packages.yml",
                    "dependencies.yml",
                    "package-lock.yml",
                ):
                    if (project / name).is_file():
                        shutil.copyfile(project / name, dependencies / name)
                harness.dbt("deps", "--project-dir", str(dependencies))
                if (dependencies / "package-lock.yml").read_bytes() != (
                    project / "package-lock.yml"
                ).read_bytes():
                    raise refuse(
                        codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
                        "dbt deps changed the reviewed lock",
                        field="transform/package-lock.yml",
                        suggestion="Run mb packages lock and review "
                        "the declaration variables.",
                    )
                (dependencies / "dbt_packages").mkdir(exist_ok=True)
                validate_installed(dependencies)
                installed = project / "dbt_packages"
                if installed.is_symlink():
                    installed.unlink()
                elif installed.exists():
                    shutil.rmtree(installed)
                shutil.move(
                    str(dependencies / "dbt_packages"), project / "dbt_packages"
                )
            else:
                harness.dbt("deps")
        if managed_project and (project / "dbt_packages").exists():
            validate_installed(project)
        yield harness
