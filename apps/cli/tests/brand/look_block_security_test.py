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
from metrics_book.brand.fonts import PINS
from metrics_book.brand.look_css import stylesheet
from metrics_book.brand.stamp_fonts import main as stamp_fonts
from metrics_book.palettes.__main__ import main
from metrics_book.palettes.render import strip_block
from metrics_book.palettes.reports import problems, stamp
from metrics_book.palettes.resolve import resolve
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
    f"brand:\n  components:\n    tooltip:\n      style: {ESCAPE!r}\n",
    f"brand:\n  material: {ESCAPE!r}\n",
]
# After a long value's lines are joined back to its name: a declaration of the kit on
# one line, one of the kit's selectors or at-rules, a closing brace, or a marker.
LINE = re.compile(
    r"\s*(--mb-[a-z0-9-]+: [^;{}<>@\\:]+;|"
    r":root \{|\.dark \{|}|"
    r"@media \(prefers-reduced-motion: reduce\) \{|"
    r"/\* look [a-z0-9-]+: [^*]+\*/|/\* look end \*/)"
)


def unwrapped(block: str) -> list[str]:
    """The block's lines with each value that runs on below its name joined back."""
    lines: list[str] = []
    for line in block.splitlines():
        # A name alone, or a value that ends in a comma, runs on below.
        if lines and re.fullmatch(r"\s*--mb-[a-z0-9-]+:(?: [^;]*,)?", lines[-1]):
            lines[-1] += " " + line.strip()
        else:
            lines.append(line)
    return lines


def assert_only_the_kits_declarations(block: str) -> None:
    for line in unwrapped(block):
        assert LINE.fullmatch(line), line
    for banned in ("url(", "@import", "</", "expression(", "\\"):
        assert banned not in block.lower()


def report_in(tmp_path: Path, extra: str) -> Path:
    (tmp_path / "stack.yml").write_text(STACK + extra)
    report = tmp_path / "semantic/apps/flash.html"
    report.parent.mkdir(parents=True)
    report.write_text(
        "<html><head>\n    <!-- font -->\n    <!-- font end -->\n"
        "    <style>\n    </style>\n</head></html>\n"
    )
    return report


