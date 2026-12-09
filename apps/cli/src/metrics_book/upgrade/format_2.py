"""Format 1 to 2: the design kit's warnings become refusals (design kit,
Compatibility).

At format 2 a palette's `input` under 3:1 on `surface`, dark grounds that do not
grow lighter, and the kit's file checks (a literal where a token belongs, a role
outside its properties, a composition) refuse. The migration fixes what it can
without changing how a project draws, and lists the rest for the agent:

- a project's own palette: `input` moves to the colour mb check suggests, the
  nearest passing one at its hue; an input with no passing colour and a dark
  ordering are listed, never guessed;
- a font-size or a space literal in a report or a custom block that is exactly a
  type or space token, which a project cannot change, becomes that token; rem
  and em count at 16 px, as mb check counts them, so an em on an element whose
  font is not 16 px, or a rem under a root that is not, draws a little
  differently after the rewrite; a
  radius, shadow or face literal stays even when it matches today's default, and
  a literal with no exact match stays;
- every report gets the palette, look and kit blocks mb fmt writes;
- every kit finding that still refuses (a literal, a misused role, a
  composition) is listed;
- a report, block or page that is not UTF-8 is listed: the kit cannot read it,
  so the migration leaves it as it is and the agent saves it as UTF-8.
"""

import math
import re
from collections.abc import Mapping
from pathlib import Path

import yaml

from metrics_book.brand.assets import ensure_inside
from metrics_book.brand.look import drawn_modes
from metrics_book.kit.checks import (
    LITERAL,
    PX_PER_EM,
    SIZES,
    SPACES,
    check_file,
    not_utf8,
    read_utf8,
)
from metrics_book.kit.css import declarations
from metrics_book.kit.files import BLOCK_SUFFIX, BLOCKS_FOLDER, files_of
from metrics_book.output import codes
from metrics_book.palettes import Finding
from metrics_book.palettes.__main__ import check_project
from metrics_book.palettes.colour import contrast, over
from metrics_book.palettes.reports import reports_of
from metrics_book.palettes.resolve import PALETTES_FOLDER, resolve_project, with_modes
from metrics_book.palettes.rules import check
from metrics_book.project import STACK_FILE, ProjectError, parse_stack
from metrics_book.upgrade.stack_file import set_top_level

FORMAT = 2
LENGTH = re.compile(r"(\d*\.?\d+)(px|rem|em)", re.IGNORECASE)
SIZE_PROPERTIES = ("font-size",)
SPACE_PROPERTIES = LITERAL[codes.KIT_LITERAL_SPACE]


def migrate(root: Path) -> dict[str, object]:
    """Moves the project at root to format 2 and says what it did and left."""
    _set_format(root)
    moved = _move_input(root)
    rewritten = [found for path in _kit_files(root) for found in _rewrite(root, path)]
    _write_blocks(root)
    palette = _findings(root)
    return {
        "colours_moved": moved,
        "colours_left": [
            _shown(finding)
            for finding in palette
            if finding.refusal.code == codes.PALETTE_CONTRAST_INPUT
        ],
        "orderings_left": [
            _shown(finding)
            for finding in palette
            if finding.refusal.code == codes.PALETTE_GROUNDS_ORDER
        ],
        "literals_rewritten": rewritten,
        "kit_refusals_left": _kit_refusals_left(root),
        "files_unreadable": _unreadable(root),
    }


def describe(report: Mapping[str, object]) -> list[str]:
    """The migration's report as lines for a person or an agent reading text."""
    lines = []
    for moved in _list(report, "colours_moved"):
        lines.append(
            f"moved {moved['file']} {moved['field']} from {moved['old']} to "
            f"{moved['new']}, {moved['ratio']}:1 on surface"
        )
    for left in _list(report, "colours_left"):
        lines.append(
            f"left for you: {left['field']} {left['code']} {left['value']}:1; "
            f"no colour at its hue passes {left['rule']}, so choose one"
        )
    for left in _list(report, "orderings_left"):
        lines.append(
            f"left for you: {left['field']} {left['rule']} (L {left['value']}); "
            f"try {left['suggestion']}"
        )
    for done in _list(report, "literals_rewritten"):
        lines.append(
            f"rewrote {done['file']}:{done['line']} {done['property']} "
            f"{done['old']} to {done['new']}"
        )
    for left in _list(report, "kit_refusals_left"):
        lines.append(
            f"left for you: {left['field']} {left['code']} {left['value']}; "
            f"try {left['suggestion']}"
        )
    for left in _list(report, "files_unreadable"):
        lines.append(
            f"left for you: {left['file']} {left['code']} {left['value']}; "
            f"{left['suggestion']}"
        )
    return lines


