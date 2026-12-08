"""The typefaces a project can choose, and the font block `mb fmt` writes into each
report between `<!-- font -->` and `<!-- font end -->` (docs/design/brand.md).

A report is one file that anfra serves, so it loads its font from a pinned jsdelivr
fontsource URL, and the integrity hash makes the browser refuse a file that is not
the one pinned. The hashes are those of `index.css` at the pinned version. A project's
own font files are named at the api's root-relative `/brand/fonts/` address: a report
and a custom block are drawn in a frame of the api's origin, whose content policy
lets fonts load from there.

The app and the access pages load no CDN, so the core also vendors each pinned face's
woff2 files, the latin and latin-ext subsets of the same pinned version, upright, in
metrics_book/assets/fonts with their licence. mb build puts those the look draws into
the brand image and look.css declares them at /brand/fonts/."""

from collections.abc import Sequence
from dataclasses import dataclass

from metrics_book.assets import ASSETS

START = "<!-- font -->"
END = "<!-- font end -->"
VENDORED = ASSETS / "fonts"
# What each vendored subset covers, as its package's own stylesheet says.
LATIN = (
    "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,"
    "U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD"
)
LATIN_EXT = (
    "U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,"
    "U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,"
    "U+2113,U+2C60-2C7F,U+A720-A7FF"
)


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
    # The weights of the vendored files: one range for a variable file.
    weights: tuple[str, ...] = ("100 900",)
    latin_ext: str = LATIN_EXT


@dataclass(frozen=True)
class Vendored:
    """One vendored file: its name under /brand/fonts/, its @font-face and the
    characters it holds."""

    name: str
    face: Face
    unicode_range: str

    def read(self) -> bytes:
        return (VENDORED / self.name).read_bytes()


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
        ("100 700",),
    ),
    "source-sans-3": Pin(
        "@fontsource-variable/source-sans-3",
        "5.3.1",
        "sha384-Y985HdWhYRMh47MSMCK0+aY7KdzM4k/oioAZyUkmLZN+8uG+B5GueNjw10hBh2xL",
        "Source Sans 3 Variable",
        ("200 900",),
        LATIN_EXT.replace("U+20AD-20C0", "U+20AD-20C4"),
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
        ("400", "700"),
    ),
}


def vendored(font: str) -> list[Vendored]:
    """The vendored files of a pinned face, latin last, so it is asked first."""
    pin = PINS[font]
    found = []
    for subset, characters in (("latin-ext", pin.latin_ext), ("latin", LATIN)):
        for weight in pin.weights:
            # A variable file's name says regular; its @font-face says its range.
            named = "regular" if " " in weight else weight
            name = f"pinned-{font}-{subset}-{named}.woff2"
            face = Face(f'"{pin.family}"', f"/brand/fonts/{name}", weight, "normal")
            found.append(Vendored(name, face, characters))
    return found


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


def font_face(face: Face, indent: str = "", unicode_range: str = "") -> list[str]:
    """One font file's @font-face rule, set out as prettier sets out CSS."""
    covers = [f"{indent}  unicode-range: {unicode_range};"] if unicode_range else []
    return [
        f"{indent}@font-face {{",
        f"{indent}  font-family: {face.family};",
        f'{indent}  src: url("{face.src}");',
        f"{indent}  font-weight: {face.weight};",
        f"{indent}  font-style: {face.style};",
        f"{indent}  font-display: swap;",
        *covers,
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
