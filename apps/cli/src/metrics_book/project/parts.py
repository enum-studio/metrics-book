"""The `parts` block of shell.yml: what the project chose for each part of the
screen (docs/specs/2026-12-23-parts-and-templates.md, D1 and D5).

The navigation takes a template and settings, and the front screen of a section
takes a screen of the project's own. What a navigation may be told comes from
packages/parts/nav.yml, copied into the package by sync_assets.py. A screen of
an app is checked against apps/ by metrics_book.project.app_files. The api
shows each screen only to a person who may open it."""

import hashlib
import json
import re
from collections.abc import Collection, Mapping
from difflib import get_close_matches
from functools import cache
from pathlib import Path
from typing import Any, Final, NamedTuple

import yaml

from metrics_book.assets import ASSETS
from metrics_book.output import codes
from metrics_book.project.pages import page_parameter
from metrics_book.project.scripts import SCRIPT_NAME, script_text

NAV: Final = "nav"
# The sections whose front screen a project may replace, in navigation order.
FRONT_SCREENS: Final = ("home", "catalog", "goals", "questions", "reports")
PARTS: Final = (NAV, *FRONT_SCREENS)
DEFAULT_TEMPLATE: Final = "side"
# The role a project gives everyone: "what every viewer may see" is what the
# channel and domain rules mean by open (checks/cerbos.py, dataset_catalog.py).
EVERYONE_ROLE: Final = "viewer"

# What refuses a build; shell.screen_audience and shell.screen_off only warn.
PART_ERROR_CODES: Final = (
    codes.SHELL_PART_UNKNOWN,
    codes.SHELL_SETTING_UNKNOWN,
    codes.SHELL_PART_CHOICE,
    codes.SHELL_TEMPLATE_MISSING,
    codes.SHELL_TEMPLATE_UNSAFE,
    codes.SHELL_TEMPLATE_LITERAL,
    codes.SHELL_TEMPLATE_CLASS,
)
OWN_TEMPLATE: Final = re.compile(rf"shell/{SCRIPT_NAME}")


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


def own_template(template: object) -> bool:
    """Whether a template names a script of the project's own."""
    return isinstance(template, str) and OWN_TEMPLATE.fullmatch(template) is not None


def _setting_line(name: str, each: Mapping[str, Any]) -> str:
    if bounds := each.get("bounds"):
        values = "; ".join(
            f"with place {place} {b['min']} to {b['max']}, default {b['default']}"
            for place, b in bounds.items()
        )
    else:
        values = ", ".join(each["of"])
    only = " A drawing of your own only." if each.get("own_only") else ""
    return f"- {name} ({each['type']}): {each['says']}. Values: {values}.{only}"


