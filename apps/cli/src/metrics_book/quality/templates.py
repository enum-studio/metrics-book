"""The documentation templates of the quality score (spec Q2).

One template per resource type. A project's `conventions.yml` may carry an
optional `documentation:` key; omitted, each type uses the core standard below.
The key holds typed literals only: section names, `required`, `applies_to` and
`off`. It never holds expressions or plugins.
"""

import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from difflib import get_close_matches
from typing import Literal

from metrics_book.output import codes

TYPES = ("metric", "dataset", "model", "source", "page", "block")
SECTION_NAME = re.compile(r"[A-Za-z][A-Za-z0-9 '-]{0,59}")
APPLIES_TO = re.compile(r"[a-z][a-z_]*:[a-z0-9_.]{1,60}")
SECTION_KEYS = ("name", "required", "applies_to")
TEMPLATE_KEYS = ("sections", "off")
# The standard each type's core template comes from.
CORE_FILES: Mapping[str, str] = {
    "metric": "docs/standards/naming.md",
    "model": "docs/standards/sql.md",
    "source": "docs/standards/pipelines.md",
    "dataset": "docs/standards/modeling.md",
    "page": "docs/standards/naming.md",
    "block": "docs/standards/naming.md",
}
CONVENTIONS_FILE = "conventions.yml"
# The quality check a page has for its blocks, beside its own sections.
BLOCK_CHECK = "block_about"
Problem = Callable[..., None]
Mapper = Callable[[object, str], dict[str, object]]


@dataclass(frozen=True)
class Section:
    id: str
    name: str
    required: bool = False
    # A tag, or several of which one is enough.
    applies_to: str | tuple[str, ...] | None = None
    share: Literal["columns", "dimensions"] | None = None
    origin: Literal["core", "project"] = "core"
    # False is "allowed, not asked": shown when written, never warned about or
    # scored. Only a core section of a block is.
    asked: bool = True


@dataclass(frozen=True)
class Template:
    type: str
    sections: tuple[Section, ...]
    file: str


def slug(name: str) -> str:
    """`When to use` is `when_to_use`: a stable id for a section."""
    return re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_")


def _core(
    name: str,
    *,
    required: bool = False,
    share: Literal["columns", "dimensions"] | None = None,
    section_id: str | None = None,
    applies_to: str | tuple[str, ...] | None = None,
    asked: bool = True,
) -> Section:
    return Section(
        section_id or slug(name), name, required, applies_to, share, asked=asked
    )


# A model carries the tag of its layer (`layer_tags`), so a section can ask less
# of the steps before a mart.
MART = "layer:mart"
INTERMEDIATE = "layer:intermediate"
LAYER_TAGS: Mapping[str, str] = {
    "marts": MART,
    "intermediate": INTERMEDIATE,
    "staging": "layer:staging",
}


CORE_SECTIONS: Mapping[str, tuple[Section, ...]] = {
    "metric": (
        _core("Definition", required=True),
        _core("When to use", required=True),
        _core("Formula", required=True),
        _core("Why it matters"),
        _core("Not for"),
        _core("Not the same as"),
        _core("Caveats"),
        _core("Decisions"),
        _core("When it moves"),
        _core("Moves with"),
        _core("Read it by"),
        _core("Also called"),
    ),
    "model": (
        _core("Grain first", required=True, section_id="grain"),
        _core("Purpose", applies_to=(MART, INTERMEDIATE)),
        _core("How it is worked out", applies_to=(MART, INTERMEDIATE)),
        _core("Leaves out", applies_to=MART),
        _core("Known limits", applies_to=MART),
        _core("Columns described", share="columns", section_id="columns_described"),
        _core("Primary key named", section_id="primary_key_named"),
    ),
    "source": (
        _core("Description", required=True, section_id="description"),
        _core("Columns described", share="columns", section_id="columns_described"),
        _core("Loader and schedule named", section_id="loader_and_schedule"),
    ),
    "dataset": (
        _core("Description", required=True, section_id="description"),
        _core(
            "Dimensions described",
            share="dimensions",
            section_id="dimensions_described",
        ),
        _core("Who it is for", section_id="audience"),
    ),
    # A page answers these in its file's `about:`, not in a description.
    "page": (
        _core("Question"),
        _core("Decision"),
        _core("Action"),
    ),
    # A data block answers these in its own `about:`. The keys are part of the
    # page format, so they are always allowed; `documentation.block` decides
    # what is asked and of which blocks (`block:<kind>`).
    "block": (
        _core("Question"),
        _core("Decision", asked=False),
        _core("Action", asked=False),
    ),
}


