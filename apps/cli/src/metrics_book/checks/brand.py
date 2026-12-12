"""The brand rules: the files in a project's `brand/` folder and the `brand:` block
of its stack.yml, whichever of them changed (metrics_book.brand.check)."""

from pathlib import Path

from metrics_book.brand import BRAND_FOLDER, FONTS_FOLDER
from metrics_book.brand.assets import EXTENSIONS, FONT_EXTENSIONS
from metrics_book.brand.media import PHOTO_EXTENSIONS, VIDEO_EXTENSIONS
from metrics_book.checks.files import is_test_fixture
from metrics_book.checks.palette import is_report
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.palettes.resolve import PALETTES_FOLDER
from metrics_book.project import STACK_FILE


def is_brand_svg(path: Path) -> bool:
    return path.parent.name == BRAND_FOLDER and path.suffix == ".svg"


def is_brand_input(path: Path) -> bool:
    if is_test_fixture(path):
        return False
    in_folder = path.parent.name == BRAND_FOLDER and path.suffix in (
        *EXTENSIONS,
        *PHOTO_EXTENSIONS,
        *VIDEO_EXTENSIONS,
    )
    in_fonts = (
        path.parent.name == FONTS_FOLDER and path.parent.parent.name == BRAND_FOLDER
    )
    font = in_fonts and path.suffix in FONT_EXTENSIONS
    palette = path.parent.name == PALETTES_FOLDER and path.suffix == ".yml"
    return in_folder or font or palette or path.name == STACK_FILE or is_report(path)


register(
    Check(
        "brand",
        "brand",
        words("{python} -m metrics_book.brand {files}"),
        is_brand_input,
    )
)