def _list(report: Mapping[str, object], key: str) -> list[dict[str, object]]:
    found = report.get(key)
    return found if isinstance(found, list) else []


def _set_format(root: Path) -> None:
    """The migration writes its own format first, so what follows reads the
    project as format 2 does."""
    stack = root / STACK_FILE
    ensure_inside(root, stack)
    text = set_top_level(stack.read_text(newline=""), "format", str(FORMAT))
    if text is None:
        raise ProjectError(f"{STACK_FILE}: cannot rewrite the format line")
    stack.write_text(text, newline="")


def _stack(root: Path) -> tuple[str, dict[str, object]]:
    stack = parse_stack(
        (root / STACK_FILE).read_text(),
        allow_missing_search=(root / "access/anonymous.yml").exists(),
    )
    return stack.palette, dict(stack.brand)


def _findings(root: Path) -> list[Finding]:
    """The palette rules' findings in every mode the screen draws, as mb check
    measures them."""
    name, palette = resolve_project(root)
    _, settings = _stack(root)
    return check(with_modes(palette, name, root, drawn_modes(settings)))


def _drawn(root: Path) -> dict[str, dict[str, str]]:
    name, palette = resolve_project(root)
    _, settings = _stack(root)
    return {
        mode: dict(colours)
        for mode, colours in with_modes(
            palette, name, root, drawn_modes(settings)
        ).items()
    }


def _move_input(root: Path) -> list[dict[str, object]]:
    """input moved to the colour mb check suggests, in the project's own palette
    file; a core palette passes already, so it is never written."""
    name, _ = _stack(root)
    own = root / PALETTES_FOLDER / f"{name}.yml"
    if not own.is_file():
        return []
    ensure_inside(root, own)
    before = _drawn(root)
    failing = [
        finding.refusal
        for finding in _findings(root)
        if finding.refusal.code == codes.PALETTE_CONTRAST_INPUT
        and finding.refusal.suggestion
    ]
    if not failing:
        return []
    text = own.read_text()
    for refusal in failing:
        mode = refusal.field.partition(".")[0]
        text = _set_role(text, mode, "input", str(refusal.suggestion))
    own.write_text(text)
    after = _drawn(root)
    moved = []
    for refusal in failing:
        mode = refusal.field.partition(".")[0]
        colours = after[mode]
        ratio = contrast(over(colours["input"], colours["surface"]), colours["surface"])
        moved.append(
            {
                "file": own.relative_to(root).as_posix(),
                "field": refusal.field,
                "old": before[mode]["input"],
                "new": colours["input"],
                "ratio": math.floor(ratio * 100) / 100,
            }
        )
    return moved


def _set_role(text: str, mode: str, role: str, colour: str) -> str:
    """The palette file's text with role set to colour under mode, every other line
    and comment kept; a file of another shape is written again from its YAML."""
    lines = text.splitlines(keepends=True)
    value = f'"{colour}"'
    heading = next(
        (n for n, line in enumerate(lines) if re.match(rf"{mode}:\s*(#.*)?$", line)),
        None,
    )
    if heading is not None:
        end = heading + 1
        while end < len(lines) and (not lines[end].strip() or lines[end][0] in " \t#"):
            end += 1
        children = [n for n in range(heading + 1, end) if lines[n][0] in " \t"]
        first = lines[children[0]] if children else "  "
        indent = first[: len(first) - len(first.lstrip(" \t"))]
        found = next(
            (n for n in children if re.match(rf"[ \t]+{role}:", lines[n])), None
        )
        line = f"{indent}{role}: {value}\n"
        if found is not None:
            lines[found] = line
        else:
            lines.insert(heading + 1, line)
        result = "".join(lines)
    else:
        separator = "" if not text or text.endswith("\n") else "\n"
        result = f"{text}{separator}{mode}:\n  {role}: {value}\n"
    # The text edit stands only when it reads as the original plus the one role;
    # a flow mapping, a quoted key or a duplicate heading is written again.
    expected = yaml.safe_load(text) or {}
    if not isinstance(expected.get(mode), dict):
        expected[mode] = {}
    expected[mode][role] = colour
    try:
        edited = yaml.safe_load(result)
    except yaml.YAMLError:
        edited = None
    if edited == expected:
        return result
    return yaml.safe_dump(expected, sort_keys=False)