@pytest.mark.parametrize("extra", HOSTILE)
def test_no_setting_writes_anything_but_the_kits_declarations(
    extra: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    report = report_in(tmp_path, extra)

    try:
        main(["--write", "stack.yml"])
    except ProjectError:
        # stack.yml's schema refused the value before the look was read: no block.
        assert "/* look " not in report.read_text()
        return

    text = report.read_text()
    assert "alert(1)" not in text
    assert "x.example.com" not in text
    # The look's own rules refused it, so mb fmt wrote no look block at all.
    assert "/* look " not in text


AT_LIMITS = [
    "brand:\n  radius: {control: 0, card: 32, chip: pill, nav_item: pill}\n",
    "brand:\n  fonts:\n    labels: {font: display, case: upper, tracking: 0.2}\n",
    "brand:\n  fonts:\n    labels: {tracking: 0}\n",
    "brand:\n  density: compact\n  shadow: {card: raised}\n  modes: [dark]\n",
    "brand:\n  font: source-sans-3\n  fonts:\n    display: ibm-plex-sans\n",
]


@pytest.mark.parametrize("extra", AT_LIMITS)
def test_a_look_at_its_limits_writes_only_the_kits_declarations(
    extra: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    report = report_in(tmp_path, extra)

    main(["--write", "stack.yml"])

    text = report.read_text()
    start = text.index("/* look ")
    block = text[text.rfind("\n", 0, start) + 1 : text.index("/* look end */")]
    assert_only_the_kits_declarations(block + "/* look end */")


@pytest.mark.parametrize("extra", HOSTILE)
def test_no_setting_reaches_the_font_blocks_links(
    extra: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    report = report_in(tmp_path, extra)

    with contextlib.suppress(ProjectError, BrandError):
        stamp_fonts(["--write", str(report)])

    text = report.read_text()
    assert "alert(1)" not in text and "x.example.com" not in text
    pinned = {
        f"https://cdn.jsdelivr.net/npm/{pin.package}@{pin.version}/index.css"
        for pin in PINS.values()
    }
    assert set(re.findall(r'href="([^"]*)"', text)) <= pinned
    assert set(re.findall(r'integrity="([^"]*)"', text)) <= {
        pin.integrity for pin in PINS.values()
    }


def test_look_markers_around_a_reports_own_css_hide_nothing() -> None:
    palette = resolve("harbor")
    look = kit.block("harbor", {}, ("light", "dark"))
    report = (
        "<html><head>\n    <style>\n      body { color: var(--mb-ink); }\n"
        "    </style>\n</head></html>\n"
    )
    stamped = stamp(report, "harbor", palette, look) or ""
    forged = stamped.replace(
        "      body {",
        "      /* look x: */\n      .x { color: #ff0000; display: none; }\n"
        "      /* look end */\n      body {",
    )

    found = problems(forged, "harbor", palette, look)

    # The scan reads the forged span: its colour is refused, not only a warning.
    assert [f.refusal.value for f in found if not f.warning] == ["#ff0000"]
    # The template lock hashes it, so a hidden edit changes the hash.
    assert "display: none" in strip_block(forged)
    assert strip_block(forged) != strip_block(stamped)
    # The block mb fmt writes is still skipped by both.
    assert strip_block(stamped) == report
    assert [f for f in problems(stamped, "harbor", palette, look)] == []


FORGED = {
    "the marker line carries CSS": (
        "      /* look x: */ .x { color: #ff0000; }\n      /* look end */\n"
    ),
    "a palette role in a kit-shaped span": (
        "      /* look x: */\n      :root {\n        --mb-ink: #ff0000;\n"
        "      }\n      /* look end */\n"
    ),
    "a selector on a value's next line": (
        "      /* look x: */\n      :root {\n        --mb-shadow-card:\n"
        "          0 1px 2px;\n      }\n      .x { color: #ff0000; }\n"
        "      :root {\n      }\n      /* look end */\n"
    ),
    "a colour in a token that is not a shadow": (
        "      /* look x: */\n      :root {\n        --mb-space-1: #ff0000;\n"
        "      }\n      /* look end */\n"
    ),
    "an unclosed rule": (
        "      /* look x: */\n      .dark {\n        --mb-space-1: 4px;\n"
        "      /* look end */\n      .x { color: #ff0000; }\n      }\n"
    ),
    "a colour in a token the kit does not have": (
        "      /* look x: */\n      :root {\n        --mb-x: #ff0000;\n"
        "      }\n      /* look end */\n"
    ),
    "a URL in capitals in a shadow": (
        "      /* look x: */\n      :root {\n"
        "        --mb-shadow-card: URL(//x.example.com) #ff0000;\n"
        "      }\n      /* look end */\n"
    ),
    "the marker note ends the style": (
        '      /* look x: </style><p style="color:#ff0000">x</p><style> */\n'
        "      /* look end */\n"
    ),
    "a named colour in a token": (
        "      /* look x: */\n      :root {\n        --mb-space-1: red;\n"
        "        --mb-space-2: #ff0000;\n      }\n      /* look end */\n"
    ),
    "a digit-led hex in a token": (
        "      /* look x: */\n      :root {\n        --mb-space-1: #000000;\n"
        "        --mb-space-2: #ff0000;\n      }\n      /* look end */\n"
    ),
    "a bare colour as a shadow": (
        "      /* look x: */\n      :root {\n        --mb-shadow-card: #ff0000;\n"
        "      }\n      /* look end */\n"
    ),
    "a shadow of two lengths, which paints as a background": (
        "      /* look x: */\n      :root {\n"
        "        --mb-shadow-card: 0 0 rgb(255, 0, 0);\n"
        "      }\n      /* look end */\n      .x { color: #ff0000; }\n"
    ),
    "an inset shadow that fills the card": (
        "      /* look x: */\n      :root {\n"
        "        --mb-shadow-card: inset 0 0 0 9999px rgba(255, 0, 0, 0.5);\n"
        "      }\n      /* look end */\n      .x { color: #ff0000; }\n"
    ),
    "a spread that paints the page": (
        "      /* look x: */\n      :root {\n"
        "        --mb-shadow-card: 0 0 0 9999px rgba(255, 0, 0, 0.5);\n"
        "      }\n      /* look end */\n      .x { color: #ff0000; }\n"
    ),
    "an opaque shadow": (
        "      /* look x: */\n      :root {\n"
        "        --mb-shadow-card: 0 8px 24px rgb(255 0 0 / 1);\n"
        "      }\n      /* look end */\n      .x { color: #ff0000; }\n"
    ),
    "ten stacked layers that add up to a solid colour": (
        "      /* look x: */\n      :root {\n"
        "        --mb-shadow-card: "
        + ", ".join(["0 0 0 rgba(255, 0, 0, 0.5)"] * 10)
        + ";\n"
        "      }\n      /* look end */\n      .x { color: #ff0000; }\n"
    ),
    "a red shadow": (
        "      /* look x: */\n      :root {\n"
        "        --mb-shadow-card: 0 1px 2px rgba(255, 0, 0, 0.3);\n"
        "      }\n      /* look end */\n      .x { color: #ff0000; }\n"
    ),
    "a comment carrying a value to the next token": (
        "      /* look x: */\n      :root {\n        --mb-space-1: /*;\n"
        "        --mb-shadow-card: */ #ff0000;\n      }\n      /* look end */\n"
    ),
    # Glass is the app's floating layer, never content (K10): a look span that
    # carries the app's glass is the report's own CSS, not a block of the kit's.
    "the app's glass in a report": (
        "      /* look x: */\n      :root {\n"
        "        --mb-material-ground: color-mix(in srgb, var(--mb-surface) 72%, "
        "transparent);\n"
        "      }\n      /* look end */\n      .x { color: #ff0000; }\n"
    ),
    "a src in a face": (
        "      /* look x: */\n      :root {\n"
        '        --mb-font-text: src("//x.example.com/a.png") #ff0000;\n'
        "      }\n      /* look end */\n"
    ),
}


@pytest.mark.parametrize("forged", FORGED.values(), ids=FORGED.keys())
def test_a_forged_look_span_is_read_as_the_reports_own_css(forged: str) -> None:
    palette = resolve("harbor")
    look = kit.block("harbor", {}, ("light", "dark"))
    report = (
        "<html><head>\n    <style>\n      body { color: var(--mb-ink); }\n"
        "    </style>\n</head></html>\n"
    )
    stamped = stamp(report, "harbor", palette, look) or ""
    text = stamped.replace("      body {", forged + "      body {")

    found = problems(text, "harbor", palette, look)

    assert "#ff0000" in [f.refusal.value for f in found if not f.warning]
    assert strip_block(text) != strip_block(stamped)
    # mb fmt leaves the forged span alone; the warning says how to end it.
    assert stamp(text, "harbor", palette, look) is not None
    warned = [f for f in found if f.warning]
    assert warned and "remove the look markers" in warned[0].refusal.suggestion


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
    with pytest.raises(BrandError):
        stylesheet(settings, {"fonts/x.woff2": b"wOF2" + bytes(60)}, resolve("harbor"))


@pytest.mark.parametrize(
    "settings",
    [
        {"density": ESCAPE},
        {"shadow": {"card": ESCAPE}},
        {"fonts": {"labels": {"case": ESCAPE}}},
        {"fonts": {"labels": {"tracking": ESCAPE}}},
        {"components": {"tooltip": {"style": ESCAPE}}},
    ],
)
def test_an_unknown_choice_is_a_refusal_not_a_crash(
    settings: dict[str, object],
) -> None:
    with pytest.raises(BrandError):
        kit.tokens(settings)


def test_every_block_the_kit_writes_has_the_same_shape() -> None:
    for settings in (
        {},
        {"radius": {"control": 0, "card": 32, "chip": "pill", "nav_item": 6}},
        {"density": "compact", "shadow": {"card": "raised"}},
        {"fonts": {"labels": {"font": "display", "case": "upper", "tracking": 0.08}}},
        {"fonts": {"text": {"family": "Acme Sans", "files": "brand/fonts/a.woff2"}}},
        {"components": {"tooltip": {"style": "inverse"}}},
    ):
        for modes in (("light",), ("dark",), ("light", "dark")):
            assert_only_the_kits_declarations(kit.block("harbor", settings, modes))


def test_a_block_with_a_token_this_core_lacks_is_still_replaced_by_mb_fmt() -> None:
    palette = resolve("harbor")
    look = kit.block("harbor", {"shadow": {"card": "raised"}}, ("light", "dark"))
    report = "<html><head>\n    <style>\n    </style>\n</head></html>\n"
    stamped = stamp(report, "harbor", palette, look) or ""
    older = stamped.replace(
        "        --mb-read-max:",
        "        --mb-retired-token: 4px;\n        --mb-read-max:",
    )

    found = problems(older, "harbor", palette, look)

    # A stale block, never a colour refusal; mb fmt writes the current one.
    assert [f.refusal.code for f in found] == ["kit.look.stale"]
    assert stamp(older, "harbor", palette, look) == stamped


def test_a_block_with_the_previous_cores_shadows_is_still_replaced_by_mb_fmt() -> None:
    palette = resolve("harbor")
    look = kit.block("harbor", {"shadow": {"card": "soft"}}, ("light", "dark"))
    report = "<html><head>\n    <style>\n    </style>\n</head></html>\n"
    stamped = stamp(report, "harbor", palette, look) or ""
    current = kit.SHADOWS["light"]["soft"]
    older = stamped.replace(current, "0 1px 3px rgb(0 0 0 / 0.08)", 1)
    assert older != stamped

    found = problems(older, "harbor", palette, look)

    assert [f.refusal.code for f in found] == ["kit.look.stale"]
    assert stamp(older, "harbor", palette, look) == stamped


def test_a_block_with_the_renamed_tokens_is_still_replaced_by_mb_fmt() -> None:
    palette = resolve("harbor")
    look = kit.block("harbor", {}, ("light", "dark"))
    report = "<html><head>\n    <style>\n    </style>\n</head></html>\n"
    stamped = stamp(report, "harbor", palette, look) or ""
    older = (
        stamped.replace("--mb-duration-short", "--mb-motion-short")
        .replace("--mb-radius-circle", "--mb-radius-round")
        .replace("--mb-state-disabled-container", "--mb-state-disabled-ground")
        .replace("--mb-radius-pane", "--mb-radius-sheet")
        .replace("--mb-shadow-pane", "--mb-shadow-sheet")
    )
    assert older != stamped

    found = problems(older, "harbor", palette, look)

    assert [f.refusal.code for f in found] == ["kit.look.stale"]
    assert stamp(older, "harbor", palette, look) == stamped
