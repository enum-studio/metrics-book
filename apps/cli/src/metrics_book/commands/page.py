"""Create and inspect page definitions in the project."""

import difflib
import os
import re
import shlex
import time
from collections.abc import Mapping
from dataclasses import asdict, dataclass
from difflib import unified_diff
from pathlib import Path
from typing import Annotated, Any, Literal

import typer
import yaml

from metrics_book.brand.assets import ensure_inside, safe_write
from metrics_book.commands import DryRunOption, JsonOption, project_unusable
from metrics_book.commands.kit import (
    PREVIEW_CODES,
    RequestOption,
    Size,
    TimeoutOption,
    run_preview,
)
from metrics_book.commands.reports import download_preview
from metrics_book.conventions.load import load_conventions
from metrics_book.kit import render
from metrics_book.output import codes
from metrics_book.output.dry_run import atomic_applied, preview
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.page_about import MAX_QUESTIONS, applying
from metrics_book.page_catalog import EXPORTS
from metrics_book.project import ProjectError, load_project, parse_yaml, validate
from metrics_book.project.layouts import pages_layouts
from metrics_book.project.pages import (
    Page,
    entity_label,
    entity_parameter,
    load_pages,
    load_shell,
    page_filters,
)
from metrics_book.quality.templates import Documentation
from metrics_book.remote.client import remote_client
from metrics_book.remote.contracts import JsonObject, json_value
from metrics_book.remote.options import UrlOption
from metrics_book.remote.query_results import csv_destination, existing_output

app = typer.Typer(
    help=(
        "Create and list project page definitions.\n\n"
        "A waterfall follows a dated count through signed steps. See its schema and "
        "example with mb blocks list --json.\n\n"
        "Guides are pages with kind: guide. Their blocks: prose (markdown with "
        "[[metric]] links), equation (a tree root's sum), bridge (a metric with "
        "sum edges in metric_tree.yml, as signed lines with shares), drivers (a "
        "metric with a product edge: one paragraph on why it moved, with each "
        "product term's share of the change in proportion to its log change, "
        "then its influences edges as What moves it), areas, metrics, "
        "metric_card and naming. Mark the one shell.yml group that is the "
        "Metrics Book with book: true; its pages in order are the guides. "
        "Reading time is computed, never written (prose 200 words a minute, "
        "equation 20 s, bridge and drivers 40 s, areas, metric_card and naming "
        "60 s, 10 s a card shown). mb check refuses with pages.book_too_long "
        "when the book group's guides total over 11 minutes and "
        "pages.area_too_long when one area page runs over 4 minutes. "
        "mb book coverage lists the metrics no guide names."
    ),
    no_args_is_help=True,
)
PAGE_CODES = (
    codes.PROJECT_UNUSABLE,
    codes.PAGES_ABOUT_MISSING,
    codes.PAGES_ABOUT_REPEATED,
    codes.PAGES_ABOUT_TOO_MANY,
    codes.PAGES_ABOUT_UNKNOWN_SECTION,
    codes.PAGES_EXISTS,
    codes.PAGES_SUBPAGE_ENTITY,
    codes.PAGES_SUBPAGE_NESTED,
    codes.PAGES_SUBPAGE_ORPHAN,
    codes.PAGES_SUBPAGE_UNLISTED,
    codes.TRANSACTION_BUSY,
    codes.TRANSACTION_ROLLBACK_FAILED,
    codes.FILESYSTEM,
    codes.SYMLINK,
    codes.OUTSIDE_PROJECT,
)

# What the refusal suggests for an answer that was not given.
EXAMPLES = {
    "question": "Which partners grow?",
    "decision": "Who gets more space.",
    "action": "The partner manager calls them.",
}


def _root() -> Path:
    try:
        return load_project().root
    except ProjectError as error:
        raise project_unusable(error) from error


