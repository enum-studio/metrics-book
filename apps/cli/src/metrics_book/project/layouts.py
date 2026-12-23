"""A project's page layouts (layouts/<name>.yml), which layout each page gets,
and what mb check refuses of both (docs/specs/2026-12-18-page-layouts.md, L1,
L2, L4, L6 and L7). metrics_book.layouts resolves a checked layout."""

import re
from collections.abc import Iterable, Mapping, Sequence
from difflib import get_close_matches
from pathlib import Path
from typing import Any, Final, NamedTuple

from metrics_book.conventions.model import RULES, Conventions
from metrics_book.layouts import (
    MEMBERS,
    NAMES,
    OPTIONS,
    WIDTHS,
    classes,
    fills,
    resolve_layout,
)
from metrics_book.output import codes
from metrics_book.project import parse_yaml, validate
from metrics_book.project.inputs import definition_inputs
from metrics_book.project.pages import Page, parent_page

FOLDER: Final = "layouts"
NAME: Final = re.compile(r"[a-z][a-z0-9_-]{0,31}")
# What refuses a build.
LAYOUT_CODES: Final = (
    codes.LAYOUTS_UNKNOWN,
    codes.LAYOUTS_NAME,
    codes.LAYOUTS_PART_UNKNOWN,
    codes.LAYOUTS_PART_MISSING,
    codes.LAYOUTS_PART_TWICE,
    codes.LAYOUTS_OPTION,
    codes.LAYOUTS_STICKY_TWICE,
    codes.LAYOUTS_EXTENDS,
    codes.LAYOUTS_COLUMN_UNKNOWN,
    codes.LAYOUTS_SPAN,
    codes.LAYOUTS_GROUP_CONFLICT,
    codes.LAYOUTS_TOP_BAR,
    codes.LAYOUTS_LIMIT,
)
# Each in a row at every width; the actions, whose buttons may stand apart, too.
PLACED: Final = ("title", "tabs", "filters", "views", "freshness")
ROW_PARTS: Final = (*PLACED, "actions", *MEMBERS)
GROUPS: Final = ("start", "middle", "end")
SIXTHS: Final = {"third": 2, "half": 3, "two_thirds": 4, "full": 6}
# The narrowest desktop a layout is looked at, 1280, less the menu's 220 pixels
# and the sheet's 32 on either side.
DESKTOP_CONTENT: Final = 1280 - 220 - 2 * 32
# A block that leaves a part out under this many pixels of its own width
# (waterfall.css, and BESIDE in the map's city.tsx).
DROPS: Final = {
    "waterfall": (35 * 16, "35rem", "its chart is left out and the table stands alone"),
    "map": (760, "760px", "its list stands over the map's foot, not beside it"),
}


class Finding(NamedTuple):
    file: str
    where: tuple[str | int, ...]
    code: str
    value: str | int
    rule: str
    suggestion: str
    severity: str = "error"


def layout_files(root: Path) -> list[Path]:
    return sorted(
        path
        for path in definition_inputs(root, FOLDER)
        if path.suffix in (".yml", ".yaml")
    )


def load_layouts(root: Path) -> dict[str, dict[str, Any]]:
    """The project's layout files by name, each checked against its schema."""
    documents: dict[str, dict[str, Any]] = {}
    for path in layout_files(root):
        relative = path.relative_to(root).as_posix()
        document = parse_yaml(relative, path.read_text(newline=""))
        validate(relative, document, "layout")
        if relative == f"{FOLDER}/{path.stem}.yml":
            documents[path.stem] = document
    return documents


def project_layouts(root: Path) -> dict[str, dict[str, Any]]:
    """The project's layouts a page can name: load_layouts without a file
    mb check refuses for its name."""
    return {
        name: document
        for name, document in load_layouts(root).items()
        if NAME.fullmatch(name) and name not in NAMES
    }


def pages_layouts(
    pages: Iterable[Page], shell: Mapping[str, Any]
) -> dict[str, tuple[str, str]]:
    """Each page's layout and what names it, by the page's path."""
    return {
        page.path: page_layout(page.path, page.document, page.parent, shell)
        for page in pages
    }


