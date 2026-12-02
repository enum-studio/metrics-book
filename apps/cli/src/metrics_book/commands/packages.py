"""Write reviewed dbt Git pins without resolving mutable release tags."""

from pathlib import Path
from typing import Annotated

import typer

from metrics_book.commands import DryRunOption, JsonOption, project_unusable
from metrics_book.dbt_packages import (
    PACKAGE_LOCK,
    pinned_lock,
    read_declarations,
    read_package,
    read_package_yaml,
    validate_lock,
)
from metrics_book.output import codes
from metrics_book.output.dry_run import atomic_applied, preview
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import ProjectError, as_refusal, load_project
from metrics_book.project.syncs import safe_input

app = typer.Typer(no_args_is_help=True)


@app.callback()
def main() -> None:
    """Maintain the dbt package lock covered by a sync's reviewed digest."""


@app.command("lock")
@refusing(
    "packages lock",
    (
        codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
        codes.SYNC_PACKAGE_LOCK_UNTRACKED,
        codes.PROJECT_UNUSABLE,
        *codes.SHARED,
    ),
)
def lock(
    project: Annotated[
        Path | None,
        typer.Option(
            "--project", help="A folder in the project. Default: the working directory."
        ),
    ] = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Write core Git pins for known packages and retain reviewed unknown pins.

    Hub declarations stay in packages.yml. Unknown packages need a manually
    reviewed Git lock first. Nothing changes unless the entire lock passes.
    Commit the resulting lock for fresh review before building a sync image.

    Example: mb packages lock --dry-run --json
    """
    try:
        root = load_project(project).root
        if dry_run:
            count, changed, diff = preview(root, _write_lock)
            details: dict[str, object] = {"dry_run": True, "diff": diff}
        else:
            count, changed = atomic_applied(root, _write_lock)
            details = {"dry_run": False}
    except ProjectError as error:
        raise project_unusable(error) from error
    emit(
        "packages lock",
        Result(changed=changed, details={**details, "packages": count}),
        json_output=json_output,
        text=f"{'Would lock' if dry_run else 'Locked'} {count} dbt packages.",
    )


def _write_lock(root: Path) -> int:
    try:
        declarations, source = read_declarations(root / "transform")
    except ProjectError as error:
        raise as_refusal(
            error, code=codes.SYNC_PACKAGE_CONTENTS_UNPINNED, exit_code=1
        ) from error
    path = safe_input(root, PACKAGE_LOCK, optional=True)
    previous = read_package(path) if path.is_file() else ""
    text = pinned_lock(
        declarations,
        previous,
        render=source != "dependencies.yml",
    )
    if not declarations.get("packages"):
        retained = (
            read_package_yaml(PACKAGE_LOCK, previous).get("packages", [])
            if previous
            else []
        )
        if retained:
            raise refuse(
                codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
                "Retained packages have no declaration",
                field=PACKAGE_LOCK,
                value="invalid",
                suggestion="Remove the unused package-lock.yml, or restore "
                "and review its declarations before running mb packages lock.",
            )
        return 0
    path.write_text(text)
    validate_lock(root)
    return len(read_package_yaml(PACKAGE_LOCK, text)["packages"])