@dataclass(frozen=True)
class Documentation:
    """What the project's `documentation:` key sets; empty when it is omitted."""

    sections: Mapping[str, tuple[Section, ...]] = field(default_factory=dict)
    off: Mapping[str, tuple[str, ...]] = field(default_factory=dict)

    def template(self, type_: str) -> Template:
        off = set(self.off.get(type_, ()))
        by_name = {s.name.casefold(): s for s in self.sections.get(type_, ())}
        merged: list[Section] = []
        for section in CORE_SECTIONS[type_]:
            if section.name in off:
                # A block's key stays in the format: off ends only the request.
                if type_ == "block":
                    merged.append(replace(section, asked=False))
                continue
            override = by_name.pop(section.name.casefold(), None)
            merged.append(
                section
                if override is None
                else Section(
                    section.id,
                    section.name,
                    override.required or section.required,
                    override.applies_to or section.applies_to,
                    section.share,
                    "core",
                )
            )
        merged.extend(by_name.values())
        changed = bool(self.sections.get(type_) or self.off.get(type_))
        file = CONVENTIONS_FILE if changed else CORE_FILES[type_]
        return Template(type_, tuple(merged), file)

    @property
    def metric_labels(self) -> tuple[str, ...]:
        """Labels a metric description may carry beyond the core ones."""
        core = {s.name.casefold() for s in CORE_SECTIONS["metric"]}
        return tuple(
            s.name
            for s in self.sections.get("metric", ())
            if s.name.casefold() not in core
        )


def listed_sections(template: Template) -> list[dict[str, object]]:
    """A template's sections as `mb conventions` shows them: whether each is the
    core's or the project's, where it applies (null is everywhere), whether it is
    asked for and whether leaving it out is refused."""
    return [
        {
            "id": s.id,
            "name": s.name,
            "origin": s.origin,
            "applies_to": list(s.applies_to)
            if isinstance(s.applies_to, tuple)
            else s.applies_to,
            "asked": s.asked,
            "required": s.required,
        }
        for s in template.sections
    ]


def split_points(points: int, count: int) -> list[int]:
    """Whole points, evenly. The remainder goes one point each to the first
    sections in template order, so the required sections, listed first, take it."""
    if count == 0:
        return []
    base, extra = divmod(points, count)
    return [base + (1 if index < extra else 0) for index in range(count)]


def applies(section: Section, tags: Sequence[str]) -> bool:
    wanted = section.applies_to
    if wanted is None:
        return True
    return any(tag in tags for tag in ([wanted] if isinstance(wanted, str) else wanted))


def _applies_to(value: object) -> str | tuple[str, ...] | None:
    if isinstance(value, list):
        return tuple(str(tag) for tag in value)
    return value if isinstance(value, str) else None


def _is_applies_to(value: object) -> bool:
    if isinstance(value, list):
        return bool(value) and all(
            isinstance(tag, str) and APPLIES_TO.fullmatch(tag) for tag in value
        )
    return isinstance(value, str) and bool(APPLIES_TO.fullmatch(value))


def _kinds() -> list[str]:
    # Read here: block_about reads this module's templates.
    from metrics_book.block_about import data_blocks

    return sorted(f"block:{kind}" for kind in data_blocks())


def unknown_kinds(applies_to: object) -> list[str]:
    """The `block:<kind>` tags that name no data block."""
    tags = applies_to if isinstance(applies_to, list) else [applies_to]
    named = [tag for tag in tags if isinstance(tag, str) and tag.startswith("block:")]
    return [tag for tag in named if tag not in _kinds()]


def nearest_kind(tag: str) -> str:
    return get_close_matches(tag, _kinds(), n=1, cutoff=0)[0]


