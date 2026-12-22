"""The kit's vocabulary: every `--mb-` token a project's agent writes, other than the
palette's colours, resolved from the look (docs/specs/2026-12-07-design-kit.md, K1).

One renderer writes them: `look.css` for the app, and the look block `mb fmt` writes
into each report beside the palette block (K2). The type sizes, the space steps, the
measure, the pill, the circle and the pane's corner and shadow come from
`@enum-studio/tokens` (packages/tokens/tokens.css), and a test holds them to the
same numbers. The line heights, states, focus and motion are the kit's own, here.
"""

import fnmatch
from collections.abc import Mapping
from dataclasses import asdict
from pathlib import PurePosixPath

from metrics_book.brand import DEFAULTS, BrandError, Settings
from metrics_book.brand.fonts import PINS, Face, link
from metrics_book.brand.look import (
    FAMILY_NAME,
    FILE_NAME,
    PILL,
    Look,
    fallback_of,
    family_name,
    with_defaults,
)
from metrics_book.brand.rules import choice, verdict
from metrics_book.output import codes
from metrics_book.palettes import GRADIENT_ROLES, ROLES, TONE_ROLES
from metrics_book.palettes.render import LOOK_END, LOOK_START

BLOCK_INDENT = "      "

# packages/tokens: the six sizes, each with its own line height, and the hero figure.
TYPE = {
    "title": "28px",
    "heading": "20px",
    "body": "15px",
    "ui": "13px",
    "meta": "12px",
    "label": "11px",
    "display": "clamp(2.2rem, 1.5rem + 2.6vw, 3.25rem)",
}
LEADING = {
    "title": "36px",
    "heading": "28px",
    "body": "22px",
    "ui": "18px",
    "meta": "16px",
    "label": "16px",
    "display": "1.1",
}
SPACE = {str(step): f"{step * 4}px" for step in range(1, 9)}
READ_MAX = "860px"
# The app's round corners (packages/tokens under data-corners="round"); the pane,
# the pill and the circle are not the project's to set.
PANE_RADIUS = "18px"
PILL_RADIUS = "9999px"
CIRCLE_RADIUS = "50%"
# A card's shadow, the look's `shadow.card`. `raised` is the tokens' own `--shadow`,
# layered and tinted with the ink as the sheet's is; `soft` is one contact shadow
# in the same tint. A single wide blur of black reads as a grey halo round a bordered
# card, worst inside a sheet that casts its own shadow.
SHADOWS = {
    "light": {
        "none": "none",
        "soft": "0 1px 2px rgba(23, 27, 30, 0.06)",
        "raised": "0 1px 1px rgba(23, 27, 30, 0.04), 0 8px 24px rgba(23, 27, 30, 0.06)",
        # The app tints this one with the palette's own ink (brand.look_css); here
        # it is the tokens' ink, as the others are.
        "tinted": "0 2px 8px rgba(23, 27, 30, 0.06)",
    },
    # A shadow vanishes on a dark ground; in dark mode a raised thing is lighter
    # (palette rules), and its shadow only deepens the edge.
    "dark": {
        "none": "none",
        "soft": "0 1px 2px rgba(0, 0, 0, 0.4)",
        "raised": "0 1px 2px rgba(0, 0, 0, 0.4), 0 10px 30px rgba(0, 0, 0, 0.3)",
        "tinted": "0 2px 8px rgba(0, 0, 0, 0.3)",
    },
}
PANE_SHADOW = {
    "light": "0 0 0 1px rgba(23, 27, 30, 0.07), 0 1px 2px rgba(23, 27, 30, 0.05), "
    "0 6px 20px rgba(23, 27, 30, 0.04)",
    "dark": "0 0 0 1px rgba(237, 240, 242, 0.08), 0 1px 2px rgba(0, 0, 0, 0.4), "
    "0 10px 30px rgba(0, 0, 0, 0.3)",
}
DENSITY = {
    "comfortable": {"row": "auto", "pad": "16px", "gap": "28px"},
    "compact": {"row": "32px", "pad": "12px", "gap": "16px"},
}
# Material's state layers, the content's colour over its ground, and its disabled
# strengths; a component mixes them, an agent never picks a state colour.
STATE = {
    "hover": "8%",
    "pressed": "10%",
    "dragged": "16%",
    "disabled": "38%",
    "disabled-container": "10%",
}
FOCUS = {"width": "2px", "offset": "2px"}
MOTION = {"short": "200ms", "medium": "280ms"}
# A tooltip's ground and text by the look's `components.tooltip.style` (K8): palette
# roles by name, so a report's chart tooltips follow the mode the palette is in.
TOOLTIP = {
    "raised": {"ground": "var(--mb-surface-raised)", "ink": "var(--mb-ink)"},
    "inverse": {"ground": "var(--mb-ink)", "ink": "var(--mb-surface)"},
}
EASE = "cubic-bezier(0.2, 0.8, 0.2, 1)"
MODES = ("light", "dark")
# What a generic family ends the list with.
FALLBACK_STACKS = {
    "sans-serif": "system-ui, sans-serif",
    "serif": "ui-serif, Georgia, serif",
    "monospace": "ui-monospace, monospace",
}