def resolved_layouts(
    project: Mapping[str, Mapping[str, Any]],
) -> dict[str, dict[str, Any]]:
    """The core's layouts and the project's, checked, each resolved."""
    return {name: resolve_layout(name, project) for name in (*NAMES, *project)}


def page_layout(
    path: str,
    document: Mapping[str, Any],
    parent: str | None,
    shell: Mapping[str, Any],
) -> tuple[str, str]:
    """The layout a page gets and what names it: the page, the menu group that
    lists it or, for a sub page, its parent, shell.yml, or the core. A guide
    reads top to bottom, so only its own file can name one, which is refused."""
    if "layout" in document:
        return document["layout"], "page"
    if document.get("kind") == "guide":
        return "standard", "core"
    for _, group in _naming_groups(path, parent, shell)[:1]:
        return group["layout"], f"group:{group['name']}"
    if "layout" in shell:
        return shell["layout"], "shell"
    return "standard", "core"


def _naming_groups(
    path: str, parent: str | None, shell: Mapping[str, Any]
) -> list[tuple[int, Mapping[str, Any]]]:
    """The menu groups with a layout that list the page, or else its parent."""
    for target in (path, parent):
        found = [
            (i, group)
            for i, group in enumerate(shell.get("groups", []))
            if "layout" in group
            and any(
                (entry if isinstance(entry, str) else entry.get("page")) == target
                for entry in group["pages"]
            )
        ]
        if target is not None and found:
            return found
    return []


def _said(names: Sequence[str]) -> str:
    return names[0] if len(names) == 1 else f"{', '.join(names[:-1])} and {names[-1]}"


def _nearest(value: str, known: Sequence[str]) -> str:
    return get_close_matches(value, list(known), 1, 0)[0]


def _written(value: object) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value) if isinstance(value, str | int) else type(value).__name__


def _limit(
    file: str,
    where: tuple[str | int, ...],
    key: str,
    count: int,
    conventions: Conventions,
    thing: str,
) -> list[Finding]:
    limit: int = getattr(conventions, key)
    if count <= limit:
        return []
    highest = next(rule.maximum for rule in RULES if rule.id == f"layouts.{key}")
    assert highest is not None
    over = f"remove {count - limit}"
    return [
        Finding(
            file,
            where,
            codes.LAYOUTS_LIMIT,
            count,
            f"{thing} at most {limit}, which is layouts.{key} in conventions.yml",
            f"Raise layouts.{key} in conventions.yml, up to {highest}, or {over}"
            if count <= highest
            else over.capitalize(),
        )
    ]


def layout_problems(
    files: Mapping[str, Mapping[str, Any] | None], conventions: Conventions
) -> tuple[list[Finding], dict[str, dict[str, Any]]]:
    """Every way the project's layout files cannot work, and the definition of
    each layout a page can be given. `files` holds them by their path in the
    project, with None for one whose file does not read."""
    found: list[Finding] = []
    project: dict[str, Mapping[str, Any] | None] = {}
    for file, document in files.items():
        name = file.removeprefix(f"{FOLDER}/").removesuffix(".yml")
        if file != f"{FOLDER}/{name}.yml" or not NAME.fullmatch(name) or name in NAMES:
            stem = re.sub(r"[^a-z0-9_-]+", "_", Path(file).stem.lower())
            stem = re.sub(r"^[^a-z]+", "", stem)[:28] or "page"
            found.append(
                Finding(
                    file,
                    (),
                    codes.LAYOUTS_NAME,
                    file,
                    "A layout is layouts/<name>.yml, its name a lower case letter "
                    "and up to 31 letters, digits, _ or -, and not one of the "
                    f"core's: {_said(NAMES)}",
                    f"Rename it to {FOLDER}/{'my_' if stem in NAMES else ''}{stem}.yml",
                )
            )
            continue
        project[name] = document
    excess = list(project)[conventions.max_layouts :]
    if excess:
        found += _limit(
            f"{FOLDER}/{excess[0]}.yml",
            (),
            "max_layouts",
            len(project),
            conventions,
            "A project has",
        )
    definitions = {name: resolve_layout(name) for name in NAMES}
    for name, document in project.items():
        if document is None:
            continue
        file = f"{FOLDER}/{name}.yml"
        found += _setting_problems(file, document, conventions)
        if parent := document.get("extends"):
            if wrong := _extends_problem(file, parent, project):
                found.append(wrong)
                continue
            if parent not in NAMES and project.get(parent) is None:
                continue
        definition = resolve_layout(
            name, {key: value for key, value in project.items() if value is not None}
        )
        definitions[name] = definition
        found += _width_problems(file, definition, conventions)
    return found, definitions