def nav_help() -> str:
    """mb help parts nav, written from nav.yml and nav.schema.json."""
    definition = nav_definition()
    script = definition["script"]
    schema = json.loads((ASSETS / "parts" / definition["gives"]).read_text())
    defs = schema["$defs"]
    settings = "\n".join(
        _setting_line(name, each) for name, each in definition["settings"].items()
    )
    rules = "\n".join(
        f"- {rule['id']}: {rule['says']} Why: {rule['why']} "
        f"checked_by: {rule['checked_by']}"
        for rule in definition["rules"]
    )
    shapes = "\n".join(
        f"- {label}: {_fields(shape)}"
        for label, shape in (
            ("object", schema),
            *(
                (name, defs[name])
                for name in ("brand", "team", "entry", "tool", "count", "uncounted")
            ),
        )
    )
    values = "\n".join(
        f"- {label}: {', '.join(enum)}"
        for label, enum in (
            ("entry.kind", defs["entry"]["properties"]["kind"]["enum"]),
            ("entry.current", defs["entry"]["properties"]["current"]["enum"]),
            ("tool.id", defs["tool"]["properties"]["id"]["enum"]),
        )
    )
    runtime = "\n".join(
        f"- {each['call']}: {each['says']}" for each in definition["runtime"]
    )
    checks = "\n".join(
        f"- {each['code']}: {each['says']}" for each in definition["checks"]
    )
    example, top_example = (
        "\n".join(f"    {line}".rstrip() for line in definition[key].splitlines())
        for key in ("example", "top_example")
    )
    return f"""In shell.yml. Without parts.nav the navigation is ours.

    parts:
      nav:
        template: {DEFAULT_TEMPLATE}
        settings:
          hide: [resources, help]
          order: [search, home, groups]

Templates: {", ".join(definition["templates"])}, or a drawing of your own,
{definition["own_template"]}. none shows the logo and the account button with no
list. The navigation cannot be off.

## Settings

{settings}

hide takes a button or list out of the navigation. Its screen still opens by
address and from links. A section that is off (ui.sections.off) is not served and
is not in the navigation either.

Drawn by the host whatever the template: {", ".join(definition["outside"])}.
{script["outside"]}

## A drawing of your own

{script["says"]} At most {script["max_bytes"]} bytes, UTF-8.

    mb shell template new tabs     # writes shell/tabs.js, a working start
    mb shell template copy side    # writes shell/side.js, a copy of ours
    mb shell parts                 # what the project chose
    mb check
    mb shell preview               # pictures and tests, on the dev stack

    parts:
      nav:
        template: shell/tabs.js
        settings:
          place: top
          size: 64

{script["copy"]}

## The runtime in the frame

{runtime}

{script["press"]}

{script["fallback"]}

{script["loop"]}

{script["keys"]}

{example}

## Across the top

There is no bar of ours to choose: a bar over the screen is a drawing of your
own with place: top. The shortest one that passes mb shell preview:

{top_example}

## Checks on shell/*.js

{checks}

## The contract, {definition["contract"]}

What every navigation draws. A field marked ? can be left out.

{shapes}

{values}

## Rules

{definition["preview"]}

{rules}"""


def _fields(shape: Mapping[str, Any]) -> str:
    required = shape.get("required", [])
    return ", ".join(
        name if name in required else f"{name}?" for name in shape["properties"]
    )


TOP_IS_OWN = (
    "A bar over the screen is a drawing of your own: template: shell/<name>.js "
    "with settings: {place: top}, started with mb shell template new <name>"
)


def screen_choices(part: str) -> str:
    return (
        f"{part} takes screen: {{page: <page path>}} or "
        f"screen: {{app: <name>, screen: <screen name>}}; leave {part} out for ours"
    )


def _nav_choices() -> str:
    definition = nav_definition()
    return (
        f"template ({', '.join(definition['templates'])}, "
        f"{definition['own_template']}) and settings "
        f"({', '.join(definition['settings'])})"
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
    shell: Mapping[str, Any],
    pages: Mapping[str, Mapping[str, Any] | None],
    scripts: Collection[str] = (),
) -> list[PartProblem]:
    """Every way the `parts` block cannot work, apps apart. `pages` holds the
    project's pages by path, with None for one whose file does not read, and
    `scripts` its shell/*.js files. What is wrong inside a script is
    semantic_rules/shell_scripts.py."""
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
            found += _nav_problems(part, scripts)
        else:
            found += _screen_problems(name, part, pages)
            found += _screen_off(name, part, shell)
    return found


def _nav_problems(part: object, scripts: Collection[str]) -> list[PartProblem]:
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
    own = own_template(template)
    if own:
        if template not in scripts:
            near = get_close_matches(str(template), list(scripts), 1, 0)
            name = str(template).removeprefix("shell/").removesuffix(".js")
            found.append(
                PartProblem(
                    (*where, "template"),
                    codes.SHELL_TEMPLATE_MISSING,
                    str(template),
                    "A drawing of your own is a file in shell/, not a link",
                    near[0] if near else f"Run mb shell template new {name}",
                )
            )
    elif template not in templates:
        script = isinstance(template, str) and template.startswith("shell/")
        found.append(
            PartProblem(
                (*where, "template"),
                codes.SHELL_PART_CHOICE,
                _shown(template),
                f"nav.template is one of: {', '.join(templates)}, or a script of "
                "your own, " + definition["own_template"],
                "Name the file shell/<name>.js: lower case letters, digits and "
                "underscores, a letter first"
                if script
                else TOP_IS_OWN
                if template == "top"
                else _nearest(_shown(template), templates),
            )
        )
    return found + _setting_problems(part.get("settings", {}), own)