def family(entry: object) -> str:
    """A face as a font-family value, refused when its name could end the string."""
    name = family_name(entry)
    if FAMILY_NAME.fullmatch(name) is None:
        raise BrandError(
            [
                verdict(
                    codes.BRAND_FONT_FAMILY,
                    "brand.fonts.family",
                    name,
                    "letters, digits, spaces, hyphens and underscores, "
                    "at most 64 characters",
                    False,
                    "Acme Sans",
                ).refusal()
            ]
        )
    return f'"{name}", {FALLBACK_STACKS[fallback_of(entry)]}'


def text_font(settings: Settings) -> object:
    """The text face: `fonts.text` when the project sets it, else the flat `font`."""
    fonts = settings.get("fonts")
    if isinstance(fonts, dict) and "text" in fonts:
        return fonts["text"]
    return settings.get("font", DEFAULTS["font"])


def faces(settings: Settings) -> dict[str, object]:
    """The face of each role: a pinned name or a project's own font entry. A report
    and a custom block draw an own face too: their font block loads its files from
    the api's /brand/fonts/ (K2)."""
    fonts = with_defaults(settings)["fonts"]
    text = text_font(settings)
    display = text if fonts["display"] == "text" else fonts["display"]
    numbers = {"text": text, "display": display}.get(
        str(fonts["numbers"]), fonts["numbers"]
    )
    labels = display if fonts["labels"]["font"] == "display" else text
    return {"text": text, "display": display, "numbers": numbers, "labels": labels}


def pinned_faces(settings: Settings) -> list[str]:
    """Every pinned face a report needs, the flat `font` first, once each."""
    names = [str(settings.get("font", DEFAULTS["font"]))]
    names += [face for face in faces(settings).values() if isinstance(face, str)]
    return [name for name in dict.fromkeys(names) if name in PINS]


def app_pins(settings: Settings) -> list[str]:
    """The pinned faces the app and the access pages draw: those a role of the look
    names. A report also loads the flat `font` (pinned_faces)."""
    drawn = (face for face in faces(settings).values() if isinstance(face, str))
    return [name for name in dict.fromkeys(drawn) if name in PINS]


def _matched(entry: Mapping[str, object], files: Mapping[str, bytes]) -> list[str]:
    pattern = str(entry["files"]).removeprefix("brand/")
    return [path for path in sorted(files) if fnmatch.fnmatchcase(path, pattern)]


def font_files(settings: Settings, files: Mapping[str, bytes]) -> dict[str, bytes]:
    """The project's own font files that a role of the look names, by path under
    brand/."""
    look = with_defaults(settings)
    found = {
        path
        for role in ("text", "display")
        if isinstance(entry := look["fonts"][role], dict)
        for path in _matched(entry, files)
    }
    return {path: files[path] for path in sorted(found)}


