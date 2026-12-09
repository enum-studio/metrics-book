"""The kit's vocabulary: every --mb- look token, resolved from the look and written
into look.css and each report's look block (design kit spec, K1 and K2)."""

import difflib
import json
import re
import subprocess
from pathlib import Path

import pytest
from brand_support import STACK, make_project, run

from metrics_book import help_topics
from metrics_book.brand import LOOK, BrandError
from metrics_book.brand import tokens as kit
from metrics_book.brand.__main__ import main as brand_main
from metrics_book.brand.fonts import PINS, Face
from metrics_book.brand.fonts import block as font_block
from metrics_book.brand.fonts import stamp as font_stamp
from metrics_book.brand.look_css import stylesheet
from metrics_book.brand.stamp_fonts import main as stamp_fonts
from metrics_book.palettes import ROLES
from metrics_book.palettes.render import look_shaped
from metrics_book.palettes.reports import stamp
from metrics_book.palettes.resolve import resolve
from metrics_book.project import DEFAULT_PALETTE

TOKENS_CSS = Path(__file__).resolve().parents[4] / "packages/tokens/tokens.css"
# K1's groups, by the names an agent writes.
VOCABULARY = (
    *(f"type-{size}" for size in ("title", "heading", "body", "ui", "meta", "label")),
    "type-display",
    *(f"leading-{size}" for size in ("title", "heading", "body", "ui", "meta")),
    "leading-label",
    "leading-display",
    *(f"font-{role}" for role in ("text", "display", "numbers", "labels")),
    "label-case",
    "label-tracking",
    *(f"space-{step}" for step in range(1, 9)),
    *(f"density-{key}" for key in ("row", "pad", "gap")),
    *(
        f"radius-{shape}"
        for shape in ("control", "button", "card", "chip", "nav-item", "pane")
    ),
    "radius-pill",
    "radius-circle",
    "shadow-card",
    "shadow-pane",
    "read-max",
    *(
        f"state-{state}"
        for state in ("hover", "pressed", "dragged", "disabled", "disabled-container")
    ),
    "focus-width",
    "focus-offset",
    "duration-short",
    "duration-medium",
    "ease",
    "tooltip-ground",
    "tooltip-ink",
)
# look.css and a report's look block for a look a project already has, as the core
# wrote them before the K8 settings, under the kit's current names (the names
# changed before any release carried them): unset, the settings may add only the
# tooltip's two tokens, at the raised style's values (rule 16).
BEFORE_K8 = Path(__file__).with_name("fixtures") / "look_before_k8.txt"
EXISTING_LOOK = {
    "radius": {"control": 6, "chip": 4},
    "density": "compact",
    "components": {"rail": {"style": "dark"}, "segmented": {"style": "pills"}},
}


def declared(css: str, selector: str) -> dict[str, str]:
    """The custom properties a rule of tokens.css declares, by name."""
    body = css.split(selector, 1)[1].split("}", 1)[0]
    return {
        name: " ".join(value.split())
        for name, value in re.findall(r"--([\w-]+):\s*([^;]+);", body)
    }


def test_the_values_no_project_changes_are_the_shared_tokens() -> None:
    css = re.sub(r"/\*.*?\*/", "", TOKENS_CSS.read_text(), flags=re.S)
    light = declared(css, ":root {")
    round_corners = declared(css, ':root:where([data-corners="round"]) {')
    dark = declared(css, ':root[data-theme="dark"] {')

    for size, value in kit.TYPE.items():
        assert light[f"type-{size}"] == value, size
    for step, value in kit.SPACE.items():
        assert light[f"space-{step}"] == value, step
    assert light["read-max"] == kit.READ_MAX
    assert light["radius-pill"] == kit.PILL_RADIUS
    # The SPA's own names for these (core-only); the kit calls them circle and pane.
    assert light["radius-round"] == kit.CIRCLE_RADIUS
    assert round_corners["radius-sheet"] == kit.PANE_RADIUS
    assert light["shadow-sheet"] == kit.PANE_SHADOW["light"]
    assert dark["shadow-sheet"] == kit.PANE_SHADOW["dark"]
    # A raised card is the tokens' own shadow, a soft one its contact layer.
    assert light["shadow"] == kit.SHADOWS["light"]["raised"]
    assert dark["shadow"] == kit.SHADOWS["dark"]["raised"]
    assert kit.SHADOWS["dark"]["raised"].startswith(kit.SHADOWS["dark"]["soft"])


