"""mb kit: the design kit (docs/specs/2026-12-07-design-kit.md).

`mb kit check` runs the kit's file checks alone, as `mb brand check` runs the
brand's: every report (semantic/apps/**/*.html), every blocks/*.js and every page, for a
literal where a `--mb-` token belongs and a palette role used outside the
properties it may set (`mb help kit`). It reads files and writes nothing.
`mb kit components` lists the components (K9) with the project's variants.
"""

from collections.abc import Iterable
from enum import StrEnum
from pathlib import Path
from typing import Annotated

import typer

from metrics_book.checks.findings import render_finding
from metrics_book.commands import JsonOption, project_unusable
from metrics_book.kit import render
from metrics_book.kit.block import version
from metrics_book.kit.checks import check_file
from metrics_book.kit.components import for_project
from metrics_book.kit.files import files_of
from metrics_book.kit.render import NAVIGATION, SPECIMEN
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import ProjectError, load_project

app = typer.Typer(
    help="The design kit: check reports and blocks, and list its components.",
    no_args_is_help=True,
)


@app.command("check")
@refusing(
    "kit check",
    (
        codes.PROJECT_UNUSABLE,
        codes.FILESYSTEM,
        codes.KIT_LITERAL_SIZE,
        codes.KIT_LITERAL_SPACE,
        codes.KIT_LITERAL_RADIUS,
        codes.KIT_LITERAL_SHADOW,
        codes.KIT_LITERAL_FONT,
        codes.KIT_LITERAL_WEIGHT,
        codes.KIT_LITERAL_FOCUS,
        codes.KIT_LITERAL_MOTION,
        codes.KIT_ROLE_PROPERTY,
        codes.KIT_CHART_STRETCHED,
        codes.KIT_COMPOSE_KPI_ROW,
        codes.KIT_COMPOSE_GLOW,
        codes.KIT_COMPOSE_PRIMARY,
        codes.KIT_FILE_ENCODING,
    ),
)
def check(json_output: JsonOption = False) -> None:
    """Run only the kit's file checks on every report and custom block.

    A literal, a misused role or a composition refuses, and the command exits 1. Each
    refusal carries `code`, `field` (the file, the line and the selector), `value`
    (the literal, the role or the count), `rule` and a `suggestion` naming the nearest
    token. The refusing codes: kit.literal.size, .space, .radius, .shadow, .font,
    .weight, .focus, .motion, kit.role.property, kit.chart.stretched,
    kit.compose.kpi_row (a page), kit.compose.glow (a report, block or page),
    kit.compose.primary (a report or block) and kit.file.encoding (a file that is not
    UTF-8, which the kit cannot check; save it as UTF-8). One is a warning and leaves
    the exit at 0: kit.variant.stale (a kit component's data- variant attribute in a
    report that differs from the look, with the look's value as the suggestion).
    With --json, `warnings` holds each warning with `file`, `line` and `what`
    besides its code, and `refusals_by_code` and `warnings_by_code` count them.
    `mb upgrade` rewrites an exact type-size or space literal to its token and
    lists every literal it leaves.

    Example: mb kit check --json
    """
    try:
        project = load_project()
    except ProjectError as error:
        raise project_unusable(error) from error
    root = project.root
    files = files_of(root)
    found = [
        finding
        for path in files
        for finding in check_file(path, _shown(path, root), project.stack.brand)
    ]
    findings = [finding.to_json() for finding in found if finding.warning]
    refused = [finding for finding in found if not finding.warning]
    result = Result(
        refusals=tuple(finding.refusal for finding in refused),
        details={
            "files": [_shown(path, root) for path in files],
            "refusals_by_code": _counts(f.refusal.code for f in refused),
            "warning_count": len(findings),
            "warnings_by_code": _counts(str(f["code"]) for f in findings),
            "warnings": findings,
        },
    )
    lines = [f"refused: {render_finding(f.to_json())}" for f in refused]
    lines += [f"warning: {render_finding(finding)}" for finding in findings]
    lines.append(
        f"{len(files)} files, {len(refused)} refused, {len(findings)} warnings"
    )
    emit("kit check", result, json_output=json_output, text="\n".join(lines))


def _counts(found: Iterable[str]) -> dict[str, int]:
    counts: dict[str, int] = {}
    for code in found:
        counts[code] = counts.get(code, 0) + 1
    return dict(sorted(counts.items()))


def _shown(path: Path, root: Path) -> str:
    return path.relative_to(root).as_posix()