@app.command("add")
@refusing("page add", PAGE_CODES)
def add_page(
    path: Annotated[
        str, typer.Argument(help="Page path under pages/; the .yml suffix is optional.")
    ],
    title: Annotated[str, typer.Option("--title", help="The page title.")],
    question: Annotated[
        list[str] | None,
        typer.Option(
            "--question", help="A question the report answers; repeat up to four times."
        ),
    ] = None,
    decision: Annotated[
        list[str] | None,
        typer.Option(
            "--decision", help="The decision each question helps with, in order."
        ),
    ] = None,
    action: Annotated[
        list[str] | None,
        typer.Option("--action", help="Who then does what, for each question."),
    ] = None,
    answer: Annotated[
        list[str] | None,
        typer.Option(
            "--answer",
            help="name=text for a section the project added to the page template, "
            "such as how_often=Weekly.",
        ),
    ] = None,
    kind: Annotated[
        Literal["dashboard", "guide"],
        typer.Option(help="dashboard is a data app; a guide needs no answers."),
    ] = "dashboard",
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Add a page with one empty section, or preview the change as a diff.

    A path in the folder named after an existing page adds a sub page:
    management/profit/margin-bridge also appends margin-bridge to subpages in
    pages/management/profit.yml, both files or neither, and --dry-run shows
    both in the diff. A sub page has no sub pages and no entity parameter of
    its own. A sub page of an entity page, such as partners/[partner]/usage,
    is a tab read for the same entity: /pages/partners/P-1/usage.

    A report says what it is for before it is built: each question it answers,
    the decision that follows and who acts on it. They go under about: in the
    page file. A guide (--kind guide) and a sub page need none; a sub page takes
    its parent's. conventions.yml changes the sections (documentation.page).

    Example: mb page add partners/overview --title "Partners overview"
    --question "Which partners grow?" --decision "Who gets more space."
    --action "The partner manager calls them." --dry-run --json
    """
    root = _root()
    path = path.removesuffix(".yml")
    if (
        not path
        or Path(path).is_absolute()
        or any(part in ("", ".", "..") for part in path.split("/"))
    ):
        raise refuse(
            codes.OUTSIDE_PROJECT,
            "A page path stays inside pages/",
            field="path",
            value=path,
            suggestion="Use partners/overview",
            exit_code=2,
        )
    relative = "pages/" + path + ".yml"
    target = root / relative
    if target.exists() or target.is_symlink():
        raise refuse(
            codes.PAGES_EXISTS,
            "A new page path must not exist",
            field=relative,
            value="present",
            suggestion="Choose a new page path",
        )
    ensure_inside(root, target)
    listing = _parent_listing(root, path)
    given = _Answers(
        {
            "question": question or [],
            "decision": decision or [],
            "action": action or [],
        },
        answer or [],
    )
    parent = path.rpartition("/")[0]
    optional = kind == "guide" or (
        bool(parent) and (root / f"pages/{parent}.yml").is_file()
    )
    about = _about(root, path, title, given, optional=optional)
    document = {
        "page": title,
        **({"kind": kind} if kind != "dashboard" else {}),
        **({"about": about} if about else {}),
        "sections": [{"blocks": []}],
    }
    try:
        validate(relative, document, "page")
    except ProjectError as error:
        raise project_unusable(error) from error
    text = yaml.safe_dump(document, sort_keys=False, allow_unicode=True)

    def write(base: Path) -> None:
        safe_write(base, base / relative, text.encode())
        if listing is not None:
            safe_write(base, base / listing[0], listing[1].encode())

    if listing is None:
        diff = "".join(
            unified_diff(
                [],
                text.splitlines(keepends=True),
                fromfile="/dev/null",
                tofile=relative,
            )
        )
        changed: tuple[str, ...] = (relative,)
        if not dry_run:
            write(root)
    elif dry_run:
        _, changed, diff = preview(root, write)
    else:
        _, changed = atomic_applied(root, write)
        diff = ""
    emit(
        "page add",
        Result(
            changed=() if dry_run else changed,
            details={"dry_run": dry_run, "diff": diff},
        ),
        json_output=json_output,
        text=diff
        if dry_run
        else f"Added {relative}"
        + (f" and listed it in {listing[0]}" if listing else ""),
    )


@dataclass(frozen=True)
class _Answers:
    """What the flags gave: the core sections by id, in order, and --answer."""

    core: Mapping[str, list[str]]
    own: list[str]


def _about(
    root: Path, path: str, title: str, given: _Answers, *, optional: bool
) -> list[dict[str, str]]:
    """The about: rows of a new page, or a refusal that shows the command that
    passes. `optional` pages may leave them out, never half write them."""
    try:
        loaded = load_conventions(root)
    except ProjectError as error:
        raise project_unusable(error) from error
    template = (loaded.documentation if loaded else Documentation()).template("page")
    # A new page has no labels, so a section that asks for one does not apply.
    sections = applying(template, [])
    core = [s.id for s in sections if s.origin == "core"]
    own = [s for s in sections if s.origin == "project"]

    def refused(code: str, rule: str, field: str, value: str, suggestion: str) -> Any:
        return refuse(
            code, rule, field=field, value=value, suggestion=suggestion, exit_code=2
        )

    # Without any core section left there are no rows to count.
    asked = max((len(texts) for texts in given.core.values()), default=0)
    parts = ["mb page add", shlex.quote(path), "--title", shlex.quote(title)]
    for index in range(max(asked, 1) if core else 0):
        for name in core:
            texts = given.core[name]
            text = texts[index] if index < len(texts) else EXAMPLES[name]
            parts += [f"--{name}", shlex.quote(text)]
    answers: dict[str, str] = {}
    for entry in given.own:
        name, separator, text = entry.partition("=")
        if not separator or name not in {s.id for s in own}:
            raise refused(
                codes.PAGES_ABOUT_UNKNOWN_SECTION,
                "--answer is name=text, for a section this project added to the "
                "page template",
                "--answer",
                name,
                "Use " + " or ".join(f"--answer {s.id}=..." for s in own)
                if own
                else "Leave --answer out, or add the section under "
                "documentation.page.sections in conventions.yml",
            )
        if name in answers:
            raise refused(
                codes.PAGES_ABOUT_REPEATED,
                "A project's own section is answered once per report",
                "--answer",
                name,
                f"Pass --answer {name}=... once",
            )
        answers[name] = text
    required = [s.id for s in own if s.required]
    for name in [*required, *(n for n in answers if n not in required)]:
        parts += ["--answer", shlex.quote(f"{name}={answers.get(name, '...')}")]
    command = " ".join(parts)
    for name, texts in given.core.items():
        if texts and name not in core:
            raise refused(
                codes.PAGES_ABOUT_UNKNOWN_SECTION,
                f"This project's page template has no section {name}",
                f"--{name}",
                name,
                command,
            )
    if asked > MAX_QUESTIONS:
        raise refused(
            codes.PAGES_ABOUT_TOO_MANY,
            f"A report answers at most {MAX_QUESTIONS} questions",
            "--question",
            str(asked),
            f"Keep {MAX_QUESTIONS}, or add a second report",
        )
    if optional and not asked and not answers:
        return []
    missing = [n for n in core if len(given.core[n]) < max(asked, 1)]
    missing += [n for n in required if n not in answers]
    if missing:
        raise refused(
            codes.PAGES_ABOUT_MISSING,
            "A report says " + ", ".join(s.name.lower() for s in sections),
            f"--{missing[0]}" if missing[0] in core else "--answer",
            ", ".join(missing),
            command,
        )
    rows = [{name: given.core[name][index] for name in core} for index in range(asked)]
    return [*rows, answers] if answers else rows


def _parent_listing(root: Path, path: str) -> tuple[str, str] | None:
    """For a page in the folder named after an existing page, the parent's file
    and its text with the new page's stem appended to subpages; None when the
    parent already lists it or there is no parent page."""
    parent, _, stem = path.rpartition("/")
    relative = f"pages/{parent}.yml"
    segments = parent.split("/")
    if parent and not (root / relative).is_file():
        entity = [i for i, s in enumerate(segments) if entity_parameter(s)]
        if entity:
            entity_page = "/".join(segments[: entity[-1] + 1])
            if (root / f"pages/{entity_page}.yml").is_file():
                # The entity page is there; the tab belongs directly under it.
                raise refuse(
                    codes.PAGES_SUBPAGE_ORPHAN,
                    "A page in an entity page's folder is read for that "
                    "entity, so it sits directly under the entity page",
                    field="path",
                    value=path,
                    suggestion=f"mb page add {entity_page}/{stem}",
                )
            raise refuse(
                codes.PAGES_SUBPAGE_ORPHAN,
                "A page in an entity page's folder is read for that entity, so "
                "the entity page must exist",
                field="path",
                value=path,
                suggestion=f"Create pages/{entity_page}.yml first: "
                f"mb page add {entity_page}",
            )
    if not parent or not (root / relative).is_file():
        return None
    above = parent.rpartition("/")[0]
    # A folder outside every family: a page there would be refused again.
    outside = parent
    while outside and (root / f"pages/{outside}.yml").is_file():
        outside = outside.rpartition("/")[0]
    if entity_parameter(stem):
        raise refuse(
            codes.PAGES_SUBPAGE_ENTITY,
            "A sub page has no entity parameter of its own: a sub page of an "
            "entity page is read for its parent's entity",
            field="path",
            value=path,
            suggestion=f"Use {'/'.join(filter(None, [outside, stem]))}",
        )
    if above and (root / f"pages/{above}.yml").is_file():
        raise refuse(
            codes.PAGES_SUBPAGE_NESTED,
            "Sub pages have no sub pages of their own: one level only",
            field="path",
            value=path,
            suggestion=f"Add it as a sub page of pages/{above}.yml: "
            f"mb page add {above}/{stem}",
        )
    text = (root / relative).read_text()
    try:
        document = parse_yaml(relative, text)
        listed = list(document.get("subpages", []))
    except (ProjectError, AttributeError, TypeError) as error:
        raise project_unusable(ProjectError(f"{relative} is not a page")) from error
    if stem in listed:
        return None
    edited = _with_subpage(text, stem)
    try:
        reread = parse_yaml(relative, edited) if edited is not None else None
    except ProjectError:
        reread = None
    if edited is None or reread != {**document, "subpages": [*listed, stem]}:
        raise refuse(
            codes.PAGES_SUBPAGE_UNLISTED,
            f"A file in pages/{parent}/ is a sub page of {relative}, which lists "
            "it in subpages; mb could not add it there without rewriting the file",
            field=relative,
            value=stem,
            suggestion=f"Add {stem} to subpages in {relative} by hand, then rerun "
            "this command",
        )
    try:
        validate(relative, reread, "page")
    except ProjectError as error:
        raise project_unusable(error) from error
    return relative, edited


def _with_subpage(text: str, stem: str) -> str | None:
    """text with stem appended to its top-level subpages, keeping every other
    line and comment; None when the list has a shape this edit does not know."""
    lines = text.splitlines(keepends=True)
    for i, line in enumerate(lines):
        if not line.startswith("subpages:"):
            continue
        flow = re.fullmatch(r"subpages:(\s*)\[([^\]#]*)\](\s*(?:#.*)?)\n?", line)
        if flow:
            items = [item.strip() for item in flow[2].split(",") if item.strip()]
            end = "\n" if line.endswith("\n") else ""
            lines[i] = f"subpages:{flow[1]}[{', '.join([*items, stem])}]{flow[3]}{end}"
            return "".join(lines)
        if not re.fullmatch(r"subpages:\s*(?:#.*)?\n?", line):
            return None
        last, indent = i, None
        for j in range(i + 1, len(lines)):
            item = re.match(r"(\s*)- ", lines[j])
            if item:
                last, indent = j, item[1]
            elif lines[j].strip() and not lines[j].startswith((" ", "#")):
                break
        if indent is None:
            return None
        lines[last] = lines[last].rstrip("\n") + "\n"
        lines.insert(last + 1, f"{indent}- {stem}\n")
        return "".join(lines)
    ending = "" if not text or text.endswith("\n") else "\n"
    return f"{text}{ending}subpages: [{stem}]\n"


@app.command("list")
@refusing("page list", (codes.PROJECT_UNUSABLE, codes.FILESYSTEM))
def list_pages(json_output: JsonOption = False) -> None:
    """List page paths, titles, kinds, entity parameters, layouts and export formats.

    A sub page is a file in the folder named after its parent page. JSON gives
    each page's parent (null for a top page) and its subpages in tab order;
    text indents sub pages. An entity page's parameter is the dimension its path
    names, such as product in products/[product]; pass a key of it with
    --parameter. Its entity_label is the display dimension that names each key
    in the page's picker, read from the page's statement, a table's or a map's label, or
    null when no block names one. needed_filters are the filters the page reads
    nothing without, with how many values each takes (one or several); pass one
    with --filter, such as --filter customer=Acme. pick_one_filters are the
    page's filters that take one value or none (pick: one in shell.yml). layout
    is the page's layout and layout_from what names it: page, group:<name> (a
    menu group of shell.yml), shell or core. mb layouts lists the layouts.
    Example: mb page list --json
    """
    root = _root()
    shell = load_shell(root)
    defaults = shell.get("exports", EXPORTS)
    declared = {f["name"]: f for f in shell.get("filters", [])}
    loaded = load_pages(root)
    layouts = pages_layouts(loaded, shell)

    def needed(page: Page) -> list[dict[str, str | None]]:
        _, options = page_filters(page.document, declared)
        return [
            {
                "name": name,
                "values": option["needed"],
                "dimension": declared.get(name, {}).get("dimension"),
            }
            for name, option in options.items()
            # One with a default is never open: the page starts on it.
            if "needed" in option and declared.get(name, {}).get("default") is None
        ]

    def pick_one(page: Page) -> list[dict[str, str | None]]:
        names, _ = page_filters(page.document, declared)
        return [
            {"name": name, "dimension": declared[name].get("dimension")}
            for name in names
            if declared.get(name, {}).get("pick") == "one"
        ]

    pages = [
        {
            **asdict(page),
            "exports": page.document.get("exports", defaults),
            "entity_label": (entity_label(page, loaded) or {}).get("dimension"),
            "needed_filters": needed(page),
            "pick_one_filters": pick_one(page),
            "layout": layouts[page.path][0],
            "layout_from": layouts[page.path][1],
        }
        for page in loaded
    ]
    emit(
        "page list",
        Result(details={"pages": pages}),
        json_output=json_output,
        text="\n".join(
            f"{'  ' if p['parent'] else ''}{p['path']}: {p['title']} ({p['kind']})"
            for p in pages
        ),
    )


# Each width the preview job draws, and its size.
WIDTHS = {
    width: Size(render.size_name(width, height)) for width, height in render.SIZES
}


def _conflict(flag: str, rule: str, suggestion: str) -> None:
    raise refuse(
        codes.USAGE_CONFLICT,
        rule,
        field=flag,
        value=flag,
        suggestion=suggestion,
        exit_code=2,
    )


@app.command("preview")
@refusing(
    "page preview",
    (
        *codes.REMOTE_CODES,
        *codes.SHARED,
        *render.CODES,
        codes.KIT_PREVIEW_TARGET,
        codes.USAGE_CONFLICT,
        *PREVIEW_CODES,
    ),
)
def preview_page(
    path: str,
    png: Annotated[
        bool, typer.Option("--png", help="Download the stored page PNG.")
    ] = False,
    width: Annotated[
        int | None,
        typer.Option(
            help="Draw your edits on the local dev stack at this width: "
            + ", ".join(map(str, sorted(WIDTHS)))
            + "."
        ),
    ] = None,
    theme: Annotated[
        Literal["light", "dark"] | None,
        typer.Option(help="The stored preview's theme: light (default) or dark."),
    ] = None,
    out: Annotated[Path | None, typer.Option(help="New PNG output path.")] = None,
    url: UrlOption = None,
    timeout: TimeoutOption = render.WAIT_SECONDS,
    request: RequestOption = None,
    json_output: JsonOption = False,
) -> None:
    """Draw a page at a width on the dev stack, or download its deployed PNG.

    --width N draws your edits on the local dev stack at 375, 768, 1280 or
    1920 px, in each mode brand.modes offers: the title and the sections, not
    yet the layout's rows of filters, tabs and buttons, or its columns, so it
    does not measure top_band; `not_drawn` in the JSON says so. It starts
    nothing (mb dev up), and runs as mb kit preview does: the same job,
    PNGs under .metrics_book/state/kit-preview/page-<path>/, and the same
    findings, where the project's refuse (mb help preview).

    --png downloads a deployed page's stored PNG, rendered by the jobs lane and
    not from local edits. JSON includes rendered_at (UTC) and git_sha for the
    deployment that supplied its data.

    Example: mb page preview sales/overview --width 768 --json
    Example: mb page preview sales/overview --png --theme dark --json
    """
    if width is not None:
        if given := next(
            (
                flag
                for flag, value in (
                    ("--png", png or None),
                    ("--theme", theme),
                    ("--out", out),
                    ("--url", url),
                )
                if value is not None
            ),
            None,
        ):
            _conflict(
                given,
                f"--width draws your edits on the dev stack; {given} is the stored "
                "preview's",
                f"mb page preview {path} --width {width} --json",
            )
        _preview_width(path, width, timeout, request, json_output)
        return
    if not png:
        raise refuse(
            codes.USAGE,
            "Choose --width to draw your edits, or --png to download the stored "
            "preview.",
            field="--png",
            value="false",
            suggestion=f"Run mb page preview {path} --png --json, or "
            f"mb page preview {path} --width 1280 --json.",
            exit_code=2,
        )
    if request is not None or timeout != render.WAIT_SECONDS:
        flag = "--request" if request is not None else "--timeout"
        _conflict(
            flag,
            f"{flag} waits for a drawing on the dev stack, which --width asks for",
            f"mb page preview {path} --png --json",
        )
    download_preview(
        "page preview",
        "get_page_preview",
        path,
        theme or "light",
        out,
        url,
        json_output,
    )


def _preview_width(
    path: str, width: int, timeout: int, request: str | None, json_output: bool
) -> None:
    """The preview job's shot of one page at one of its widths."""
    if width not in WIDTHS:
        nearest = min(WIDTHS, key=lambda each: abs(each - width))
        raise refuse(
            codes.USAGE,
            "The preview draws the widths " + ", ".join(map(str, sorted(WIDTHS))),
            field="--width",
            value=str(width),
            suggestion=f"mb page preview {path} --width {nearest} --json",
            exit_code=2,
        )
    root = _root()
    try:
        paths = [page.path for page in load_pages(root)]
    except ProjectError as error:
        raise project_unusable(error) from error
    if path not in paths:
        near = difflib.get_close_matches(path, paths, 1, 0)
        raise refuse(
            codes.KIT_PREVIEW_TARGET,
            "The target must be a page path of this project.",
            field="path",
            value=path,
            suggestion=f"mb page preview {near[0]} --width {width}"
            if near
            else "Add a page under pages/ first: mb page add",
        )
    run_preview(
        "page preview",
        path,
        path,
        [WIDTHS[width]],
        timeout=timeout,
        request=request,
        json_output=json_output,
        asked_with=f"mb page preview {path} --width {width}",
    )