def test_the_defaults_are_the_apps_round_corners() -> None:
    corners = declared(TOKENS_CSS.read_text(), ':root:where([data-corners="round"]) {')

    assert LOOK["radius"] == {
        "control": int(corners["radius-control"].removesuffix("px")),
        "card": int(corners["radius-card"].removesuffix("px")),
        "chip": "pill",
        "nav_item": int(corners["radius-control"].removesuffix("px")),
        # A button and a field keep the control's corners until the look sets them.
        "button": int(corners["radius-control"].removesuffix("px")),
        "field": int(corners["radius-control"].removesuffix("px")),
    }
    resolved = kit.tokens({})["light"]
    assert (resolved["radius-control"], resolved["radius-card"]) == ("10px", "14px")
    assert resolved["radius-chip"] == "9999px"


def test_every_token_of_the_vocabulary_is_resolved_in_both_modes() -> None:
    resolved = kit.tokens({})

    assert set(resolved) == {"light", "dark"}
    for mode in resolved:
        assert set(resolved[mode]) == set(VOCABULARY), mode
    # Only the shadows differ by mode.
    differ = {k for k in VOCABULARY if resolved["light"][k] != resolved["dark"][k]}
    assert differ == {"shadow-pane"}
    assert (
        kit.tokens({"shadow": {"card": "raised"}})["dark"]["shadow-card"]
        != (kit.tokens({"shadow": {"card": "raised"}})["light"]["shadow-card"])
    )


def test_the_projects_settings_reach_the_tokens() -> None:
    resolved = kit.tokens(
        {
            "radius": {"control": 3, "chip": 4},
            "density": "compact",
            "fonts": {
                "text": "public-sans",
                "display": "source-sans-3",
                "labels": {"font": "display", "case": "upper", "tracking": 0.1},
            },
        }
    )["light"]

    assert resolved["radius-control"] == resolved["radius-button"] == "3px"
    assert resolved["radius-chip"] == "4px"
    assert resolved["radius-card"] == "14px"
    assert (resolved["density-row"], resolved["density-gap"]) == ("32px", "16px")
    assert resolved["font-text"] == '"Public Sans Variable", system-ui, sans-serif'
    assert resolved["font-labels"] == '"Source Sans 3 Variable", system-ui, sans-serif'
    assert (resolved["label-case"], resolved["label-tracking"]) == (
        "uppercase",
        "0.1em",
    )


def test_a_kpi_case_reaches_a_token_of_its_own_and_unset_adds_none() -> None:
    both = kit.tokens({"fonts": {"labels": {"case": "upper", "kpi_case": "none"}}})
    assert both["light"]["label-case"] == "uppercase"
    assert both["light"]["label-case-kpi"] == "none"
    assert both["dark"]["label-case-kpi"] == "none"
    unset = kit.tokens({"fonts": {"labels": {"case": "upper"}}})["light"]
    assert "label-case-kpi" not in unset
    with pytest.raises(BrandError) as refused:
        kit.tokens({"fonts": {"labels": {"kpi_case": "shout"}}})
    assert refused.value.refusals[0].code == "brand.labels"


def test_a_button_radius_and_a_serif_fallback_the_look_sets_reach_the_tokens() -> None:
    resolved = kit.tokens(
        {
            "radius": {"control": 3, "button": "pill"},
            "fonts": {
                "display": {
                    "family": "Acme Serif",
                    "files": "brand/fonts/acme-serif-*.woff2",
                    "fallback": "serif",
                }
            },
        }
    )["light"]

    assert (resolved["radius-control"], resolved["radius-button"]) == ("3px", "9999px")
    assert resolved["font-display"] == '"Acme Serif", ui-serif, Georgia, serif'


def test_every_card_shadow_the_look_offers_has_a_kit_shadow() -> None:
    from metrics_book.brand import look

    for mode in kit.MODES:
        assert tuple(kit.SHADOWS[mode]) == look.SHADOWS
    # The kit's tinted shadow holds no palette reference, so a report's look block
    # and a custom block's frame can carry it.
    assert "var(" not in kit.SHADOWS["light"]["tinted"]


