"""Compile reviewed Python package pins for the project's jobs images."""

from metrics_book.commands import DryRunOption, JsonOption, project_unusable
from metrics_book.output.refusal import Refusal
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import ProjectError, load_project
from metrics_book.python_packages_lock import compile_lock


@refusing(
    "python-packages-lock",
    tuple(
        f"python_packages.{code}"
        for code in (
            "input_missing",
            "uv_missing",
            "compile_failed",
            "architecture_differs",
            "invalid_requirement",
            "hash_required",
            "core_version",
            "unreadable",
            "local_version",
        )
    ),
)
def command(dry_run: DryRunOption = False, json_output: JsonOption = False) -> None:
    """Compile pipelines/requirements.in into a hash-locked requirements.lock.

    Find the project from any subfolder. Resolve with core constraints for the
    jobs image's Python version on Linux arm64 and amd64. Conflicting pins and
    architecture differences refuse without changing the lock. Create the input
    file first and install uv on PATH. Review the lock change in a pull request.
    Packages must be at least 24 hours old. Use uv 0.12.8 or newer;
    --no-config skips the workspace's required-version setting.

    --dry-run shows the lock diff and writes nothing to requirements.lock.
    --json prints one result with the diff, package count and target platforms.

    Example: mb python-packages-lock --json
    """
    try:
        project = load_project()
    except ProjectError as error:
        raise project_unusable(error) from error
    result = compile_lock(project.root, dry_run=dry_run)
    refusals = tuple(
        Refusal(
            *(
                str(finding[key])
                for key in ("code", "field", "value", "rule", "suggestion")
            )
        )
        for finding in result["refusals"]
    )
    changed = bool(result.get("changed"))
    emit(
        "python-packages-lock",
        Result(
            changed=("pipelines/requirements.lock",) if changed else (),
            refusals=refusals,
            details={
                key: value
                for key, value in result.items()
                if key not in {"changed", "refusals"}
            },
        ),
        json_output=json_output,
        text=f"{result.get('packages', 0)} packages; "
        + (
            "lock would change"
            if dry_run and changed
            else "lock changed"
            if changed
            else "lock unchanged"
        )
        + "\n"
        + str(result.get("diff", "")),
    )
