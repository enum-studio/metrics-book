"""The `ui` block of shell.yml: which sections the web app serves, and where
links go when our screen for a resource is off.

A section that is off hides screens only. Shell groups, `{"app": ...}`,
`book: true` and `home.metrics` stay navigation data a custom frontend reads
from /api/v1/shell, and the resolver never links into an off section: it
links to the kind's template, or not at all. The api serves no apps while
`pages` is off, since they stand in the groups of pages."""

import re
from collections.abc import Mapping
from difflib import get_close_matches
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
    "apps",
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


UI_CODES: Final = (
    codes.SHELL_SECTION_UNKNOWN,
    codes.SHELL_SECTIONS_WITHOUT_UI,
    codes.SHELL_LINK_KIND_UNKNOWN,
    codes.SHELL_LINK_PLACEHOLDER,
    codes.SHELL_LINK_NOT_HTTPS,
)

# The one definition of a valid template. apps/api/src/services/ui-core.ts
# holds the same patterns, and apps/cli/tests/pages/link_templates.json the
# templates both must judge alike.
PLACEHOLDER: Final = re.compile(r"\{([^{}]*)\}")
_BARE: Final = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_SPACE_OR_CONTROL: Final = re.compile(
    r"[\x00-\x20\x7f-\x9f\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]"
)
_NOT_IN_URL: Final = re.compile(r"[<>|\"\\`^#()']")
_AUTHORITY: Final = re.compile(
    r"(?:\[[0-9A-Fa-f:.]+\]|[^@:/?\[\]()']+)(?::[0-9]{1,5})?"
)


class UiProblem(NamedTuple):
    where: tuple[str | int, ...]
    code: str
    value: object
    rule: str
    suggestion: str


class TemplateProblem(NamedTuple):
    code: str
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


def template_problem(kind: str, template: str) -> TemplateProblem | None:
    """Why a template of a kind cannot work, or None. A valid template is an
    absolute https URL with a literal host, no user name or password, no
    placeholder in its scheme, host or port, no whitespace or control
    character, none of `( ) [ ] < > " ' \\ | ` ^ { }` outside a placeholder
    (brackets only around an IPv6 host), no fragment, and exactly the kind's
    placeholders, each bare."""
    needed = LINK_KINDS[kind][0]
    if not template.startswith("https://"):
        return TemplateProblem(
            codes.SHELL_LINK_NOT_HTTPS,
            "A link template is an absolute https URL",
            "https://" + template.split("://", 1)[-1].lstrip("/"),
        )
    names = PLACEHOLDER.findall(template)
    literal = PLACEHOLDER.sub("", template)
    if (
        not all(_BARE.fullmatch(name) for name in names)
        or "{" in literal
        or "}" in literal
        or set(names) != set(needed)
    ):
        return TemplateProblem(
            codes.SHELL_LINK_PLACEHOLDER,
            f"A {kind} link uses exactly "
            + ", ".join("{" + n + "}" for n in needed)
            + ", each bare: no format, conversion or index, and no other brace",
            "Use " + ", ".join("{" + n + "}" for n in needed),
        )
    if _SPACE_OR_CONTROL.search(literal) or _NOT_IN_URL.search(literal):
        return TemplateProblem(
            codes.SHELL_LINK_NOT_HTTPS,
            "A link template is one URL: no whitespace, control character, "
            "fragment or any of ( ) [ ] < > \" ' \\ | ` ^",
            "Percent-encode the character, or drop it and any #fragment",
        )
    authority = re.match(r"[^/?]*", template[len("https://") :])
    if (
        authority is None
        or "{" in authority.group()
        or not _AUTHORITY.fullmatch(authority.group())
        or re.search(r"[\[\]]", template[len("https://") + authority.end() :])
    ):
        return TemplateProblem(
            codes.SHELL_LINK_NOT_HTTPS,
            "A link template names a literal host: no user name or password, "
            "no placeholder in its host or port, a numeric port, and brackets "
            "only around an IPv6 host",
            "https://portal.example.com/" + "/".join("{" + n + "}" for n in needed),
        )
    return None


def template_parts(template: str) -> list[tuple[str, str | None]]:
    """A valid template as its literal text and the placeholder after each."""
    parts: list[tuple[str, str | None]] = []
    at = 0
    for match in PLACEHOLDER.finditer(template):
        parts.append((template[at : match.start()], match.group(1)))
        at = match.end()
    if at < len(template):
        parts.append((template[at:], None))
    return parts


def ui_problems(shell: Mapping[str, Any]) -> list[UiProblem]:
    """Every way the `ui` block cannot work. Names the schema already closed
    are not checked again."""
    ui = default_ui(shell.get("ui"))
    found: list[UiProblem] = []
    if not ui["enabled"] and ui["sections"]["off"]:
        found.append(
            UiProblem(
                ("ui", "sections"),
                codes.SHELL_SECTIONS_WITHOUT_UI,
                list(ui["sections"]["off"]),
                "With enabled: false nothing is served, so no section is listed",
                "Drop sections; nothing is served",
            )
        )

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
        problem = template_problem(kind, template)
        if problem is not None:
            found.append(
                UiProblem(
                    ("ui", "links", kind),
                    problem.code,
                    template,
                    problem.rule,
                    problem.suggestion,
                )
            )
    return found