def own_fonts(settings: Settings, files: Mapping[str, bytes]) -> list[Face]:
    """Each file of the project's own faces as an @font-face, its address under the
    api's /brand/fonts/: what look.css, a report's font block and a custom block's
    frame load. files are the brand's files by path under brand/; a file the look's
    rules refuse by its name is left out, as those rules refuse the brand."""
    look = with_defaults(settings)
    named = font_files(settings, files)
    found: list[Face] = []
    for role in ("text", "display"):
        entry = look["fonts"][role]
        if not isinstance(entry, dict):
            continue
        name = family(entry).split(",", 1)[0]
        for path in _matched(entry, named):
            parts = FILE_NAME.fullmatch(PurePosixPath(path).name)
            if parts is None:
                continue
            weight = {"regular": "400", "bold": "700"}.get(
                parts["weight"], parts["weight"]
            )
            style = "italic" if parts["italic"] else "normal"
            face = Face(name, f"/brand/{path}", weight, style)
            if face not in found:
                found.append(face)
    return found


def radius_css(value: object) -> str:
    """A radius as CSS. check_look holds radii to whole numbers or pill before this
    runs; anything else is refused here too, so no text reaches a stylesheet."""
    if value == PILL:
        return PILL_RADIUS
    if isinstance(value, int) and not isinstance(value, bool):
        return f"{value}px"
    raise BrandError(
        [
            verdict(
                codes.BRAND_RADIUS,
                "brand.radius",
                str(value),
                "a whole number of px",
                False,
                "10",
            ).refusal()
        ]
    )


CASES = {"none": "none", "upper": "uppercase"}
# The look's choices that add tokens of their own, by the key that makes each. The
# kit and the app read each with the default drawing as its fallback, so a project
# that leaves the choice out has the CSS it had.
CHOSEN = {
    ("fonts", "headings", "large"): {
        "type-page": "34px",
        "type-section": "19px",
        "leading-section": "26px",
        "weight-heading": "500",
    },
    ("kpi_tiles", "text", "bold"): {"weight-kpi": "600"},
    ("segmented", "selected", "filled"): {
        "selected-ground": "var(--mb-accent)",
        "selected-ink": "var(--mb-accent-ink)",
    },
    ("section_titles", "rule", False): {"section-rule": "0px"},
    ("table", "style", "card"): {
        "radius-table": "var(--mb-radius-card)",
        "shadow-table": "var(--mb-shadow-card)",
        "table-head": "var(--mb-sunken)",
        "table-row": "44px",
        "table-ink": "var(--mb-ink)",
        "table-weight": "600",
        "table-label": "400",
    },
}


def _chosen(code: str, field: str, value: object, table: Mapping[str, object]) -> str:
    """value when it names a row of table; else the look's rules' refusal, so a
    command that draws the look before checking it refuses instead of failing."""
    found = choice(code, field, value, tuple(table))
    if not found.passed:
        raise BrandError([found.refusal()])
    return str(value)


def _tooltip_style(components: object) -> object:
    """The tooltip style the settings name: raised when unset (a null removes the
    key), or whatever stands in its place, for _chosen to refuse."""
    entry = components.get("tooltip") if isinstance(components, dict) else components
    if isinstance(entry, dict):
        return entry.get("style", "raised")
    return "raised" if entry is None else entry


def _choices(look: Look) -> dict[str, str]:
    """The tokens of each choice in CHOSEN the look makes."""
    components = look.get("components")
    parts: dict[str, object] = {
        **(components if isinstance(components, dict) else {}),
        "fonts": look["fonts"],
    }
    return {
        name: value
        for (part, key, choice_made), found in CHOSEN.items()
        if isinstance(entry := parts.get(part), dict) and entry.get(key) == choice_made
        for name, value in found.items()
    }