def test_a_report_draws_the_projects_own_font_files_from_brand_fonts() -> None:
    own = {"family": "Acme Sans", "files": "brand/fonts/acme-sans-*.woff2"}
    settings = {"font": "ibm-plex-sans", "fonts": {"text": own, "display": "text"}}
    files = {
        "fonts/acme-sans-regular.woff2": b"",
        "fonts/acme-sans-700-italic.woff2": b"",
        "fonts/other-400.woff2": b"",
        "fonts/acme-sans-wide.woff2": b"",
    }

    for role in ("text", "display", "numbers", "labels"):
        assert kit.tokens(settings)["light"][f"font-{role}"].startswith('"Acme Sans"')
    assert kit.pinned_faces(settings) == ["ibm-plex-sans"]
    faces = kit.own_fonts(settings, files)
    assert [(face.src, face.weight, face.style) for face in faces] == [
        ("/brand/fonts/acme-sans-700-italic.woff2", "700", "italic"),
        ("/brand/fonts/acme-sans-regular.woff2", "400", "normal"),
    ]
    text = kit.family(kit.text_font(settings))
    lines = "\n".join(font_block(kit.pinned_faces(settings), "", faces, text))
    assert lines.count("@font-face {") == 2
    assert '  font-family: "Acme Sans";' in lines
    assert '  src: url("/brand/fonts/acme-sans-regular.woff2");' in lines
    # --mb-font is the text role's face, here the project's own, not the `font` pin.
    assert '--mb-font: "Acme Sans", system-ui, sans-serif;' in lines


def test_the_font_block_loads_every_pinned_face_the_look_names() -> None:
    settings = {"fonts": {"display": "source-sans-3", "numbers": "public-sans"}}

    faces = kit.pinned_faces(settings)
    lines = "\n".join(font_block(faces))

    assert faces == ["inter", "source-sans-3", "public-sans"]
    assert lines.count("<link") == 3
    assert '--mb-font: "Inter Variable", system-ui, sans-serif;' in lines


def test_the_report_block_is_marked_and_follows_the_modes_offered() -> None:
    both = kit.block("harbor", {}, ("light", "dark")).splitlines()
    dark_only = kit.block("harbor", {}, ("dark",))

    assert both[0].startswith("      /* look harbor: written by mb fmt")
    assert both[-1] == "      /* look end */"
    assert "      .dark {" in both
    # The app's system fallback is not a report's: the host sets .dark there.
    assert "prefers-color-scheme" not in "\n".join(both)
    assert ".dark" not in dark_only
    # A dark-only project's :root holds the dark sheet shadow, wrapped as prettier
    # would wrap it.
    assert "rgba(237, 240, 242, 0.08)" in dark_only
    assert "rgba(23, 27, 30, 0.07)" not in dark_only
    assert "--mb-duration-short: 0ms;" in dark_only


def test_the_tooltip_style_reaches_its_two_tokens() -> None:
    raised = kit.tokens({})
    inverse = kit.tokens({"components": {"tooltip": {"style": "inverse"}}})

    for mode in kit.MODES:
        assert raised[mode]["tooltip-ground"] == "var(--mb-surface-raised)"
        assert raised[mode]["tooltip-ink"] == "var(--mb-ink)"
        assert inverse[mode]["tooltip-ground"] == "var(--mb-ink)"
        assert inverse[mode]["tooltip-ink"] == "var(--mb-surface)"
    # A null removes the setting, which leaves the raised tooltip.
    assert kit.tokens({"components": {"tooltip": None}}) == raised
    assert kit.tokens({"components": None}) == raised
    # Any other shape is refused, never a crash.
    for wrong in ({"components": "x"}, {"components": {"tooltip": "x"}}):
        with pytest.raises(kit.BrandError):
            kit.tokens(wrong)
    # The rail item's style is drawn by the app alone; it adds no token.
    assert kit.tokens({"components": {"nav_item": {"style": "filled"}}}) == raised


def test_a_tooltip_style_the_look_does_not_know_is_refused() -> None:
    with pytest.raises(kit.BrandError) as refused:
        kit.tokens({"components": {"tooltip": {"style": "dark"}}})

    refusal = refused.value.refusals[0]
    assert (refusal.code, refusal.field) == (
        "brand.component",
        "brand.components.tooltip.style",
    )
    assert refusal.suggestion in kit.TOOLTIP


