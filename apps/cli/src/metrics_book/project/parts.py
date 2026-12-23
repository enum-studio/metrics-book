"""The `parts` block of shell.yml: what the project chose for each part of the
screen (docs/specs/2026-12-23-parts-and-templates.md, D1 and D5).

The navigation takes a template and settings, and the front screen of a section
takes a screen of the project's own. What a navigation may be told comes from
packages/parts/nav.yml, copied into the package by sync_assets.py. A screen of
an app is checked against apps/ by metrics_book.project.app_files. The api
shows each screen only to a person who may open it."""

import json
import re
from collections.abc import Mapping
from difflib import get_close_matches
from functools import cache
from typing import Any, Final, NamedTuple

import yaml

from metrics_book.assets import ASSETS
from metrics_book.output import codes
from metrics_book.project.pages import page_parameter

NAV: Final = "nav"
# The sections whose front screen a project may replace, in navigation order.
FRONT_SCREENS: Final = ("home", "catalog", "goals", "questions", "reports")
PARTS: Final = (NAV, *FRONT_SCREENS)
DEFAULT_TEMPLATE: Final = "side"
# The role a project gives everyone: "what every viewer may see" is what the
# channel and domain rules mean by open (checks/cerbos.py, dataset_catalog.py).
EVERYONE_ROLE: Final = "viewer"

# What refuses a build; shell.screen_audience only warns.
PART_ERROR_CODES: Final = (
    codes.SHELL_PART_UNKNOWN,
    codes.SHELL_SETTING_UNKNOWN,
    codes.SHELL_PART_CHOICE,
)
_OWN_TEMPLATE: Final = re.compile(r"shell/[^/]+\.js")


class PartProblem(NamedTuple):
    where: tuple[str | int, ...]
    code: str
    value: str
    rule: str
    suggestion: str
    severity: str = "error"


@cache
def nav_definition() -> dict[str, Any]:
    """packages/parts/nav.yml: the navigation's settings, templates and rules."""
    return dict(yaml.safe_load((ASSETS / "parts/nav.yml").read_text()))


def nav_help() -> str:
    """mb help parts nav, written from nav.yml and nav.schema.json."""
    definition = nav_definition()
    schema = json.loads((ASSETS / "parts" / definition["gives"]).read_text())
    settings = "\n".join(
        f"- {name} ({each['type']}): {each['says']}. Values: {', '.join(each['of'])}"
        for name, each in definition["settings"].items()
    )
    rules = "\n".join(
        f"- {rule['id']}: {rule['says']} Why: {rule['why']} "
        f"checked_by: {rule['checked_by']}"
        + (" (planned, not built yet)" if rule.get("planned") else "")
        for rule in definition["rules"]
    )
    shapes = "\n".join(
        f"- {label}: {_fields(shape)}"
        for label, shape in (
            ("object", schema),
            *((name, schema["$defs"][name]) for name in ("entry", "tool", "count")),
        )
    )
    return f"""In shell.yml. Without parts.nav the navigation is ours.

    parts:
      nav:
        template: {DEFAULT_TEMPLATE}
        settings:
          hide: [resources, help]
          order: [search, home, groups]

Templates: {", ".join(definition["templates"])}. none shows the logo and the
account button with no list. A template of the project's own is not built yet.
The navigation cannot be off.

## Settings

{settings}

hide takes a button or list out of the navigation. Its screen still opens by
address and from links. A section that is off (ui.sections.off) is not served and
is not in the navigation either.

Drawn by the host whatever the template: {", ".join(definition["outside"])}.

## The contract, {definition["contract"]}

What every navigation draws. A field marked ? can be left out.

{shapes}

## Rules

{rules}"""


def _fields(shape: Mapping[str, Any]) -> str:
    required = shape.get("required", [])
    return ", ".join(
        name if name in required else f"{name}?" for name in shape["properties"]
    )


def screen_choices(part: str) -> str:
    return (
        f"{part} takes screen: {{page: <page path>}} or "
        f"screen: {{app: <name>, screen: <screen name>}}; leave {part} out for ours"
    )


def _nav_choices() -> str:
    return (
        f"template ({', '.join(nav_definition()['templates'])}) and settings "
        f"({', '.join(nav_definition()['settings'])})"
    )


def _nearest(value: str, known: tuple[str, ...] | list[str]) -> str:
    return get_close_matches(value, list(known), 1, 0)[0]


def _shown(value: object) -> str:
    return value if isinstance(value, str) else json.dumps(value)


def app_screen(part: object) -> tuple[str, str] | None:
    """The app and screen a front screen names, when it names one."""
    screen = part.get("screen") if isinstance(part, Mapping) else None
    if not isinstance(screen, Mapping) or set(screen) != {"app", "screen"}:
        return None
    app, name = screen["app"], screen["screen"]
    return (app, name) if isinstance(app, str) and isinstance(name, str) else None


def page_screen(part: object) -> str | None:
    """The page a front screen names, when it names one."""
    screen = part.get("screen") if isinstance(part, Mapping) else None
    if not isinstance(screen, Mapping) or set(screen) != {"page"}:
        return None
    return screen["page"] if isinstance(screen["page"], str) else None


def part_problems(
    shell: Mapping[str, Any], pages: Mapping[str, Mapping[str, Any] | None]
) -> list[PartProblem]:
    """Every way the `parts` block cannot work, apps apart. `pages` holds the
    project's pages by path, with None for one whose file does not read."""
    found: list[PartProblem] = []
    for name, part in shell.get("parts", {}).items():
        where = ("parts", name)
        if name not in PARTS:
            found.append(
                PartProblem(
                    where,
                    codes.SHELL_PART_UNKNOWN,
                    name,
                    "A part is one of: " + ", ".join(PARTS),
                    _nearest(name, PARTS),
                )
            )
        elif name == NAV:
            found += _nav_problems(part)
        else:
            found += _screen_problems(name, part, pages)
    return found