@app.command("components")
@refusing("kit components", (*codes.BRAND, codes.PROJECT_UNUSABLE))
def components(json_output: JsonOption = False) -> None:
    """Every kit component with its class, variants, the project's chosen variant
    and its markup: the machine form of `mb help components`. A variant the look
    sets by a data attribute has `chosen` as the value to write; one a token
    carries has `chosen` as the token's value in light mode.

    Example: mb kit components --json
    """
    try:
        settings = load_project().stack.brand
    except ProjectError as error:
        raise project_unusable(error) from error
    found = for_project(settings)
    emit(
        "kit components",
        Result(details={"kit": version(), "components": found}),
        json_output=json_output,
        text="\n".join(
            f"{each['class']}: {each['use_for']}"
            + "".join(
                f" [{variant['attribute']}={variant['chosen']}]"
                for variant in each["variants"]
                if "attribute" in variant
            )
            for each in found
        ),
    )


class Size(StrEnum):
    """The four sizes of the kit render (metrics_book.kit.render.SIZES)."""

    WIDE = "1920x1080"
    DESKTOP = "1280x800"
    TABLET = "768x1024"
    PHONE = "375x812"


# The names the job keeps for what no page is, and the command that shoots each.
OWN_PREVIEWS = {
    SPECIMEN: "mb kit preview --specimen --json",
    NAVIGATION: "mb shell preview --json",
}
PREVIEW_CODES = (
    codes.KIT_PREVIEW_NO_STACK,
    codes.KIT_PREVIEW_FAILED,
    codes.KIT_PREVIEW_PENDING,
    codes.KIT_PREVIEW_SYMLINK,
    codes.PROJECT_UNUSABLE,
    codes.USAGE,
    codes.DEV_REFUSED,
    codes.DEV_CHAIN_RUNNING,
    codes.DEV_REMOTE_TARGET,
    codes.DEV_REQUEST_ID_INVALID,
    codes.DEV_RUN_FAILED,
    codes.DEV_RUN_PENDING,
    codes.DEV_RUN_STATUS_INVALID,
    codes.FILESYSTEM,
)
SizeOption = Annotated[
    list[Size] | None,
    typer.Option(
        "--size",
        help="One of the four sizes; repeat for more. Every size by default.",
    ),
]
TimeoutOption = Annotated[
    int,
    typer.Option(
        "--timeout",
        min=1,
        help="Seconds to wait for the chain, then again for the shots. By "
        "default the job's own budget, its wait for the api and a minute.",
    ),
]
RequestOption = Annotated[
    str | None,
    typer.Option(
        "--request",
        help="Wait for an earlier run instead of asking again: the request "
        "id a kit.preview.pending refusal names.",
    ),
]


