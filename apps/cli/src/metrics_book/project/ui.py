"""The `ui` block of shell.yml: which sections the web app serves, and where
links go when our screen for a resource is off."""

from collections.abc import Mapping, Sequence
from difflib import get_close_matches
from string import Formatter
from typing import Any, Final, NamedTuple

from metrics_book.output import codes

# The top-level screens, in navigation order. `shell.schema.json` closes the
# same list; a test keeps the two equal.
SECTIONS: Final = (
    "home",
    "catalog",
    "search",
    "inbox",
    "goals",
    "saved",
    "questions",
    "reports",
    "pages",
    "book",
    "settings",
    "admin",
)

# Link kind -> (placeholders, owning section).
LINK_KINDS: Final[Mapping[str, tuple[tuple[str, ...], str]]] = {
    "metric": (("dataset", "name"), "catalog"),
    "dataset": (("name",), "catalog"),
    "term": (("name",), "catalog"),
    "model": (("name",), "catalog"),
    "report": (("path",), "reports"),
    "page": (("path",), "pages"),
    "question": (("id",), "questions"),
}

# The kinds the core links to from alerts, notifications, pins, curation and
# answers, so a project that turns their section off must say where they go.
EMITTED_KINDS: Final = ("metric", "question")


UI_CODES: Final = (
    codes.SHELL_SECTION_UNKNOWN,
    codes.SHELL_SECTION_OFF,
    codes.SHELL_SECTIONS_WITHOUT_UI,
    codes.SHELL_LINK_KIND_UNKNOWN,
    codes.SHELL_LINK_PLACEHOLDER,
    codes.SHELL_LINK_NOT_HTTPS,
    codes.SHELL_LINK_MISSING,
)


class UiProblem(NamedTuple):
    where: tuple[str | int, ...]
    code: str
    value: object
    rule: str
    suggestion: str


def default_ui(ui: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """The block as the page catalog carries it, with every default filled."""
    ui = ui or {}
    return {
        "enabled": ui.get("enabled", True),
        "sections": {"off": list(ui.get("sections", {}).get("off", []))},
        "links": dict(ui.get("links", {})),
    }


def _placeholders(template: str) -> list[str] | None:
    try:
        return [
            name for _, name, _, _ in Formatter().parse(template) if name is not None
        ]
    except ValueError:
        return None


def ui_problems(shell: Mapping[str, Any]) -> list[UiProblem]:
    """Every way the `ui` block, with the groups and home beside it, cannot
    work. Names the schema already closed are not checked again."""
    ui = default_ui(shell.get("ui"))
    enabled = ui["enabled"]
    off = {s for s in SECTIONS if not enabled or s in ui["sections"]["off"]}
    found: list[UiProblem] = []
    if not enabled and ui["sections"]["off"]:
        found.append(
            UiProblem(
                ("ui", "sections"),
                codes.SHELL_SECTIONS_WITHOUT_UI,
                list(ui["sections"]["off"]),
                "With enabled: false nothing is served, so no section is listed",
                "Drop sections; nothing is served",
            )
        )

    def section_off(where: Sequence[str | int], section: str, what: str) -> None:
        found.append(
            UiProblem(
                tuple(where),
                codes.SHELL_SECTION_OFF,
                section,
                f"{what} needs the {section} section, which is off",
                f"Remove the entry, or turn {section} back on",
            )
        )

    for i, group in enumerate(shell.get("groups", [])):
        if group.get("book") and "book" in off:
            section_off(("groups", i, "book"), "book", "The Metrics Book group")
        for j, entry in enumerate(group.get("pages", [])):
            where = ("groups", i, "pages", j)
            if isinstance(entry, dict) and "app" in entry:
                if entry["app"] in off:
                    section_off(where, entry["app"], f"The {entry['app']} entry")
            elif "pages" in off:
                section_off(where, "pages", "A page in a group")
    if shell.get("home", {}).get("metrics") and "home" in off:
        section_off(("home", "metrics"), "home", "The home's key numbers")

    for kind, template in ui["links"].items():
        if kind not in LINK_KINDS:
            near = get_close_matches(kind, list(LINK_KINDS), 1, 0)
            found.append(
                UiProblem(
                    ("ui", "links", kind),
                    codes.SHELL_LINK_KIND_UNKNOWN,
                    kind,
                    "A link kind is one of: " + ", ".join(LINK_KINDS),
                    near[0],
                )
            )
            continue
        if template is None:
            continue
        at = ("ui", "links", kind)
        needed = LINK_KINDS[kind][0]
        if not template.startswith("https://") or len(template) <= len("https://"):
            fixed = "https://" + template.split("://", 1)[-1].lstrip("/")
            found.append(
                UiProblem(
                    at,
                    codes.SHELL_LINK_NOT_HTTPS,
                    template,
                    "A link template is an absolute https URL",
                    fixed,
                )
            )
        used = _placeholders(template)
        if used is None or set(used) != set(needed):
            found.append(
                UiProblem(
                    at,
                    codes.SHELL_LINK_PLACEHOLDER,
                    template,
                    f"A {kind} link uses exactly "
                    + ", ".join("{" + n + "}" for n in needed),
                    "Use " + ", ".join("{" + n + "}" for n in needed),
                )
            )

    for kind in EMITTED_KINDS:
        owner = LINK_KINDS[kind][1]
        if owner in off and kind not in ui["links"]:
            found.append(
                UiProblem(
                    ("ui", "links"),
                    codes.SHELL_LINK_MISSING,
                    kind,
                    f"Alerts, notifications and answers link to a {kind} while "
                    f"the {owner} section is off",
                    f"Add links.{kind}: <https template using "
                    + ", ".join("{" + n + "}" for n in LINK_KINDS[kind][0])
                    + f">, or accept no link with links: {{{kind}: null}}",
                )
            )
    return found
