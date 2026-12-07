"""mb kit: the design kit's checks of a project's reports and custom blocks.

`mb kit check` runs the kit's file checks alone, as `mb brand check` runs the
brand's: every report (semantic/apps/**/*.html) and every blocks/*.js, for a
literal where a `--mb-` token belongs and a palette role used outside the
properties it may set (`mb help kit`). It reads files and writes nothing.
"""

from pathlib import Path

import typer

from metrics_book.checks.findings import render_finding
from metrics_book.commands import JsonOption, project_unusable
from metrics_book.kit import files_of
from metrics_book.kit.checks import check_file
from metrics_book.output import codes
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import ProjectError, load_project

app = typer.Typer(
    help="Check reports and custom blocks against the design kit.",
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
    .focus, .motion, kit.role.property and kit.file.encoding (a file that is not
    UTF-8).

    Example: mb kit check --json
    """
    try:
        root = load_project().root
    except ProjectError as error:
        raise project_unusable(error) from error
    files = files_of(root)
    findings = [
        finding.to_json()
        for path in files
        for finding in check_file(path, _shown(path, root))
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