@app.command("export")
@refusing(
    "page export",
    (
        *codes.REMOTE_CODES,
        *codes.SHARED,
        *codes.PAGES_EXPORT_CODES,
    ),
)
def export_page(
    path: str,
    markdown: Annotated[
        bool, typer.Option("--markdown", help="Export Markdown.")
    ] = False,
    pdf: Annotated[bool, typer.Option("--pdf", help="Export PDF.")] = False,
    pptx: Annotated[bool, typer.Option("--pptx", help="Export PowerPoint.")] = False,
    filters: Annotated[
        list[str] | None,
        typer.Option(
            "--filter",
            help="Apply name=value; repeat for several values. "
            "A bare name= clears the default a dimension filter opens on.",
        ),
    ] = None,
    parameter: Annotated[
        str | None, typer.Option(help="Entity parameter value.")
    ] = None,
    theme: Annotated[
        Literal["light", "dark"], typer.Option(help="Export theme.")
    ] = "light",
    out: Annotated[Path | None, typer.Option(help="New output file path.")] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Export a deployed page with the data this credential may read.

    PDF and PowerPoint wait for a queued export, then download it.
    To draw a trend by another step, name it by its first metric:
    --filter trend.net_sales.grain=week.
    To open rows of the second block in the first section, name each by its key:
    --filter table.0.1.open=Footwear, or every row: --filter table.0.1.openall=1.
    Too many for a PDF or PowerPoint is refused with pages.filters_too_long,
    whose suggestion says what to leave out. --markdown has no such limit.
    Example: mb page export sales/overview --markdown --filter country=DK --json
    """
    if sum((markdown, pdf, pptx)) != 1:
        raise refuse(
            codes.USAGE,
            "Choose exactly one export format.",
            field="format",
            suggestion="Use --markdown, --pdf or --pptx.",
            exit_code=2,
        )
    format = "markdown" if markdown else "pdf" if pdf else "pptx"
    selected: dict[str, list[str]] = {}
    for value in filters or []:
        name, separator, member = value.partition("=")
        if not separator or not name:
            raise refuse(
                codes.USAGE,
                "A filter is name=value.",
                field="--filter",
                suggestion="Use --filter country=DK.",
                exit_code=2,
            )
        selected.setdefault(name, []).append(member)
    body: JsonObject = {
        "format": format,
        "theme": theme,
        "filters": json_value(selected),
    }
    if parameter is not None:
        body["parameter"] = parameter
    output = out or Path(f"{Path(path).stem}.{'md' if markdown else format}")
    with csv_destination(output, "--out", format) as target:
        client = remote_client(url)
        reply = client.call(
            "export_page", path_parameters={"path": path}, body=body, sink=target
        )
        export_id: str | None = None
        deadline = time.monotonic() + 300
        while reply.status_code == 202:
            assert isinstance(reply.data, dict)
            identifier = reply.data["export_id"]
            assert isinstance(identifier, str)
            export_id = identifier
            if reply.data["status"] == "failed":
                raise refuse(
                    codes.REMOTE_REFUSED,
                    "The page export failed.",
                    field="export_id",
                    value=export_id,
                    suggestion="Retry the export or check deployment logs.",
                )
            if time.monotonic() >= deadline:
                raise refuse(
                    codes.REMOTE_UNAVAILABLE,
                    "The page export is still queued.",
                    field="export_id",
                    value=export_id,
                    suggestion="Retry the export later.",
                )
            time.sleep(1)
            reply = client.call(
                "get_page_export", path_parameters={"id": export_id}, sink=target
            )
        target.flush()
        os.fsync(target.fileno())
        try:
            os.link(target.name, output, follow_symlinks=False)
        except FileExistsError:
            raise existing_output(output, "--out", format) from None
        if not os.path.samestat(
            os.stat(output, follow_symlinks=False), os.fstat(target.fileno())
        ):
            output.unlink()
            raise existing_output(output, "--out", format)
        result = Result(
            changed=(str(output),),
            details={
                "path": str(output),
                "bytes": target.tell(),
                "export_id": export_id,
            },
        )
    emit("page export", result, json_output=json_output, text=str(output))