def tokens(settings: Settings) -> dict[str, dict[str, str]]:
    """Every look token by mode, `--mb-` left off: `light` and `dark` hold the same
    names, and differ only in the shadows."""
    look = with_defaults(settings)
    labels = look["fonts"]["labels"]
    radius = look["radius"]
    given = settings.get("radius")
    own = set(given) if isinstance(given, dict) else set()
    case = _chosen(codes.BRAND_LABELS, "brand.fonts.labels.case", labels["case"], CASES)
    # Only a KPI case the project sets becomes a token; left out, the kit's KPI labels
    # fall back to label-case, so an existing project's CSS is unchanged.
    kpi_case = labels.get("kpi_case")
    if kpi_case is not None:
        kpi_case = _chosen(
            codes.BRAND_LABELS, "brand.fonts.labels.kpi_case", kpi_case, CASES
        )
    density = _chosen(codes.BRAND_DENSITY, "brand.density", look["density"], DENSITY)
    card = _chosen(
        codes.BRAND_SHADOW,
        "brand.shadow.card",
        look["shadow"]["card"],
        SHADOWS["light"],
    )
    tooltip = _chosen(
        codes.BRAND_COMPONENT,
        "brand.components.tooltip.style",
        _tooltip_style(look.get("components")),
        TOOLTIP,
    )
    tracking = labels["tracking"]
    if not isinstance(tracking, int | float) or isinstance(tracking, bool):
        raise BrandError(
            [
                verdict(
                    codes.BRAND_LABELS,
                    "brand.fonts.labels.tracking",
                    str(tracking),
                    "a number of em",
                    False,
                    "0",
                ).refusal()
            ]
        )
    shared = {
        **{f"type-{size}": value for size, value in TYPE.items()},
        **{f"leading-{size}": value for size, value in LEADING.items()},
        **{f"font-{role}": family(face) for role, face in faces(settings).items()},
        "label-case": CASES[case],
        **({"label-case-kpi": CASES[kpi_case]} if kpi_case is not None else {}),
        "label-tracking": f"{tracking:g}em",
        # The space between letters is for capitals: a KPI label in its own case,
        # beside labels in capitals, is set as text.
        **(
            {"label-tracking-kpi": "0em"}
            if kpi_case == "none" and case != "none"
            else {}
        ),
        **_choices(look),
        **{f"space-{step}": value for step, value in SPACE.items()},
        **{f"density-{key}": value for key, value in DENSITY[density].items()},
        "radius-control": radius_css(radius["control"]),
        # A button takes the control's corners until the look sets its own (K8).
        "radius-button": radius_css(radius["button" if "button" in own else "control"]),
        "radius-card": radius_css(radius["card"]),
        "radius-chip": radius_css(radius["chip"]),
        "radius-nav-item": radius_css(radius["nav_item"]),
        "radius-pane": PANE_RADIUS,
        "radius-pill": PILL_RADIUS,
        "radius-circle": CIRCLE_RADIUS,
        "read-max": READ_MAX,
        **{f"state-{state}": value for state, value in STATE.items()},
        **{f"focus-{key}": value for key, value in FOCUS.items()},
        **{f"duration-{key}": value for key, value in MOTION.items()},
        "ease": EASE,
        **{f"tooltip-{key}": value for key, value in TOOLTIP[tooltip].items()},
    }
    return {
        mode: {
            **shared,
            "shadow-card": SHADOWS[mode][card],
            "shadow-pane": PANE_SHADOW[mode],
        }
        for mode in MODES
    }


WIDTH = 80


def _parts(value: str) -> list[str]:
    """value split at its top-level commas, each part with its comma kept."""
    parts, depth, start = [], 0, 0
    for index, char in enumerate(value):
        depth += {"(": 1, ")": -1}.get(char, 0)
        if char == "," and depth == 0:
            parts.append(value[start : index + 1].strip())
            start = index + 1
    return [*parts, value[start:].strip()]