def test_an_existing_look_only_gains_the_tooltip_and_glass_tokens() -> None:
    css = stylesheet(EXISTING_LOOK, {}, resolve("harbor"))
    block = kit.block("look", EXISTING_LOOK, ("light", "dark"))

    # The pinned faces' files follow the tokens (@font-face); only tokens compare.
    tokens, _, faces = css.partition("@font-face {")
    assert faces
    now = f"{tokens}=====\n{block}\n".splitlines()
    diff = list(difflib.ndiff(BEFORE_K8.read_text().splitlines(), now))
    assert [line for line in diff if line.startswith("- ")] == []
    # The glass's tokens reach look.css alone (K10); the app draws them only under
    # material: glass, so an existing look stays solid.
    assert [line[2:] for line in diff if line.startswith("+ ")] == [
        "  --mb-tooltip-ground: var(--mb-surface-raised);",
        "  --mb-tooltip-ink: var(--mb-ink);",
        "  --mb-material-ground: light-dark(color-mix(in srgb, var(--mb-surface) "
        "88%, transparent), color-mix(in srgb, var(--mb-surface-raised) 88%, "
        "transparent));",
        "  --mb-material-blur: blur(20px) saturate(1.6);",
        "  --mb-material-edge: inset 0 1px 0 0 light-dark(rgb(255 255 255 / 0.7), "
        "rgb(255 255 255 / 0.1)), inset 0 0 0 1px var(--mb-border);",
        "        --mb-tooltip-ground: var(--mb-surface-raised);",
        "        --mb-tooltip-ink: var(--mb-ink);",
    ]
    # The block with the new tokens is still one mb fmt wrote.
    lines = block.splitlines()
    assert look_shaped(lines, 0, len(lines) - 1)


def test_look_css_carries_the_kits_names_beside_the_apps() -> None:
    css = stylesheet({"radius": {"card": 20}}, {}, resolve("harbor"))

    assert "  --radius-card: 20px;" in css
    # The app's names hold only the radii the project sets...
    assert "  --radius-control:" not in css
    # ...the kit's hold all of them.
    assert "  --mb-radius-control: 10px;" in css
    assert "  --mb-radius-card: 20px;" in css
    # One :root rule and font faces only: the sign-in page loads it.
    assert css.count("{") - css.count("@font-face {") == css.count(":root {") == 1


def test_brand_show_returns_every_token_with_its_value_in_each_mode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(make_project(tmp_path / "acme", {}))

    code, output = run("brand", "show", "--json")

    tokens = json.loads(output)["tokens"]
    assert code == 0 and set(tokens) == {"light", "dark"}
    palette = resolve(DEFAULT_PALETTE)
    for mode in tokens:
        assert tokens[mode]["--mb-type-ui"] == "13px"
        assert tokens[mode]["--mb-radius-card"] == "14px"
        assert {f"--mb-{name}" for name in VOCABULARY} <= set(tokens[mode])
        assert {k for k in tokens[mode] if not k.startswith("--mb-")} == set()
    # The palette's colours come first, then the look's.
    assert tokens["light"]["--mb-accent"] == palette["light"]["accent"]
    assert tokens["dark"]["--mb-ink"] == palette["dark"]["ink"]


def test_mb_help_kit_names_every_token_and_every_colour_role() -> None:
    topic = help_topics.read("kit").body
    # A group names its first token in full and the rest as suffixes
    # (`--mb-type-title` 28px, `-heading` 20, ...); space is written as a range.
    found = {f"space-{step}" for step in range(1, 9)}
    for line in topic.splitlines():
        prefix = ""
        for token in re.findall(r"`(--mb-[a-z0-9-]+|-[a-z0-9-]+)`", line):
            if token.startswith("--mb-"):
                found.add(token.removeprefix("--mb-"))
                prefix = token.removeprefix("--mb-").rsplit("-", 1)[0]
            elif prefix:
                found.add(f"{prefix}{token}")
    assert set(VOCABULARY) <= found
    assert "`--mb-space-1` to `--mb-space-8`" in topic
    for role in ROLES:
        first, _, rest = role.partition("-")
        assert re.search(rf"`({role}|{first}-\*|\*-{rest})`", topic), role


FONT_REPORT = "<head>\n    <!-- font -->\n    <!-- font end -->\n</head>\n"