def _kit_files(root: Path) -> list[Path]:
    """Every report and custom block of the project: where a literal can sit."""
    blocks = sorted((root / BLOCKS_FOLDER).glob(f"*{BLOCK_SUFFIX}"))
    found = [*reports_of(root), *blocks]
    for path in found:
        ensure_inside(root, path)
    # A file the kit cannot read is listed by _unreadable and left as it is.
    return [path for path in found if read_utf8(path) is not None]


def _token(property_name: str, term: str) -> str | None:
    """The token a length literal is exactly, for a font-size or a space property;
    rem and em count at 16 px, as the kit's check measures them."""
    match = LENGTH.fullmatch(term)
    if match is None:
        return None
    px = float(match.group(1))
    if match.group(2).lower() != "px":
        px *= PX_PER_EM
    if property_name in SIZE_PROPERTIES:
        names = [name for name, size in SIZES.items() if size == px]
        return f"var(--mb-type-{names[0]})" if names else None
    names = [step for step, space in SPACES.items() if space == px]
    return f"var(--mb-space-{names[0]})" if names else None


def _rewrite(root: Path, path: Path) -> list[dict[str, object]]:
    """Rewrites each exact type-size or space literal in path to its token, on the
    line its declaration sits; a value written another way is left and listed.
    The file's bytes are kept but for the rewrite, line endings included, and two
    declarations on one line are two rewrites."""
    text = read_utf8(path)
    assert text is not None, "_kit_files keeps only UTF-8 files"
    lines = text.split("\n")
    done = []
    for declaration in declarations(text):
        name = declaration.property
        if name not in SIZE_PROPERTIES and name not in SPACE_PROPERTIES:
            continue
        terms = declaration.value.split()
        tokens = [_token(name, term) or term for term in terms]
        if tokens == terms:
            continue
        new = " ".join(tokens)
        number = declaration.line - 1
        pattern = re.compile(
            rf"(?<![\w-])({re.escape(name)}\s*:\s*){re.escape(declaration.value)}"
            r"(?=\s*(?:!\s*important\s*)?(?:[;\"'}]|$))",
            re.IGNORECASE | re.MULTILINE,
        )
        line, count = pattern.subn(rf"\g<1>{new}", lines[number], count=1)
        if count:
            lines[number] = line
            done.append(
                {
                    "file": path.relative_to(root).as_posix(),
                    "line": declaration.line,
                    "property": name,
                    "old": declaration.value,
                    "new": new,
                }
            )
    if done:
        path.write_bytes("\n".join(lines).encode())
    return done


def _write_blocks(root: Path) -> None:
    """The palette, look and kit blocks in every report, as mb fmt writes them."""
    check_project(root, write=True)


def _kit_refusals_left(root: Path) -> list[dict[str, object]]:
    """Every kit finding that still refuses in a report, block or page: a literal
    with no exact token, a misused role or a composition, for the agent to fix. A
    file that is not UTF-8 is listed by _unreadable instead."""
    left: list[dict[str, object]] = []
    for path in files_of(root):
        ensure_inside(root, path)
        if read_utf8(path) is None:
            continue
        shown = path.relative_to(root).as_posix()
        for finding in check_file(path, shown):
            refusal = finding.refusal
            if not finding.warning:
                left.append(
                    {
                        "file": shown,
                        "line": finding.line,
                        "code": refusal.code,
                        "field": refusal.field,
                        "value": refusal.value,
                        "suggestion": refusal.suggestion,
                    }
                )
    return left


def _unreadable(root: Path) -> list[dict[str, object]]:
    """Every report, block and page that is not UTF-8. The kit cannot read it, so
    none of its checks reach it; only the agent can save it as UTF-8."""
    left: list[dict[str, object]] = []
    for path in files_of(root):
        ensure_inside(root, path)
        if read_utf8(path) is None:
            shown = path.relative_to(root).as_posix()
            left.append({"file": shown} | _shown(not_utf8(shown)))
    return left


def _shown(finding: Finding) -> dict[str, object]:
    refusal = finding.refusal
    return {
        "code": refusal.code,
        "field": refusal.field,
        "value": refusal.value,
        "rule": refusal.rule,
        "suggestion": refusal.suggestion,
    }
