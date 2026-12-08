"""mb kit: the design kit (docs/specs/2026-12-07-design-kit.md).

`mb kit check` runs the kit's file checks alone, as `mb brand check` runs the
brand's: every report (semantic/apps/**/*.html), every blocks/*.js and every page, for a
literal where a `--mb-` token belongs and a palette role used outside the
properties it may set (`mb help kit`). It reads files and writes nothing.
`mb kit components` lists the components (K9) with the project's variants.
"""

from pathlib import Path

import typer

from metrics_book.checks.findings import render_finding
from metrics_book.commands import JsonOption, project_unusable
from metrics_book.kit.block import version
from metrics_book.kit.checks import check_file
from metrics_book.kit.components import for_project
from metrics_book.kit.files import files_of
from metrics_book.output import codes
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import ProjectError, load_project

app = typer.Typer(
    help="The design kit: check reports and blocks, and list its components.",
    no_args_is_help=True,
)


@app.command("check")
@refusing("kit check", (codes.PROJECT_UNUSABLE, codes.FILESYSTEM))
def check(json_output: JsonOption = False) -> None:
    """Run only the kit's file checks on every report and custom block.

    Each finding is a warning until the next major version, so the command exits
    0 with findings. With --json, `warnings` holds each with `file`, `line`,
    `what`, `code`, `field` (the file, the line and the selector), `value` (the
    literal or the role), `rule` and a `suggestion` naming the nearest token.
    The codes: kit.literal.size, .space, .radius, .shadow, .font, .weight,
    .focus, .motion, kit.role.property, kit.compose.kpi_row (a page),
    kit.compose.glow (a report, block or page) and kit.compose.primary (a report
    or block; `value` is the count), kit.file.encoding (a file that is not
    UTF-8) and kit.variant.stale (a kit component's data- variant attribute in a
    report that differs from the look, with the look's value as the suggestion).

    Example: mb kit check --json
    """
    try:
        project = load_project()
    except ProjectError as error:
        raise project_unusable(error) from error
    root = project.root
    files = files_of(root)
    findings = [
        finding.to_json()
        for path in files
        for finding in check_file(path, _shown(path, root), project.stack.brand)
    ]
    counts: dict[str, int] = {}
    for finding in findings:
        code = str(finding["code"])
        counts[code] = counts.get(code, 0) + 1
    result = Result(
        details={
            "files": [_shown(path, root) for path in files],
            "warning_count": len(findings),
            "warnings_by_code": dict(sorted(counts.items())),
            "warnings": findings,
        }
    )
    lines = [f"warning: {render_finding(finding)}" for finding in findings]
    lines.append(f"{len(files)} files, {len(findings)} warnings")
    emit("kit check", result, json_output=json_output, text="\n".join(lines))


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
