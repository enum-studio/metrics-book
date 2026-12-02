"""The jobs mbr runs: the core's in this package, the project's in its jobs/.

A job is a module named after it that defines `run(ctx: JobContext) -> None`.
"""

import importlib
import importlib.util
import pkgutil
from collections.abc import Callable
from pathlib import Path
from types import ModuleType
from typing import TYPE_CHECKING, Literal

if TYPE_CHECKING:
    from metrics_book_runner.context import JobContext

Job = Callable[["JobContext"], None]


class JobError(Exception):
    pass


def locate_job(name: str, project_root: Path) -> Literal["core", "project"]:
    """Where job name is, from module and file names alone: it imports no job,
    so a job whose code fails to import is still found."""
    core = {module.name for module in pkgutil.iter_modules(__path__)}
    # A leading underscore marks a module the project's jobs share, not a job.
    project = {
        path.stem
        for path in (project_root / "jobs").glob("*.py")
        if not path.stem.startswith("_")
    }
    if taken := sorted((core & project) - {"restore_test"}):
        raise JobError(
            f"the project's jobs/{taken[0]}.py takes the name of a core job; "
            "give it a name of its own"
        )
    if name in core:
        return "core"
    if name in project:
        return "project"
    known = ", ".join(sorted(core | project))
    raise JobError(f"there is no job {name!r}; the jobs are: {known}")


def find_job(name: str, project_root: Path) -> Job:
    if locate_job(name, project_root) == "core":
        module = importlib.import_module(f"{__name__}.{name}")
    else:
        module = project_module(name, project_root / "jobs" / f"{name}.py")
    run = getattr(module, "run", None)
    if not callable(run):
        raise JobError(f"job {name} defines no run(ctx) function")
    job: Job = run
    return job


def project_module(name: str, path: Path) -> ModuleType:
    spec = importlib.util.spec_from_file_location(f"project_jobs.{name}", path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    # The project's own code, so anything may go wrong in it, sys.exit() at
    # import included; mbr says what.
    try:
        spec.loader.exec_module(module)
    except (Exception, SystemExit) as error:
        raise JobError(
            f"the project's jobs/{name}.py could not be imported: "
            f"{type(error).__name__}: {error}"
        ) from error
    return module
