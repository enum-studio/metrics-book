"""mb init: make a new project."""

import shlex
from pathlib import Path
from typing import Annotated

import typer

from metrics_book.checks.changes import repository_root
from metrics_book.commands import DryRunOption, JsonOption
from metrics_book.init import FirstCommit, InitError, make_project, name_from_directory
from metrics_book.output import codes
from metrics_book.output.dry_run import files_under, preview
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import ProjectError
from metrics_book.project.codeowners import IDENTITY


@refusing("init", (codes.INIT_REFUSED, codes.INIT_NAME, codes.INIT_CODE_OWNER))
def command(
    path: Annotated[
        Path,
        typer.Argument(help="The folder to make the project in: new, or empty."),
    ],
    name: Annotated[
        str | None,
        typer.Option(
            "--name",
            help=(
                "The project's name, which names its images and its secrets "
                "keys: snake_case, up to 40 characters. Defaults to the "
                "folder's name in snake_case."
            ),
        ),
    ] = None,
    code_owner: Annotated[
        str,
        typer.Option(
            "--code-owner", help="The GitHub @handle or @org/team for CODEOWNERS."
        ),
    ] = "@your-github-handle",
    admin_email: Annotated[
        str | None,
        typer.Option(
            "--admin-email",
            help="First admin address; saved only in ignored local state.",
        ),
    ] = None,
    admin_provider: Annotated[
        str | None,
        typer.Option(
            "--admin-provider", help="Sign-in provider for the first admin address."
        ),
    ] = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Make a new project: its folders, stack.yml, compose.yml and AGENTS.md.

    stack.yml pins the project to this mb's core version, with the duckdb
    warehouse and the sops secrets provider. compose.yml is the core's stack,
    and the files under .metrics_book/ are the core's standards, the topic files
    that AGENTS.md points to and the files its stack binds; mb writes them, and
    they are never edited by hand. Unless the folder is already inside a Git
    repository, it becomes one, with the project as its first commit. With
    --dry-run the project is made in a scratch folder and the result holds the
    diff of every file it would write.

    --code-owner names the GitHub reviewer of sensitive paths in CODEOWNERS.
    A person must replace the default @your-github-handle before its rules work,
    and require code owner review on main. mb check refuses the default.
    Review controls who may write encrypted values.

    Example: mb init acme_metrics --name acme --json
    """
    if not IDENTITY.fullmatch(code_owner):
        raise refuse(
            codes.INIT_CODE_OWNER,
            "the code owner must be a GitHub @handle or @org/team",
            field="--code-owner",
            value=code_owner,
            suggestion="Use mb init --code-owner <your-github-handle> with your "
            "operator's real GitHub handle or team.",
        )
    if (admin_email is None) != (admin_provider is None):
        raise refuse(
            codes.USAGE_CONFLICT,
            "Use both bootstrap flags together.",
            field="admin_email",
            suggestion="Set --admin-email and --admin-provider, or omit both.",
            exit_code=2,
        )
    bootstrap = (
        (admin_email, admin_provider)
        if admin_email is not None and admin_provider is not None
        else None
    )
    project_name = name if name is not None else name_from_directory(path)
    try:
        if dry_run:
            (project, _), changed, diff = preview(
                path.resolve(),
                lambda copy: make_project(
                    copy, project_name, code_owner=code_owner, bootstrap=bootstrap
                ),
            )
            first_commit = None
            root = path.resolve()
        else:
            project, first_commit = make_project(
                path, project_name, code_owner=code_owner, bootstrap=bootstrap
            )
            root = project.root
            changed, diff = tuple(sorted(files_under(root))), ""
    except InitError as error:
        raise refuse(
            codes.INIT_REFUSED, str(error), field="path", value=str(path)
        ) from error
    except OSError as error:
        raise refuse(
            codes.INIT_REFUSED,
            f"{path}: {error.strerror or error}",
            field="path",
            value=str(path),
            suggestion="choose a folder you may create, such as ./acme",
        ) from error
    except ProjectError as error:
        raise refuse(
            codes.INIT_NAME,
            str(error),
            field="--name" if name else "name",
            value=project_name,
            suggestion=None if name else "set --name",
        ) from error

    details: dict[str, object] = {
        "root": str(root),
        "name": project.stack.name,
        "core": project.stack.core,
        "format": project.stack.format,
        "first_commit": first_commit.value if first_commit else None,
        "dry_run": dry_run,
    }
    if bootstrap is not None:
        details["next"] = shlex.join(
            [
                "mb",
                "access",
                "bootstrap",
                "--email",
                bootstrap[0],
                "--provider",
                bootstrap[1],
                "--json",
            ]
        )
    if dry_run:
        details["diff"] = diff
    lines = [
        f"Would make the project {project.stack.name} in {root}: {len(changed)} files."
        if dry_run
        else f"Made the project {project.stack.name} in {root}, "
        f"on core {project.stack.core}."
    ]
    match first_commit:
        case FirstCommit.MADE:
            lines.append("Committed it to a new repository on main.")
        case FirstCommit.NO_GIT_IDENTITY:
            lines.append(
                "Git has no identity to commit as, so the files are not "
                "committed: set user.name and user.email with git config, then "
                f"run git -C {root} add --all and git commit."
            )
        case FirstCommit.INSIDE_A_REPOSITORY:
            lines.append(
                f"It is inside the repository at {repository_root(root)}; "
                "mb init committed nothing."
            )
    if bootstrap is not None:
        lines.append(
            f"Next on the VM, through the operator environment: {details['next']}"
        )
    lines.append("Next: mb templates install ecommerce, to start from the template.")
    emit(
        "init",
        Result(changed=changed or (), details=details),
        json_output=json_output,
        text="\n".join(lines),
    )