def _setting_problems(settings: Mapping[str, Any], own: bool) -> list[PartProblem]:
    known = nav_definition()["settings"]
    found: list[PartProblem] = []
    for setting, values in settings.items():
        at: tuple[str | int, ...] = ("parts", NAV, "settings", setting)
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
        each = known[setting]
        if each.get("own_only") and not own:
            found.append(
                PartProblem(
                    at,
                    codes.SHELL_PART_CHOICE,
                    setting,
                    f"nav.settings.{setting} is for a drawing of your own, "
                    "template: shell/<name>.js",
                    f"Remove {setting}",
                )
            )
        elif each["type"] == "choice":
            if values not in each["of"]:
                found.append(
                    PartProblem(
                        at,
                        codes.SHELL_PART_CHOICE,
                        _shown(values),
                        f"nav.settings.{setting} is one of: {', '.join(each['of'])}",
                        _nearest(_shown(values), each["of"]),
                    )
                )
        elif each["type"] == "px":
            place = settings.get("place", known["place"]["default"])
            if bounds := each["bounds"].get(str(place)):
                low, high = bounds["min"], bounds["max"]
                if not low <= values <= high:
                    found.append(
                        PartProblem(
                            at,
                            codes.SHELL_PART_CHOICE,
                            str(values),
                            f"nav.settings.{setting} is {low} to {high} px with "
                            f"place {place}",
                            str(min(max(values, low), high)),
                        )
                    )
        else:
            allowed: list[str] = each["of"]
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


def _screen_off(name: str, part: object, shell: Mapping[str, Any]) -> list[PartProblem]:
    """A front screen nobody gets, because what it needs is turned off."""
    if not isinstance(part, Mapping) or "screen" not in part:
        return []
    kind = "pages" if page_screen(part) is not None else "apps"
    off = shell.get("ui", {}).get("sections", {}).get("off", [])
    return [
        PartProblem(
            ("parts", name, "screen"),
            codes.SHELL_SCREEN_OFF,
            section,
            f"The {section} section is off, so this front screen is never shown",
            f"Run mb shell sections on {section}, or remove parts.{name}",
            "warning",
        )
        for section in dict.fromkeys((name, kind))
        if section in off
    ]


def nav_place_and_size(settings: Mapping[str, Any]) -> tuple[str, int]:
    """Where a drawing of the project's own stands and how large, defaults filled."""
    known = nav_definition()["settings"]
    place = settings.get("place", known["place"]["default"])
    return place, settings.get("size", known["size"]["bounds"][place]["default"])


def compiled_parts(parts: Mapping[str, Any], root: Path) -> dict[str, Any]:
    """The checked block as the page catalog carries it: the navigation with its
    defaults filled and its own script's text, and the front screens. Empty when the
    project chose nothing."""
    compiled: dict[str, Any] = {}
    if nav := parts.get(NAV):
        settings = nav.get("settings", {})
        compiled[NAV] = {
            "template": nav.get("template", DEFAULT_TEMPLATE),
            "hide": list(settings.get("hide", [])),
            "order": list(settings.get("order", [])),
        }
        if own_template(compiled[NAV]["template"]):
            place, size = nav_place_and_size(settings)
            # Checked above: a regular file, small enough and UTF-8.
            text = script_text(root / compiled[NAV]["template"]) or ""
            compiled[NAV] |= {
                "place": place,
                "size": size,
                "code": {
                    "text": text,
                    "sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
                },
            }
    screens = {
        name: dict(screen)
        for name in FRONT_SCREENS
        if (screen := parts.get(name, {}).get("screen"))
    }
    if screens:
        compiled["screens"] = screens
    return compiled