def test_an_old_single_face_font_block_is_a_warning_until_mb_fmt(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = make_project(
        tmp_path / "acme", stack=STACK + "brand:\n  fonts:\n    display: public-sans\n"
    )
    report = root / "semantic/apps/flash.html"
    report.parent.mkdir(parents=True)
    report.write_text(font_stamp(FONT_REPORT, "inter") or "")

    assert stamp_fonts([str(report)]) == 0
    [warning] = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert (warning["code"], warning["severity"]) == (
        "brand.font_block_faces",
        "warning",
    )
    assert stamp_fonts(["--write", str(report)]) == 0
    assert PINS["public-sans"].integrity in report.read_text()
    assert stamp_fonts([str(report)]) == 0
    assert capsys.readouterr().out == ""


def test_a_font_block_without_the_own_files_is_a_warning_until_mb_fmt(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    own = "fonts:\n    text: {family: Acme Sans, files: brand/fonts/acme-*.woff2}\n"
    root = make_project(
        tmp_path / "acme",
        {"fonts/acme-sans-regular.woff2": b"wOF2" + bytes(60)},
        stack=STACK + "brand:\n  " + own,
    )
    report = root / "semantic/apps/flash.html"
    report.parent.mkdir(parents=True)
    report.write_text(font_stamp(FONT_REPORT, "inter") or "")

    assert brand_main([str(root / "stack.yml")]) == 0
    assert capsys.readouterr().out == ""
    assert stamp_fonts([str(report)]) == 0
    [warning] = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert (warning["code"], warning["severity"]) == (
        "brand.font_block_faces",
        "warning",
    )
    assert "the own files of Acme Sans" in warning["what"]
    assert stamp_fonts(["--write", str(report)]) == 0
    written = report.read_text()
    assert 'url("/brand/fonts/acme-sans-regular.woff2")' in written
    assert '--mb-font: "Acme Sans", system-ui, sans-serif;' in written
    assert stamp_fonts([str(report)]) == 0
    assert capsys.readouterr().out == ""


def test_any_changed_font_block_is_a_warning_never_a_failure(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = make_project(tmp_path / "acme", stack=STACK)
    report = root / "semantic/apps/flash.html"
    report.parent.mkdir(parents=True)
    current = font_stamp(FONT_REPORT, "inter") or ""
    report.write_text(current.replace("system-ui, sans-serif", "serif"))

    assert stamp_fonts([str(report)]) == 0
    [warning] = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert (warning["code"], warning["severity"], warning["suggestion"]) == (
        "brand.font_block_faces",
        "warning",
        "mb fmt",
    )
    assert stamp_fonts(["--write", str(report)]) == 0
    assert report.read_text() == current


PRETTY_REPORT = """\
<!doctype html>
<html lang="en">
  <head>
    <style>
      body {
        color: var(--mb-ink);
      }
    </style>
  </head>
  <body></body>
</html>
"""


def test_mb_fmt_writes_the_look_block_as_prettier_would(
    tmp_path: Path, repo_root: Path
) -> None:
    """mb fmt runs prettier before it writes the blocks; if the two laid a long
    value out differently, each run would undo the other."""
    family = {"family": "A Corporate Family Name Long Enough To Wrap", "files": "x"}
    looks = [
        {},
        {"shadow": {"card": "raised"}, "density": "compact"},
        {"font": "ibm-plex-sans", "fonts": {"text": family, "display": "text"}},
    ]
    written = []
    for number, settings in enumerate(looks):
        for modes in (("light",), ("dark",), ("light", "dark")):
            look = kit.block("harbor", settings, modes)
            lines = look.splitlines()
            assert look_shaped(lines, 0, len(lines) - 1), look
            report = tmp_path / f"{number}-{'-'.join(modes)}.html"
            report.write_text(
                stamp(PRETTY_REPORT, "harbor", resolve("harbor"), look) or ""
            )
            written.append(str(report))
    # The value that needs wrapping is wrapped.
    assert "--mb-shadow-pane:\n" in look
    # A font block with the project's own files, laid out as prettier lays it out.
    own = Face('"Acme Sans"', "/brand/fonts/acme-sans-regular.woff2", "400", "normal")
    fonts = tmp_path / "fonts.html"
    head = PRETTY_REPORT.replace(
        "  <head>\n", "  <head>\n    <!-- font -->\n    <!-- font end -->\n"
    )
    fonts.write_text(font_stamp(head, ["inter", "public-sans"], [own, own]) or "")
    written.append(str(fonts))

    checked = subprocess.run(
        [str(repo_root / "node_modules/.bin/prettier"), "--check", *written],
        capture_output=True,
        text=True,
        check=False,
    )

    assert checked.returncode == 0, checked.stdout + checked.stderr


def test_a_long_declaration_fills_its_parts_to_80_columns() -> None:
    lines = kit.declaration("    ", "x", ", ".join(["rgba(1, 2, 3, 0.4)"] * 6))

    assert lines[0] == "    --mb-x:"
    assert all(len(line) <= 80 for line in lines)
    assert lines[-1].endswith(";")
    assert kit.declaration("  ", "y", "1px") == ["  --mb-y: 1px;"]


def test_the_kits_kpi_labels_read_the_kpi_case_and_fall_back_to_the_label_case() -> (
    None
):
    css = (TOKENS_CSS.parents[1] / "kit/kit.css").read_text()
    rule = css.split(".mb-kpi-label,", 1)[1].split("}", 1)[0]
    assert "text-transform: var(--mb-label-case-kpi, var(--mb-label-case));" in rule