def _extends_problem(
    file: str, parent: str, project: Mapping[str, Mapping[str, Any] | None]
) -> Finding | None:
    if parent in NAMES:
        return None
    if parent not in project:
        return Finding(
            file,
            ("extends",),
            codes.LAYOUTS_EXTENDS,
            parent,
            "extends names a core layout or a file of layouts/",
            f"extends: {_nearest(parent, NAMES)}",
        )
    held = project[parent]
    if held is None or "extends" not in held:
        return None
    above = held["extends"]
    return Finding(
        file,
        ("extends",),
        codes.LAYOUTS_EXTENDS,
        parent,
        f"A layout extends one that extends nothing, and {parent} extends {above}",
        f"extends: {above if above in NAMES else 'standard'}",
    )


def _setting_problems(
    file: str, document: Mapping[str, Any], conventions: Conventions
) -> list[Finding]:
    found: list[Finding] = []
    for prefix in ((), ("tablet",), ("phone",)):
        level = document.get(prefix[0], {}) if prefix else document
        for part, options in level.get("settings", {}).items():
            where = (*prefix, "settings", part)
            if part not in OPTIONS:
                found.append(
                    Finding(
                        file,
                        where,
                        codes.LAYOUTS_PART_UNKNOWN,
                        part,
                        "A part is one of: " + ", ".join(OPTIONS),
                        "actions" if part in MEMBERS else _nearest(part, list(OPTIONS)),
                    )
                )
                continue
            known = OPTIONS[part]
            takes = "; ".join(
                f"{name} ({', '.join(_written(v) for v in values)})"
                for name, values in known.items()
            )
            takes = f"{takes}; class" if takes else "class alone"
            if not isinstance(options, dict):
                found.append(
                    Finding(
                        file,
                        where,
                        codes.SHELL_PART_CHOICE,
                        _written(options),
                        f"{part} takes {takes}",
                        f"Remove {part} from settings: every part stays on the page",
                    )
                )
                continue
            for option, value in options.items():
                at = (*where, option)
                if option == "off":
                    found.append(
                        Finding(
                            file,
                            at,
                            codes.SHELL_PART_CHOICE,
                            option,
                            f"{part} has no choice off: it takes {takes}",
                            "Remove off; counts: hidden hides the usage's two counts"
                            if part == "actions"
                            else "Remove off: every part stays on the page, and a "
                            "layout only says where it stands",
                        )
                    )
                elif option == "class":
                    found += _class_problems(file, at, value, conventions)
                elif option not in known:
                    found.append(
                        Finding(
                            file,
                            at,
                            codes.LAYOUTS_OPTION,
                            option,
                            f"{part} takes {takes}",
                            "period_first: false, for the chips as the page lists them"
                            if part == "filters" and option == "order"
                            else f"Remove {option}",
                        )
                    )
                elif not any(
                    type(value) is type(each) and value == each
                    for each in known[option]
                ):
                    allowed = [_written(each) for each in known[option]]
                    found.append(
                        Finding(
                            file,
                            at,
                            codes.LAYOUTS_OPTION,
                            _written(value),
                            f"{part}.{option} is one of: {', '.join(allowed)}",
                            _nearest(_written(value), allowed),
                        )
                    )
    return found


def _class_problems(
    file: str,
    where: tuple[str | int, ...],
    value: object,
    conventions: Conventions,
) -> list[Finding]:
    """A part's class, which no schema reads: names, at most the limit."""
    names = [value] if isinstance(value, str) else value
    if not isinstance(names, list) or not all(
        isinstance(each, str) and NAME.fullmatch(each) for each in names
    ):
        return [
            Finding(
                file,
                where,
                codes.LAYOUTS_OPTION,
                _written(value),
                "A class is a name, or a list of up to three names",
                "class: summary-panel",
            )
        ]
    return _limit(file, where, "max_classes", len(names), conventions, "A part has")