def declaration(indent: str, name: str, value: str) -> list[str]:
    """One custom property as prettier lays it out, so mb fmt and prettier agree on
    a report: on one line when it fits in 80 columns, else the value on the lines
    below, two spaces in, its comma-separated parts filled as many to a line as fit."""
    line = f"{indent}--mb-{name}: {value};"
    if len(line) <= WIDTH:
        return [line]
    inner = indent + "  "
    lines, current = [f"{indent}--mb-{name}:"], ""
    for part in _parts(value):
        candidate = f"{current} {part}" if current else part
        if current and len(inner + candidate) > WIDTH:
            lines.append(inner + current)
            candidate = part
        current = candidate
    return [*lines, f"{inner}{current};"]


def rules(settings: Settings, modes: tuple[str, ...], indent: str) -> list[str]:
    """The look as CSS rules: every token on :root in the first mode offered, the
    shadows again under `.dark` when dark is offered beside light, and motion still
    under reduced motion. The same selectors as the palette's block (palettes.render).
    palettes.render.look_shaped reads exactly these shapes back."""
    by_mode = tokens(settings)
    first = by_mode[modes[0]]
    lines = [f"{indent}:root {{"]
    for name, value in first.items():
        lines += declaration(f"{indent}  ", name, value)
    lines.append(f"{indent}}}")
    if modes == MODES:
        lines.append(f"{indent}.dark {{")
        for name in ("shadow-card", "shadow-pane"):
            lines += declaration(f"{indent}  ", name, by_mode["dark"][name])
        lines.append(f"{indent}}}")
    lines += [
        f"{indent}@media (prefers-reduced-motion: reduce) {{",
        f"{indent}  :root {{",
        *(f"{indent}    --mb-duration-{key}: 0ms;" for key in MOTION),
        f"{indent}  }}",
        f"{indent}}}",
    ]
    return lines


def block(name: str, settings: Settings, modes: tuple[str, ...]) -> str:
    """The look block of a report, indented to sit inside its <style> after the
    palette block, with no final newline."""
    note = "written by mb fmt from the project's look; change the brand, not this block"
    return "\n".join(
        [
            f"{BLOCK_INDENT}{LOOK_START}{name}: {note} */",
            *rules(settings, modes, BLOCK_INDENT),
            f"{BLOCK_INDENT}{LOOK_END}",
        ]
    )


def everything(
    settings: Settings, palette: Mapping[str, Mapping[str, str]]
) -> dict[str, dict[str, str]]:
    """Every `--mb-` token with its value in each mode the project offers, the
    palette's colours first: what `mb brand show --json` returns as `tokens`."""
    looks = tokens(settings)
    return {
        mode: {
            **{
                f"--mb-{role}": value
                for role, value in palette[mode].items()
                if role in (*ROLES, *GRADIENT_ROLES)
            },
            **{f"--mb-{name}": value for name, value in looks[mode].items()},
        }
        for mode in palette
    }


def frame(
    settings: Settings,
    palette: Mapping[str, Mapping[str, str]],
    files: Mapping[str, bytes],
) -> dict[str, object]:
    """What a custom block's frame gets, as brand.json's `kit`: the values and faces
    of a report's palette, look and font blocks, `--mb-font` included, in each mode
    the project offers, each font stylesheet with its integrity hash, and each of the
    project's own font files as an @font-face, as a report's font block loads it."""
    looks = tokens(settings)
    font = family(text_font(settings))
    return {
        "tokens": {
            mode: {
                # A report's palette roles and the tones of a value: the gradient's
                # ends only the app draws.
                **{
                    f"--mb-{role}": value
                    for role, value in palette[mode].items()
                    if role in ROLES or role in TONE_ROLES
                },
                **{f"--mb-{name}": value for name, value in looks[mode].items()},
                "--mb-font": font,
            }
            for mode in palette
        },
        "fonts": [link(name) for name in pinned_faces(settings)],
        "faces": [asdict(face) for face in own_fonts(settings, files)],
    }
