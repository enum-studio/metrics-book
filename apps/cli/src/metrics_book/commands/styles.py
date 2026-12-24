"""mb styles: the classes of the project's styles.css and where each is used
(docs/specs/2026-12-18-page-layouts.md, L3 and L6). It reads and never writes:
the file is the interface."""

from dataclasses import asdict

from metrics_book.commands import JsonOption, project_unusable
from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.model import DEFAULTS
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.output.result import Result, emit, refusing, sentence
from metrics_book.palettes.resolve import PaletteError, resolve_project
from metrics_book.project import ProjectError, find_root
from metrics_book.project.layouts import FOLDER, load_layouts
from metrics_book.project.pages import load_pages
from metrics_book.project.styles import (
    FILE,
    STYLE_CODES,
    check_styles,
    class_notes,
    layout_uses,
    page_uses,
    refusal,
)


@refusing(
    "styles",
    (
        codes.REPOSITORY_NOT_FOUND,
        codes.PROJECT_UNUSABLE,
        *STYLE_CODES,
        codes.PALETTE_UNKNOWN,
        codes.PALETTE_INVALID,
        codes.PALETTE_CYCLE,
        codes.PALETTE_ROLE_MISSING,
        codes.CONVENTIONS_INVALID,
        codes.CONVENTIONS_UNKNOWN,
        codes.CONVENTIONS_FIXED,
        codes.CONVENTIONS_CONFLICT,
        codes.CONVENTIONS_EXCEPTION_INVALID,
    ),
)
def command(json_output: JsonOption = False) -> None:
    """List each class styles.css defines and what uses it.

    styles.css holds the project's own classes, which a page, section, block,
    row, column or part takes with `class: <name>`. The notes name a rule that
    sets what the kit sets on the same element (styles.overrides_kit) and a class
    nothing uses (styles.class_unused). Neither fails mb check. A file mb check
    refuses is refused here with the same codes. See mb help styles.

    Example: mb styles --json
    """
    try:
        root = find_root()
        uses = [
            *(
                use
                for page in load_pages(root)
                for use in page_uses(f"pages/{page.path}.yml", page.document)
            ),
            *(
                use
                for name, document in load_layouts(root).items()
                for use in layout_uses(f"{FOLDER}/{name}.yml", document)
            ),
        ]
    except ProjectError as error:
        raise project_unusable(error) from error
    loaded = load_conventions(root)
    try:
        palette = resolve_project(root)[1]
    except (PaletteError, ProjectError) as error:
        raise project_unusable(error, field="palette") from error
    sheet, problems = check_styles(
        root, palette, loaded.conventions if loaded else DEFAULTS
    )
    if problems:
        raise RefusalError([refusal(each) for each in problems])
    defined = sheet.classes() if sheet else {}
    used = {
        name: [
            f"{use.file}:{'.'.join(map(str, use.where))}"
            for use in uses
            if name in use.names
        ]
        for name in defined
    }
    notes = [refusal(each) for each in class_notes(sheet, uses)] if sheet else []
    emit(
        "styles",
        Result(
            details={
                "file": FILE if sheet else None,
                "classes": [
                    {"name": name, "line": line, "used_by": used[name]}
                    for name, line in defined.items()
                ],
                "notes": [asdict(note) for note in notes],
            }
        ),
        json_output=json_output,
        text="\n".join(
            [
                *(
                    f".{name} (line {line}): {', '.join(used[name]) or 'not used'}"
                    for name, line in defined.items()
                ),
                *(f"note: {sentence(note)}" for note in notes),
            ]
        )
        or f"No {FILE}. mb help styles says how to start one.",
    )