def _width_problems(
    file: str, definition: Mapping[str, Any], conventions: Conventions
) -> list[Finding]:
    """What one layout cannot draw, each problem said once with the widths it
    has it at."""
    found: dict[
        tuple[str, str | int], tuple[tuple[str | int, ...], str, str, list[str]]
    ] = {}
    width = ""

    def refuse(
        where: Sequence[str | int],
        code: str,
        value: str | int,
        rule: str,
        suggestion: str,
    ) -> None:
        at = (*(() if width == "desktop" else (width,)), *where)
        held = found.setdefault((code, value), (at, rule, suggestion, []))
        if width not in held[3]:
            held[3].append(width)

    def limit(where: Sequence[str | int], key: str, count: int, thing: str) -> None:
        for wrong in _limit(file, (), key, count, conventions, thing):
            refuse(where, wrong.code, wrong.value, wrong.rule, wrong.suggestion)

    for width in WIDTHS:
        held = definition["widths"][width]
        rows = held["top"]
        limit(("top",), "max_rows", len(rows), "A width has")
        names = [row["row"] for row in rows]
        for i, name in enumerate(names):
            if name in names[:i]:
                refuse(
                    ("top", i, "row"),
                    codes.LAYOUTS_NAME,
                    name,
                    "Each row of a width has a name of its own",
                    f"{name}_2",
                )
        placed: dict[str, list[str]] = {}
        for i, row in enumerate(rows):
            limit(("top", i, "class"), "max_classes", len(row["class"]), "A row has")
            for group in GROUPS:
                for j, part in enumerate(row[group]):
                    at = ("top", i, group, j)
                    if part in ROW_PARTS:
                        placed.setdefault(part, []).append(row["row"])
                    elif part == "questions":
                        refuse(
                            at,
                            codes.LAYOUTS_PART_UNKNOWN,
                            part,
                            "questions stands under the body, in below, or nowhere",
                            "below: [questions]",
                        )
                    else:
                        refuse(
                            at,
                            codes.LAYOUTS_PART_UNKNOWN,
                            part,
                            "sections are placed by body, never in a row"
                            if part == "sections"
                            else "A part in a row is one of: " + ", ".join(ROW_PARTS),
                            "Remove sections from the row"
                            if part == "sections"
                            else _nearest(part, ROW_PARTS),
                        )
        first = names[0] if names else "heading"
        for part, at_rows in placed.items():
            if len(at_rows) > 1:
                refuse(
                    ("top",),
                    codes.LAYOUTS_PART_TWICE,
                    part,
                    "A part is placed once at each width",
                    f"Keep {part} in the row {at_rows[0]} and remove the other from "
                    f"the row {at_rows[1]}",
                )
        for part in PLACED:
            if part not in placed:
                refuse(
                    ("top",),
                    codes.LAYOUTS_PART_MISSING,
                    part,
                    f"{part} is placed at every width",
                    f"Add {part} to a row of top, such as start: [{part}] in the row "
                    f"{first}",
                )
        # The top bar takes Save wherever a row has it, so it places it too.
        alone = [
            m
            for m in MEMBERS
            if m in placed or (m == "actions.save" and m in held["top_bar"])
        ]
        if "actions" in placed:
            if len([m for m in MEMBERS if m in placed]) == len(MEMBERS):
                refuse(
                    ("top",),
                    codes.LAYOUTS_PART_TWICE,
                    "actions",
                    "actions places the buttons not placed by themselves, and every "
                    "one is",
                    f"Remove actions from the row {placed['actions'][0]}",
                )
        else:
            missing = [m for m in MEMBERS if m not in alone]
            if not any(m in placed for m in MEMBERS):
                missing = ["actions"]
            for part in missing:
                refuse(
                    ("top",),
                    codes.LAYOUTS_PART_MISSING,
                    part,
                    "Every button is placed at every width",
                    "Add actions to a row, which places every button not placed "
                    f"elsewhere, such as end: [actions] in the row {first}",
                )
        for key, taken in (("below", "questions"), ("top_bar", "actions.save")):
            items = held[key]
            for i, part in enumerate(items):
                if key == "top_bar" and width == "desktop":
                    refuse(
                        (key,),
                        codes.LAYOUTS_TOP_BAR,
                        part,
                        "top_bar is the shell's top bar below 1024, so the desktop "
                        "takes none",
                        "Move top_bar under tablet",
                    )
                elif part != taken:
                    refuse(
                        (key, i),
                        codes.LAYOUTS_TOP_BAR
                        if key == "top_bar"
                        else codes.LAYOUTS_PART_UNKNOWN,
                        part,
                        f"{key} takes {taken} and nothing else",
                        f"Place {part} in a row of top, and keep {key}: [{taken}]",
                    )
                elif part in items[:i]:
                    refuse(
                        (key, i),
                        codes.LAYOUTS_PART_TWICE,
                        part,
                        "A part is placed once at each width",
                        f"{key}: [{taken}]",
                    )
        sticky = [row["row"] for row in rows if row["sticky"]]
        if len(sticky) > 1:
            refuse(
                ("top",),
                codes.LAYOUTS_STICKY_TWICE,
                ", ".join(sticky),
                "Only one row sticks",
                f"Keep sticky: true on the row {sticky[0]} and remove it from "
                f"{_said(sticky[1:])}",
            )
        body = held["body"]
        columns = body["columns"]
        column_names = [column["name"] for column in columns]
        limit(("body", "columns"), "max_columns", len(columns), "A body has")
        for i, column in enumerate(columns):
            limit(
                ("body", "columns", i, "class"),
                "max_classes",
                len(column["class"]),
                "A column has",
            )
            if column["name"] in column_names[:i]:
                refuse(
                    ("body", "columns", i, "name"),
                    codes.LAYOUTS_NAME,
                    column["name"],
                    "Each column has a name of its own",
                    f"{column['name']}_2",
                )
        spans = [column["span"] for column in columns]
        if columns and sum(spans) != 6:
            fitting = {1: "6", 2: "4 and 2", 3: "2, 2 and 2"}
            refuse(
                ("body", "columns"),
                codes.LAYOUTS_SPAN,
                " + ".join(map(str, spans)),
                "The columns' spans are 6 together",
                f"Give them the spans {fitting.get(len(spans), '2, 2 and 2')}",
            )
        stack = body["stack"]
        if width != "desktop" and sorted(stack) != sorted(column_names):
            refuse(
                ("body", "stack"),
                codes.LAYOUTS_COLUMN_UNKNOWN,
                ", ".join(stack),
                "stack lists each column of the body once",
                f"stack: [{', '.join(column_names)}]"
                if column_names
                else "Remove stack: the body has no columns",
            )
        if len(columns) > 1 and fills(definition):
            refuse(
                ("body", "columns"),
                codes.PAGES_FILL_LAYOUT,
                len(columns),
                f"The layout {definition['name']} scrolls the block, so its body "
                "holds one column",
                "Keep one column with span: 6, or use scroll: page",
            )
    return [
        Finding(
            file,
            where,
            code,
            value,
            f"{rule} (at {_said(widths)})",
            suggestion,
        )
        for (code, value), (where, rule, suggestion, widths) in found.items()
    ]


