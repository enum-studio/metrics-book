"""The look block mb fmt writes into every report sits inside the report's <style>,
from settings anyone with a commit can set. Whatever stack.yml says, the block holds
only `--mb-` declarations of the kit's own shapes: no text from the project ends the
style, loads a URL or imports a sheet (design kit spec, K2 and Security)."""

import contextlib
import re
from pathlib import Path

import pytest
from brand_support import STACK

from metrics_book.brand import BrandError
from metrics_book.brand import tokens as kit
from metrics_book.palettes.__main__ import main
from metrics_book.project import ProjectError

ESCAPE = "4px;}</style><script>alert(1)</script><style>a{b:url(//x.example.com)"
HOSTILE = [
    f"brand:\n  radius:\n    card: {ESCAPE!r}\n",
    f"brand:\n  radius:\n    chip: {ESCAPE!r}\n",
    f"brand:\n  density: {ESCAPE!r}\n",
    f"brand:\n  shadow:\n    card: {ESCAPE!r}\n",
    f"brand:\n  fonts:\n    labels:\n      case: {ESCAPE!r}\n",
    f"brand:\n  fonts:\n    labels:\n      tracking: {ESCAPE!r}\n",
    f"brand:\n  fonts:\n    text: {ESCAPE!r}\n",
    f"brand:\n  fonts:\n    display: {{family: {ESCAPE!r}, files: x.woff2}}\n",
    f"brand:\n  modes: [{ESCAPE!r}]\n",
    f"brand:\n  font: {ESCAPE!r}\n",
]
# A declaration of the kit, a selector or at-rule line, or a closing brace.
LINE = re.compile(
    r"\s*(--mb-[a-z0-9-]+: [^;{}<>@\\]+;|:root \{|\.dark \{|}|"
    r"@media \((prefers-reduced-motion: reduce|prefers-color-scheme: dark)\) \{|"
    r":root:not\(\[data-theme\]\) \{|/\* look [a-z0-9-]+: [^*]+\*/|/\* look end \*/)"
)


def assert_only_the_kits_declarations(block: str) -> None:
    for line in block.splitlines():
        assert LINE.fullmatch(line), line
    for banned in ("url(", "@import", "</", "expression(", "\\"):
        assert banned not in block


@pytest.mark.parametrize("extra", HOSTILE)
def test_no_setting_writes_anything_but_the_kits_declarations(
    extra: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    (tmp_path / "stack.yml").write_text(STACK + extra)
    report = tmp_path / "semantic/apps/flash.html"
    report.parent.mkdir(parents=True)
    report.write_text("<html><head>\n    <style>\n    </style>\n</head></html>\n")

    # stack.yml's schema refuses most of these before the look is read at all.
    with contextlib.suppress(ProjectError):
        main(["--write", "stack.yml"])

    text = report.read_text()
    assert "alert(1)" not in text
    assert "x.example.com" not in text
    start = text.find("/* look ")
    if start != -1:
        block = text[text.rfind("\n", 0, start) + 1 : text.index("/* look end */")]
        assert_only_the_kits_declarations(block + "/* look end */")


@pytest.mark.parametrize(
    "settings",
    [
        {"radius": {"card": ESCAPE}},
        {"radius": {"control": True}},
        {"fonts": {"text": {"family": ESCAPE, "files": "x.woff2"}}},
    ],
)
def test_the_renderer_refuses_text_where_a_shape_belongs(
    settings: dict[str, object],
) -> None:
    # The app's look.css draws a project's own family; a report draws the pin.
    with pytest.raises(BrandError):
        kit.tokens(settings)


def test_every_block_the_kit_writes_has_the_same_shape() -> None:
    for settings in (
        {},
        {"radius": {"control": 0, "card": 32, "chip": "pill", "nav_item": 6}},
        {"density": "compact", "shadow": {"card": "raised"}},
        {"fonts": {"labels": {"font": "display", "case": "upper", "tracking": 0.08}}},
        {"fonts": {"text": {"family": "Acme Sans", "files": "brand/fonts/a.woff2"}}},
    ):
        for modes in (("light",), ("dark",), ("light", "dark")):
            assert_only_the_kits_declarations(kit.block("harbor", settings, modes))
