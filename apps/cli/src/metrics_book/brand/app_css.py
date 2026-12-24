"""`/brand/app.css`: the one stylesheet an app on its own origin links
(docs/specs/2026-12-23-apps-and-their-contracts.md, D13).

It holds what packages/kit/promise.yml promises and nothing of the shell: the
project's tokens in each mode it offers, its fonts from this stack, and the
design kit. Both sit in cascade layers, so the app's own CSS always wins."""

from collections.abc import Mapping

from metrics_book.brand import Settings
from metrics_book.brand.fonts import font_face, vendored
from metrics_book.brand.tokens import app_pins, frame, own_fonts
from metrics_book.kit import block
from metrics_book.palettes import Palette

HEADER = """\
/* Metrics Book app.css, kit {version}. Link it from an app on its own origin.
   The promise: the .mb- classes and the --mb- tokens, never renamed or removed
   inside a contract. The app's own CSS wins over both without !important.
   Dark follows the system until the root element has data-theme="light" or
   "dark". */
@layer mb.tokens, mb.kit;
"""
# A token that moves something, stilled for a reader who asks for less motion.
MOTION = ("--mb-duration-short", "--mb-duration-medium")


def _rule(selector: str, values: Mapping[str, str], indent: str) -> list[str]:
    return [
        f"{indent}{selector} {{",
        *(f"{indent}  {name}: {value};" for name, value in values.items()),
        f"{indent}}}",
    ]


def _tokens(by_mode: Mapping[str, Mapping[str, str]]) -> list[str]:
    """The first mode on the root; a project with both has its dark values under
    data-theme="dark" and, until a theme is set, under the system's dark."""
    first = by_mode.get("light") or by_mode["dark"]
    lines = _rule(":root", first, "  ")
    dark = by_mode.get("dark")
    if "light" in by_mode and dark is not None:
        differs = {
            name: value for name, value in dark.items() if first.get(name) != value
        }
        lines += _rule(':root[data-theme="dark"]', differs, "  ")
        lines += [
            "  @media (prefers-color-scheme: dark) {",
            *_rule(":root:not([data-theme])", differs, "    "),
            "  }",
        ]
    still = {name: "0ms" for name in MOTION if name in first}
    lines += [
        "  @media (prefers-reduced-motion: reduce) {",
        *_rule(":root", still, "    "),
        "  }",
    ]
    return lines


def stylesheet(settings: Settings, files: Mapping[str, bytes], palette: Palette) -> str:
    """app.css for a brand that passed its checks. palette holds the modes the
    project offers; files are the brand's, by path under brand/."""
    look = frame(settings, palette, files)
    by_mode = look["tokens"]
    assert isinstance(by_mode, dict)
    lines = [HEADER.format(version=block.version())]
    for face in own_fonts(settings, files):
        lines += font_face(face)
    for pin in app_pins(settings):
        for shipped in vendored(pin):
            lines += font_face(shipped.face, unicode_range=shipped.unicode_range)
    lines += ["@layer mb.tokens {", *_tokens(by_mode), "}"]
    kit = [f"  {line}" if line else "" for line in block.css().splitlines()]
    lines += ["@layer mb.kit {", *kit, "}"]
    return "\n".join(lines) + "\n"