def page_problems(
    pages: Mapping[str, Mapping[str, Any]],
    shell: Mapping[str, Any],
    declared: Sequence[str],
    definitions: Mapping[str, Mapping[str, Any]],
    conventions: Conventions,
) -> list[Finding]:
    """Every way the pages and shell.yml name layouts, columns and classes that
    cannot work, and the notes about blocks a layout makes too narrow. `pages`
    holds each page that reads by its path, `declared` the project's layout
    names, a file that does not read among them."""
    found: list[Finding] = []
    known = [*NAMES, *(name for name in declared if name not in NAMES)]

    def unknown(file: str, where: tuple[str | int, ...], name: str) -> None:
        if name not in known:
            found.append(
                Finding(
                    file,
                    where,
                    codes.LAYOUTS_UNKNOWN,
                    name,
                    "layout names a core layout or a file of layouts/",
                    _nearest(name, known),
                )
            )

    if "layout" in shell:
        unknown("shell.yml", ("layout",), shell["layout"])
    for i, group in enumerate(shell.get("groups", [])):
        if "layout" in group:
            unknown("shell.yml", ("groups", i, "layout"), group["layout"])
    for path, document in pages.items():
        file = f"pages/{path}.yml"
        parent = parent_page(path, pages)
        guide = document.get("kind") == "guide"
        if "layout" in document:
            unknown(file, ("layout",), document["layout"])
        elif not guide:
            naming = _naming_groups(path, parent, shell)
            other = next(
                (
                    (i, group)
                    for i, group in naming[1:]
                    if group["layout"] != naming[0][1]["layout"]
                ),
                None,
            )
            # A sub page named through its parent is said on the parent.
            said = (
                parent is not None
                and "layout" not in pages[parent]
                and naming == _naming_groups(parent, None, shell)
            )
            if other and not said:
                i, group = other
                first = naming[0][1]
                found.append(
                    Finding(
                        "shell.yml",
                        ("groups", i, "layout"),
                        codes.LAYOUTS_GROUP_CONFLICT,
                        path,
                        f"The groups {first['name']} and {group['name']} list "
                        f"{path} with different layouts, {first['layout']} and "
                        f"{group['layout']}",
                        f"Set layout: {first['layout']} on {file}",
                    )
                )
        found += _class_limits(file, document, conventions)
        name, _ = page_layout(path, document, parent, shell)
        if definition := definitions.get(name):
            found += _section_problems(file, document, definition)
    return found


