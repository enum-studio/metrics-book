from pathlib import Path
from typing import Annotated

import typer

from metrics_book.commands.access import answer
from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, refusing
from metrics_book.remote import JsonObject
from metrics_book.remote.access import apply_change, change_file
from metrics_book.remote.client import execute_read
from metrics_book.remote.options import DryRunOption, JsonOption, UrlOption

app = typer.Typer(
    help=(
        "Read and curate team homes. Agents do not run curation-changing commands "
        "unless a person tells them to. Writes require mb login --scopes access:write."
    )
)
teams = typer.Typer(help="Read teams or replace their ordered references as an admin.")
app.add_typer(teams, name="teams")
CURATION_CODES = (*codes.REMOTE_CODES, *codes.CURATION_CODES)
CURATION_CHANGE_RESULT_KEYS = (
    "applied",
    "actor",
    "revision",
    "affected_count",
    "changes",
    "diff",
)
ManageOption = Annotated[bool, typer.Option("--manage", help="Read editable slots.")]
RevisionOption = Annotated[
    str,
    typer.Option(
        "--expect-revision",
        help="Displayed revision; 0 means absent. Stale edits refuse.",
    ),
]


def _apply_curation_change(
    change: JsonObject, *, url: str | None, dry_run: bool
) -> Result:
    return apply_change(
        change,
        url=url,
        dry_run=dry_run,
        operation="change_team_curation",
        target="curation",
        hidden_keys=("heading", "items"),
        result_keys=CURATION_CHANGE_RESULT_KEYS,
    )


@app.command("home")
@refusing("curation home", CURATION_CODES)
def home(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """Read your resolved home and catalog fallback with metrics:read.

    Each team's section carries key_numbers: the curated metrics that lead
    your home while you have pinned none. A team with none leads with its
    home.teams list in shell.yml, which mb check validates.

    Example: mb curation home --json
    """
    answer("curation home", execute_read("get_own_home", url=url), json_output)


@teams.command("list")
@refusing("curation teams list", CURATION_CODES)
def list_teams(
    manage: ManageOption = False,
    limit: Annotated[int, typer.Option(help="Page size, from 1 to 200.")] = 50,
    cursor: Annotated[
        str | None, typer.Option(help="Cursor from the previous page.")
    ] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """List your visible teams; management requires read_access.

    The teams are the ones shell.yml declares with teams: on a group, in its
    order; --manage lists every one. A section with declared false is a home
    saved for a role that is no team: it can only be cleared.

    Example: mb curation teams list --manage --json
    """
    parameters = {"manage": str(manage).lower(), "limit": str(limit)}
    if cursor is not None:
        parameters["cursor"] = cursor
    answer(
        "curation teams list",
        execute_read("list_curated_teams", url=url, parameters=parameters),
        json_output,
    )


@teams.command("view")
@refusing("curation teams view", CURATION_CODES)
def view(
    role: str,
    manage: ManageOption = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read a team; --manage includes unavailable slots without their targets.

    Example: mb curation teams view finance --manage --json
    """
    answer(
        "curation teams view",
        execute_read(
            "get_curated_team",
            url=url,
            path_parameters={"role": role},
            parameters={"manage": str(manage).lower()},
        ),
        json_output,
    )


@teams.command("edit")
@refusing("curation teams edit", CURATION_CODES)
def edit(
    role: str,
    source: Annotated[
        Path,
        typer.Option(
            "--from",
            help="One-shot JSON: optional heading, items of {kind,target_name} "
            "(area, metric, report or page) or retained {id}. For a page, use a path "
            "without parameters, such as management/overview. Never a project file.",
        ),
    ],
    expect_revision: RevisionOption,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Replace heading and items directly with access:write. Never retries.

    ROLE is a team shell.yml declares; any other refuses with curation.unknown_team.
    After a lost reply, inspect teams view ROLE --manage and mb ops audit.
    Dry-run is local and redacted; authorization_checked is false.
    Database constraints return curation.invalid_home, including the 50-item cap.

    Example: mb curation teams edit finance --from home.json --expect-revision 1 --json
    """
    change = {
        "kind": "replace",
        "role": role,
        "revision": expect_revision,
        **change_file(
            source,
            field="from",
            message="Supply a JSON home payload.",
            suggestion="Use an object with optional heading and required items.",
            allowed_keys=frozenset({"heading", "items"}),
        ),
    }
    answer(
        "curation teams edit",
        _apply_curation_change(change, url=url, dry_run=dry_run),
        json_output,
    )


@teams.command("clear")
@refusing("curation teams clear", CURATION_CODES)
def clear(
    role: str,
    expect_revision: RevisionOption,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Clear directly with access:write. Repeated clears report no change.

    After a lost reply, inspect teams view ROLE --manage and mb ops audit.
    Dry-run sends no request and checks no authorization.

    Example: mb curation teams clear finance --expect-revision 1 --json
    """
    answer(
        "curation teams clear",
        _apply_curation_change(
            {"kind": "clear", "role": role, "revision": expect_revision},
            url=url,
            dry_run=dry_run,
        ),
        json_output,
    )


alert_editors = typer.Typer(
    help="Read or replace team alert editors as an admin. Agents do not run "
    "curation-changing commands unless a person tells them to. "
    "Writes need mb login --scopes access:write. Use set --clear to remove all editors."
)
app.add_typer(alert_editors, name="alert-editors")


@alert_editors.command("list")
@refusing("curation alert-editors list", CURATION_CODES)
def list_alert_editors(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """List every team shell.yml declares, its editors, counts and revision.

    A row with declared false is another role with editors or alerts from
    before. It gets a new editor only while it has alerts, which only an editor
    can remove.

    Example: mb curation alert-editors list --json
    """
    answer(
        "curation alert-editors list",
        execute_read("list_alert_editors", url=url),
        json_output,
    )


@alert_editors.command("set")
@refusing(
    "curation alert-editors set",
    (
        codes.USAGE,
        *CURATION_CODES,
        codes.ALERT_EDITORS_NOT_MEMBER,
        codes.ALERT_EDITORS_UNKNOWN_TEAM,
    ),
)
def set_alert_editors(
    role: str,
    expect_revision: RevisionOption,
    people: Annotated[
        list[str] | None,
        typer.Option(
            "--people",
            help="Editor email or ID; repeat for each person. Replaces the whole set.",
        ),
    ] = None,
    clear_editors: Annotated[
        bool,
        typer.Option(
            "--clear", help="Remove every editor; cannot be combined with --people."
        ),
    ] = False,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Replace alert editors atomically as an admin with access:write.

    Agents do not run curation-changing commands unless a person tells them to.
    Writes need mb login --scopes access:write. Use --clear to empty the set.
    Dry-run is local and redacted; authorization_checked is false.

    Example: mb curation alert-editors set finance --clear --expect-revision 0 --json
    """
    if (people is None) == (not clear_editors):
        raise refuse(
            codes.USAGE,
            "Choose editors or clear the set.",
            field="people",
            suggestion="Repeat --people EMAIL_OR_ID, or use --clear alone.",
            exit_code=2,
        )
    answer(
        "curation alert-editors set",
        apply_change(
            {"role": role, "revision": expect_revision, "people": list(people or [])},
            url=url,
            dry_run=dry_run,
            operation="set_alert_editors",
            target="curation",
            hidden_keys=("people",),
            result_keys=("applied", "actor", "revision", "diff"),
        ),
        json_output,
    )