def parse_documentation(
    value: object, problem: Problem, mapping: Mapper
) -> Documentation:
    """Read the `documentation:` key, reporting every fault through `problem`
    (field, value, rule, suggestion, code)."""
    sections: dict[str, tuple[Section, ...]] = {}
    off: dict[str, tuple[str, ...]] = {}
    for type_, template in mapping(value, "documentation").items():
        where = f"documentation.{type_}"
        if type_ not in TYPES:
            problem(
                where,
                type_,
                f"A resource type: {', '.join(TYPES)}.",
                f"Use one of {', '.join(TYPES)} or remove this entry.",
                codes.CONVENTIONS_UNKNOWN,
            )
            continue
        body = mapping(template, where)
        for key in sorted(body.keys() - set(TEMPLATE_KEYS)):
            problem(
                f"{where}.{key}",
                key,
                f"A template key: {', '.join(TEMPLATE_KEYS)}.",
                "Use sections or off, or remove this entry.",
                codes.CONVENTIONS_UNKNOWN,
            )
        core = {s.name.casefold(): s for s in CORE_SECTIONS[type_]}
        listed = body.get("off", [])
        if not isinstance(listed, list):
            problem(
                f"{where}.off",
                listed,
                "A list of core section names.",
                "Use a list such as [Not for].",
            )
            listed = []
        turned_off: list[str] = []
        for index, name in enumerate(listed):
            target = f"{where}.off[{index}]"
            section = core.get(name.casefold()) if isinstance(name, str) else None
            if section is None:
                problem(
                    target,
                    name,
                    "The name of a core section of this template.",
                    "Use one of "
                    + ", ".join(s.name for s in CORE_SECTIONS[type_])
                    + ".",
                    codes.CONVENTIONS_UNKNOWN,
                )
            elif section.required:
                problem(
                    target,
                    name,
                    f"{section.name} is required and mb check already requires it.",
                    f"Remove {section.name} from off.",
                    codes.CONVENTIONS_REQUIRED_SECTION_OFF,
                )
            else:
                turned_off.append(section.name)
        if turned_off:
            off[type_] = tuple(turned_off)
        entries = body.get("sections", [])
        if not isinstance(entries, list):
            problem(
                f"{where}.sections",
                entries,
                "A list of sections.",
                "Use a list such as [{name: Accounting treatment}].",
            )
            entries = []
        added: list[Section] = []
        seen: set[str] = set()
        for index, entry in enumerate(entries):
            target = f"{where}.sections[{index}]"
            item = mapping(entry, target)
            for key in sorted(item.keys() - set(SECTION_KEYS)):
                problem(
                    f"{target}.{key}",
                    key,
                    f"A section key: {', '.join(SECTION_KEYS)}.",
                    "Remove this entry. Sharing belongs to the core sections.",
                    codes.CONVENTIONS_UNKNOWN,
                )
            name = item.get("name")
            if not isinstance(name, str) or not SECTION_NAME.fullmatch(name):
                problem(
                    f"{target}.name",
                    name,
                    "A name of 1 to 60 letters, digits, spaces, apostrophes or "
                    "hyphens, starting with a letter.",
                    "Use a name such as Accounting treatment.",
                )
                continue
            if name.casefold() in seen or name.casefold() in {
                t.casefold() for t in turned_off
            }:
                problem(
                    f"{target}.name",
                    name,
                    "A section appears once per template and not also in off.",
                    "Remove the duplicate.",
                    codes.CONVENTIONS_CONFLICT,
                )
                continue
            if type_ == "block" and slug(name) == "opens":
                problem(
                    f"{target}.name",
                    name,
                    "A block's about: keeps opens: for the press a question needs.",
                    "Give the section another name.",
                    codes.CONVENTIONS_CONFLICT,
                )
                continue
            seen.add(name.casefold())
            required = item.get("required", False)
            applies_to = item.get("applies_to")
            if type(required) is not bool:
                problem(
                    f"{target}.required",
                    required,
                    "true or false.",
                    "Use true or false.",
                )
                required = False
            if applies_to is not None and not _is_applies_to(applies_to):
                problem(
                    f"{target}.applies_to",
                    applies_to,
                    "A tag such as unit:money, a page's label such as label:sales, a "
                    "model's layer such as layer:mart, a block's kind such as "
                    "block:table, or a list of them.",
                    "Write each tag as key:value in lower case.",
                )
                applies_to = None
            for tag in unknown_kinds(applies_to):
                problem(
                    f"{target}.applies_to",
                    tag,
                    f"No data block is of the kind {tag.removeprefix('block:')}, "
                    "so this would apply to nothing.",
                    f"Use {nearest_kind(tag)}.",
                )
            existing = core.get(name.casefold())
            if existing is not None and existing.required:
                if item.get("required") is False:
                    problem(
                        f"{target}.required",
                        False,
                        f"{existing.name} is required and mb check already "
                        "requires it.",
                        "Remove required: false.",
                        codes.CONVENTIONS_REQUIRED_SECTION_OFF,
                    )
                if applies_to is not None:
                    problem(
                        f"{target}.applies_to",
                        applies_to,
                        f"{existing.name} is required for every {type_}.",
                        "Remove applies_to.",
                        codes.CONVENTIONS_REQUIRED_SECTION_OFF,
                    )
            added.append(
                Section(
                    existing.id if existing else slug(name),
                    existing.name if existing else name,
                    bool(required),
                    _applies_to(applies_to),
                    existing.share if existing else None,
                    "core" if existing else "project",
                )
            )
        if added:
            sections[type_] = tuple(added)
    return Documentation(sections, off)