def _class_limits(
    file: str, document: Mapping[str, Any], conventions: Conventions
) -> list[Finding]:
    def over(where: tuple[str | int, ...], value: object, thing: str) -> list[Finding]:
        return _limit(
            file, where, "max_classes", len(classes(value)), conventions, thing
        )

    found = over(("class",), document.get("class"), "A page has")
    for i, section in enumerate(document.get("sections", [])):
        at: tuple[str | int, ...] = ("sections", i)
        found += over((*at, "class"), section.get("class"), "A section has")
        for j, block in enumerate(section["blocks"]):
            for kind, inputs in block.items():
                where = (*at, "blocks", j, kind, "class")
                found += over(where, inputs.get("class"), "A block has")
    return found


def _section_problems(
    file: str, document: Mapping[str, Any], definition: Mapping[str, Any]
) -> list[Finding]:
    """A section's `in`, and the blocks its column makes too narrow."""
    body = definition["widths"]["desktop"]["body"]
    spans = {column["name"]: column["span"] for column in body["columns"]}
    found: list[Finding] = []
    for i, section in enumerate(document.get("sections", [])):
        column = section.get("in")
        if column is not None and column not in spans:
            found.append(
                Finding(
                    file,
                    ("sections", i, "in"),
                    codes.LAYOUTS_COLUMN_UNKNOWN,
                    column,
                    f"in names a column of the layout {definition['name']}, which has "
                    + (_said(list(spans)) if spans else "none"),
                    _nearest(column, list(spans)) if spans else "Remove in",
                )
            )
            continue
        # A block that fills the window is as wide as it, whatever its section says.
        if body["scroll"] == "block":
            continue
        span = spans[column] if column else next(iter(spans.values()), 6)
        for j, block in enumerate(section["blocks"]):
            for kind, inputs in block.items():
                if (
                    kind not in DROPS
                    or "draw" in inputs
                    or (kind == "map" and "places" not in inputs)
                ):
                    continue
                found += _dropped(file, (i, j), kind, inputs, span, definition["name"])
    return found


def _dropped(
    file: str,
    at: tuple[int, int],
    kind: str,
    inputs: Mapping[str, Any],
    span: int,
    layout: str,
) -> list[Finding]:
    least, figure, what = DROPS[kind]
    width = inputs.get("width", "full")

    def pixels(named: str) -> float:
        return DESKTOP_CONTENT * span / 6 * SIXTHS[named] / 6

    if pixels(width) >= least:
        return []
    keeps = [named for named in SIXTHS if pixels(named) >= least]
    return [
        Finding(
            file,
            ("sections", at[0], "blocks", at[1], kind, "width"),
            codes.PAGES_BLOCK_PART_DROPPED,
            width,
            f"At a 1280 window the layout {layout} gives this {kind} about "
            f"{int(pixels(width))}px, and under {figure} {what}",
            f"Use width: {' or '.join(keeps)}"
            if keeps
            else "Move the section to a wider column",
            "warning",
        )
    ]
