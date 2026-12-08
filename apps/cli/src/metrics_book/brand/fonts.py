"""The typefaces a project can choose, and the font block `mb fmt` writes into each
report between `<!-- font -->` and `<!-- font end -->` (docs/design/brand.md).

A report is one file that anfra serves, so it loads its font from a pinned jsdelivr
fontsource URL, and the integrity hash makes the browser refuse a file that is not
the one pinned. The hashes are those of `index.css` at the pinned version. A project's
own font files are named at the api's root-relative `/brand/fonts/` address: a report
and a custom block are drawn in a frame of the api's origin, whose content policy
lets fonts load from there."""

from collections.abc import Sequence
from dataclasses import dataclass

START = "<!-- font -->"
END = "<!-- font end -->"


@dataclass(frozen=True)
class Face:
    """One of the project's own font files as an @font-face: the quoted family, the
    file's address under /brand/fonts/, its weight and its style."""

    family: str
    src: str
    weight: str
    style: str


@dataclass(frozen=True)
class Pin:
    package: str
    version: str
    integrity: str
    family: str


# Each version is a day or more old, as every pin is. Inter's is the one the
# template reports already carry.
PINS = {
    "inter": Pin(
        "@fontsource-variable/inter",
        "5.2.5",
        "sha384-ZTIcl2CmY0wyM9ANOhomBco7rEUIlWztf6lGcLKCocKUrIgGCsfisuZyE+hadW8K",
        "Inter Variable",
    ),
    "ibm-plex-sans": Pin(
        "@fontsource-variable/ibm-plex-sans",
        "5.3.0",
        "sha384-p+nB7oJHBnqNkZKvfMBDSTY3erZR1x7nsRQQAlmDX1yTR4zjcXDyFniQ4fne3bBi",
        "IBM Plex Sans Variable",
    ),
    "source-sans-3": Pin(
        "@fontsource-variable/source-sans-3",
        "5.3.1",
        "sha384-Y985HdWhYRMh47MSMCK0+aY7KdzM4k/oioAZyUkmLZN+8uG+B5GueNjw10hBh2xL",
        "Source Sans 3 Variable",
    ),
    "public-sans": Pin(
        "@fontsource-variable/public-sans",
        "5.3.0",
        "sha384-RGSylBhee/Zho/Qi1WnklAKa6aPa29jB09S5dI3dgCXSgIFnqyZjypynzQJJwErW",
        "Public Sans Variable",
    ),
    "atkinson-hyperlegible": Pin(
        "@fontsource/atkinson-hyperlegible",
        "5.3.0",
        "sha384-A+n77MhaWgh9YA2DMgsXAYDBUBWJd2iJAA3Jj1QNPvQIxjBxezYlSipvXNAn3KhV",
        "Atkinson Hyperlegible",
    ),
}


def link(font: str) -> dict[str, str]:
    """The stylesheet of a pinned face and its integrity hash: what the font block
    links, and what brand.json gives the custom block frame to link."""
    pin = PINS[font]
    url = f"https://cdn.jsdelivr.net/npm/{pin.package}@{pin.version}/index.css"
    return {"href": url, "integrity": pin.integrity}


def _link(font: str) -> list[str]:
    pin = link(font)
    # Set out as prettier sets out HTML, so mb fmt and prettier agree on a report.
    return [
        "<link",
        '  rel="stylesheet"',
        f'  href="{pin["href"]}"',
        f'  integrity="{pin["integrity"]}"',
        '  crossorigin="anonymous"',
        "/>",
    ]


def text_family(font: str) -> str:
    """`--mb-font`: the family of the flat `font` pin, a report's text face."""
    return f'"{PINS[font].family}", system-ui, sans-serif'


def font_face(face: Face, indent: str = "") -> list[str]:
    """One own file's @font-face rule, set out as prettier sets out CSS."""
    return [
        f"{indent}@font-face {{",
        f"{indent}  font-family: {face.family};",
        f'{indent}  src: url("{face.src}");',
        f"{indent}  font-weight: {face.weight};",
        f"{indent}  font-style: {face.style};",
        f"{indent}  font-display: swap;",
        f"{indent}}}",
    ]


def block(
    fonts: str | Sequence[str],
    indent: str = "    ",
    own: Sequence[Face] = (),
    font: str | None = None,
) -> list[str]:
    """The lines of the font block: a stylesheet for each pinned typeface the look
    names, the flat `font` first, an @font-face for each of the project's own font
    files, and the one CSS property, `--mb-font`, a report sets its text in. font is
    its value: the text role's family, own or pinned (brand.tokens.family); left
    out, the first pinned face's. The look block names every face by role."""
    faces = [fonts] if isinstance(fonts, str) else list(fonts)
    lines = [
        START,
        *(line for pin in faces for line in _link(pin)),
        "<style>",
        *(line for face in own for line in font_face(face, "  ")),
        "  :root {",
        f"    --mb-font: {font or text_family(faces[0])};",
        "  }",
        "</style>",
        END,
    ]
    return [indent + line for line in lines]


def stamp(
    text: str,
    fonts: str | Sequence[str],
    own: Sequence[Face] = (),
    font: str | None = None,
) -> str | None:
    """text with its font block replaced by the one for fonts, own files and the
    text family font, or None when the report has no markers: a report takes the
    block where it marks the place."""
    lines = text.splitlines()
    starts = [n for n, line in enumerate(lines) if line.strip() == START]
    ends = [n for n, line in enumerate(lines) if line.strip() == END]
    if len(starts) != 1 or len(ends) != 1 or ends[0] < starts[0]:
        return None
    opening = lines[starts[0]]
    indent = opening[: len(opening) - len(opening.lstrip())]
    lines[starts[0] : ends[0] + 1] = block(fonts, indent, own, font)
    return "\n".join(lines) + ("\n" if text.endswith("\n") else "")