@app.command("preview")
@refusing(
    "kit preview",
    (
        *render.CODES,
        codes.KIT_PREVIEW_TARGET,
        codes.USAGE_CONFLICT,
        *PREVIEW_CODES,
    ),
)
def preview_command(
    target: Annotated[
        str | None,
        typer.Argument(
            help="A page path, such as management/overview, or a report path "
            "as `mb help reports` names it. Leave it out with --specimen."
        ),
    ] = None,
    specimen: Annotated[
        bool,
        typer.Option(
            "--specimen",
            help="Shoot the kit's specimen instead: every component in the "
            "project's look (/kit-preview) and the sign-in page.",
        ),
    ] = False,
    size: SizeOption = None,
    timeout: TimeoutOption = render.WAIT_SECONDS,
    request: RequestOption = None,
    json_output: JsonOption = False,
) -> None:
    """Shoot a page or report on the local dev stack and measure it (K6 layer 2).

    Starts nothing: without a running stack it refuses kit.preview.no_stack
    with `mb dev up --json`. It runs the build chain as `mb dev run chain
    --wait` does, then the kit_preview job, which shoots 1920x1080, 1280x800,
    768x1024 and 375x812 in each mode brand.modes offers, as the stored
    previews' account and role. The job writes PNGs and measurements.json to a
    volume of the dev stack, and mb copies them into
    .metrics_book/state/kit-preview/<kind>-<target>/ and nothing else.

    Each finding has an `owner`. `project` findings are what the project's
    files draw (a report, a custom block, a page's own text) and refuse
    (exit 1); `core` findings are the app shell's own controls and charts,
    listed with severity info for the core to fix, and leave the exit code
    alone. A run still going when the wait ends refuses kit.preview.pending
    with `--request <id>` to wait for that same run.

    The render checks, each with the size, mode and CSS selector in `field`,
    the measured `value` and a `suggestion`:
    kit.render.contrast (under 4.5:1, or 3:1 for large text, named by role),
    .min_size (under 11 px, or 12 px in a paragraph), .zoom (overflow or cut
    text at 1280 with the type and leading tokens doubled), .chart_label (no
    accessible name, or no visible summary or table), .overflow (wider than
    the window), .clipped (text cut without an ellipsis), .tap (a control
    under 44 px at 375), .series (more than eight) and .error (a console
    error or refused request, redacted). --json lists every PNG with its
    size and mode, and every measurement. Read the PNGs before saying the
    work looks right.

    --specimen shoots the kit's own sheet, /kit-preview, with every component
    and its states in the project's look and fixed sample text, and the api's
    sign-in page at /sign-in, as anyone opens it, at the same sizes and modes.
    It needs no page or report: a target with --specimen is a usage error
    (exit 2). Its PNGs are kit-<size>-<mode>.png and sign-in-<size>-<mode>.png
    under .metrics_book/state/kit-preview/specimen/, each PNG and finding with
    `page` kit or sign_in. Every specimen finding is the core's (owner core):
    the specimen shows what the project's look does to the core's components.

    Example: mb kit preview management/overview --json
    Example: mb kit preview --specimen --json
    """
    if specimen and target is not None:
        raise refuse(
            codes.USAGE_CONFLICT,
            "--specimen shoots the kit's own pages, so it takes no page or report",
            field="target",
            value=target,
            suggestion="mb kit preview --specimen --json",
            exit_code=2,
        )
    if not specimen and target is None:
        raise refuse(
            codes.USAGE,
            "name a page or report to shoot, or pass --specimen",
            field="target",
            value="",
            suggestion="mb kit preview --specimen --json",
            exit_code=2,
        )
    if target in OWN_PREVIEWS:
        raise refuse(
            codes.KIT_PREVIEW_TARGET,
            "The target must be a page path or a report path of this project; "
            "the core's own previews have a command each.",
            field="target",
            value=str(target),
            suggestion=OWN_PREVIEWS[str(target)],
        )
    run_preview(
        "kit preview",
        SPECIMEN if specimen else str(target),
        "the specimen" if specimen else str(target),
        size,
        timeout=timeout,
        request=request,
        json_output=json_output,
    )


def run_preview(
    command: str,
    target: str,
    shown: str,
    size: list[Size] | None,
    *,
    timeout: int,
    request: str | None,
    json_output: bool,
    asked_with: str | None = None,
) -> None:
    """Shoot and measure the target, then print it: the project's findings refuse,
    the core's and the notes are listed. mb kit preview, mb shell preview and
    mb page preview --width share it."""
    from metrics_book.commands.dev import executor, stack_refused, workspace_here
    from metrics_book.dev import DevError
    from metrics_book.kit.preview import (
        NOT_DRAWN,
        core_findings,
        note_findings,
        preview,
        refusals,
    )

    workspace = workspace_here()
    try:
        document = preview(
            workspace,
            executor,
            target,
            [each.value for each in size or ()],
            timeout=timeout,
            request=request,
            asked_with=asked_with,
        )
    except DevError as error:
        raise stack_refused(error) from error
    found = refusals(document)
    core = core_findings(document)
    notes = note_findings(document)
    project_count = max(_count(document.get("project_count"), len(found)), len(found))
    core_count = _count(document.get("core_count"), len(core))
    note = (
        f"{core_count} findings are the core's to fix, not this project's: "
        "listed with owner core and severity info."
        if core_count
        else ""
    )
    if found:
        raise RefusalError(
            found,
            f"{project_count} render findings on {shown}"
            + (f"; {note}" if note else ""),
            details=document,
        )
    pngs = document["pngs"]
    paths = [
        str(png["path"])
        for png in (pngs if isinstance(pngs, list) else [])
        if isinstance(png, dict)
    ]
    emit(
        command,
        Result(details=document),
        json_output=json_output,
        text="\n".join(
            [
                *paths,
                *(
                    f"core (info): {each['code']} {each['size']} {each['mode']} "
                    f"{each['field']}: {each['rule']}"
                    for each in core
                ),
                *(
                    f"note: {each['code']} {each['size']}: {each['rule']}"
                    for each in notes
                ),
                *([note] if note else []),
                *(
                    [f"not drawn: {NOT_DRAWN['rule']} {NOT_DRAWN['suggestion']}"]
                    if "not_drawn" in document
                    else []
                ),
                f"{shown}: no render findings of this project's. Read the PNGs above.",
            ]
        ),
    )


def _count(value: object, listed: int) -> int:
    """The job's own count, which the capped list may fall short of."""
    return value if isinstance(value, int) and not isinstance(value, bool) else listed