def _nav_problems(part: object) -> list[PartProblem]:
    where: tuple[str | int, ...] = ("parts", NAV)
    definition = nav_definition()
    templates: list[str] = definition["templates"]
    if not isinstance(part, Mapping):
        return [
            PartProblem(
                where,
                codes.SHELL_PART_CHOICE,
                _shown(part),
                f"nav takes {_nav_choices()}",
                f"nav: {{template: {part if part in templates else DEFAULT_TEMPLATE}}}",
            )
        ]
    found = [
        PartProblem(
            (*where, key),
            codes.SHELL_PART_CHOICE,
            key,
            f"nav has no choice {key}: it takes {_nav_choices()}",
            "Use template: none for the logo and the account button with no list"
            if key == "off"
            else f"Remove {key}",
        )
        for key in part
        if key not in ("template", "settings")
    ]
    template = part.get("template", DEFAULT_TEMPLATE)
    if template not in templates:
        own = isinstance(template, str) and _OWN_TEMPLATE.fullmatch(template)
        found.append(
            PartProblem(
                (*where, "template"),
                codes.SHELL_PART_CHOICE,
                _shown(template),
                ("A navigation of the project's own is not built yet: " if own else "")
                + f"nav.template is one of: {', '.join(templates)}",
                f"Use {', '.join(templates[:-1])} or {templates[-1]}"
                if own
                else _nearest(_shown(template), templates),
            )
        )
    known = definition["settings"]
    for setting, values in part.get("settings", {}).items():
        at = (*where, "settings", setting)
        if setting not in known:
            found.append(
                PartProblem(
                    at,
                    codes.SHELL_SETTING_UNKNOWN,
                    setting,
                    "A setting of nav is one of: " + ", ".join(known),
                    _nearest(setting, list(known)),
                )
            )
            continue
        allowed: list[str] = known[setting]["of"]
        found += [
            PartProblem(
                (*at, i),
                codes.SHELL_SETTING_UNKNOWN,
                value,
                f"nav.settings.{setting} lists: {', '.join(allowed)}",
                _nearest(value, allowed),
            )
            for i, value in enumerate(values)
            if value not in allowed
        ]
    return found


def _screen_problems(
    name: str, part: object, pages: Mapping[str, Mapping[str, Any] | None]
) -> list[PartProblem]:
    where: tuple[str | int, ...] = ("parts", name)
    if not isinstance(part, Mapping):
        return [
            PartProblem(
                where,
                codes.SHELL_PART_CHOICE,
                _shown(part),
                screen_choices(name),
                f"{name}: {{screen: {{page: <page path>}}}}",
            )
        ]
    found = [
        PartProblem(
            (*where, key),
            codes.SHELL_PART_CHOICE,
            key,
            f"{name} has no choice {key}: {screen_choices(name)}",
            f"Run mb shell sections off {name}" if key == "off" else f"Remove {key}",
        )
        for key in part
        if key != "screen"
    ]
    if "screen" not in part:
        return found
    page = page_screen(part)
    if page is None:
        if app_screen(part) is None:
            found.append(
                PartProblem(
                    (*where, "screen"),
                    codes.SHELL_PART_CHOICE,
                    _shown(part["screen"]),
                    screen_choices(name),
                    "Name either a page, or an app and one of its screens",
                )
            )
        return found
    at = (*where, "screen", "page")
    if page not in pages:
        near = get_close_matches(page, list(pages), 1, 0)
        found.append(
            PartProblem(
                at,
                codes.PAGES_UNKNOWN_PAGE,
                page,
                "A front screen names a page in pages/, by its path",
                near[0] if near else "Add the page under pages/, or remove screen",
            )
        )
        return found
    if page_parameter(page, pages):
        found.append(
            PartProblem(
                at,
                codes.SHELL_PART_CHOICE,
                page,
                "A front screen has no entity to open, so it cannot be a page for one",
                "Name a page with no [..] in its path",
            )
        )
        return found
    # A sub page needs its parent's audience too.
    parent = page.rpartition("/")[0]
    for path in (page, *((parent,) if parent in pages else ())):
        document = pages[path]
        if document is None:
            continue
        audience = document.get("audience", "everyone")
        if audience != "everyone" and EVERYONE_ROLE not in audience:
            found.append(
                PartProblem(
                    at,
                    codes.SHELL_SCREEN_AUDIENCE,
                    page,
                    f"Fewer people may open pages/{path}.yml than see {name}: "
                    "everyone else gets our screen",
                    f"Set audience: everyone in pages/{path}.yml, or keep it",
                    "warning",
                )
            )
            break
    return found


def compiled_parts(parts: Mapping[str, Any]) -> dict[str, Any]:
    """The checked block as the page catalog carries it: the navigation with its
    defaults filled, and the front screens. Empty when the project chose nothing."""
    compiled: dict[str, Any] = {}
    if nav := parts.get(NAV):
        settings = nav.get("settings", {})
        compiled[NAV] = {
            "template": nav.get("template", DEFAULT_TEMPLATE),
            "hide": list(settings.get("hide", [])),
            "order": list(settings.get("order", [])),
        }
    screens = {
        name: dict(screen)
        for name in FRONT_SCREENS
        if (screen := parts.get(name, {}).get("screen"))
    }
    if screens:
        compiled["screens"] = screens
    return compiled
