"""The colours a project chooses: the accent, a named palette, how a logo stands on the
palette's surface, and the font block mb fmt writes into a report."""

import json
import sys
from pathlib import Path
from typing import Any

import pytest
import yaml
from brand_support import HARBOR, STACK, make_project, run, svg
from cli_support import FakeRunner, Repository
from typer.testing import CliRunner

from metrics_book.brand.__main__ import main as brand_main
from metrics_book.brand.assets import effective
from metrics_book.brand.fonts import PINS, stamp
from metrics_book.brand.icons import tile_colours
from metrics_book.brand.stamp_fonts import main as stamp_fonts
from metrics_book.checks.brand import is_brand_input
from metrics_book.cli import app
from metrics_book.commands import fmt as fmt_command
from metrics_book.palettes.colour import contrast, oklch
from metrics_book.palettes.resolve import resolve
from metrics_book.palettes.rules import check

DARK_BAR = '<rect width="40" height="10" fill="#101820"/>'
TEMPLATES = (
    Path(__file__).resolve().parents[4] / "stack/testkit/fixtures/reports/ecommerce"
)


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = make_project(tmp_path / "acme")
    monkeypatch.chdir(root)
    return root


def document(*arguments: str) -> tuple[int, dict[str, Any]]:
    code, output = run(*arguments, "--json")
    return code, json.loads(output)


def test_an_accent_is_written_as_the_projects_palette_and_the_dark_one_is_derived(
    project: Path,
) -> None:
    code, result = document("brand", "accent", "#0b6e4f")

    palette = yaml.safe_load((project / "palettes/acme.yml").read_text())
    resolved = resolve("acme", project)
    assert code == 0
    assert palette["extends"] == "bottle"
    assert palette["light"]["accent"] == palette["light"]["current"] == "#0b6e4f"
    assert sorted(palette["light"]) == ["accent", "accent-soft", "current"]
    assert "palette: acme\n" in (project / "stack.yml").read_text()
    assert check(resolved) == []
    derived = result["accent"]
    assert derived["dark"] == palette["dark"]["accent"] != "#0b6e4f"
    assert derived["dark_derived"] is True
    assert contrast(derived["dark"], HARBOR["dark"]["surface"]) >= 3
    assert derived["contrast"]["dark"]["on_surface"] >= 3
    assert derived["contrast"]["light"]["ink_on_accent"] >= 4.5
    assert result["changed"] == ["stack.yml", "palettes/acme.yml"]


def test_a_dark_accent_that_is_given_is_used_as_it_is(project: Path) -> None:
    code, result = document("brand", "accent", "#0b6e4f", "--dark", "#3fb68b")

    assert code == 0
    assert result["accent"]["dark"] == "#3fb68b"
    assert result["accent"]["dark_derived"] is False
    assert resolve("acme", project)["dark"]["accent"] == "#3fb68b"


def test_a_second_accent_updates_the_same_palette_file(project: Path) -> None:
    run("brand", "accent", "#0b6e4f")
    code, _ = document("brand", "accent", "#7a3e9d")

    palette = yaml.safe_load((project / "palettes/acme.yml").read_text())
    assert code == 0
    assert palette["extends"] == "bottle"
    assert palette["light"]["accent"] == "#7a3e9d"
    assert sorted(p.name for p in (project / "palettes").iterdir()) == ["acme.yml"]


def test_an_accent_that_fails_is_refused_with_the_nearest_that_passes(
    project: Path,
) -> None:
    code, result = document("brand", "accent", "#ffd400")

    refusal = result["refusals"][0]
    assert code == 1 and not (project / "palettes").exists()
    assert refusal["code"] == "palette.contrast.text"
    assert refusal["field"] == "light.accent-ink"
    assert contrast(HARBOR["light"]["accent-ink"], refusal["suggestion"]) >= 4.5
    code, _ = document("brand", "accent", refusal["suggestion"])
    assert code == 0


def test_a_dark_accent_that_fails_is_refused_with_the_nearest_that_passes(
    project: Path,
) -> None:
    code, result = document("brand", "accent", "#0b6e4f", "--dark", "#0b3d2c")

    refusal = result["refusals"][0]
    assert code == 1 and refusal["field"].startswith("dark.")
    assert contrast(refusal["suggestion"], HARBOR["dark"]["surface"]) >= 3


def test_an_accent_that_is_not_a_hex_colour_is_refused_with_the_format(
    project: Path,
) -> None:
    code, result = document("brand", "accent", "green")

    assert code == 1
    assert result["refusals"][0]["code"] == "accent_format"
    assert "#rrggbb" in result["refusals"][0]["suggestion"]


def test_a_dry_run_writes_no_palette(project: Path) -> None:
    code, result = document("brand", "accent", "#0b6e4f", "--dry-run")

    assert code == 0 and "palettes/acme.yml: added" in result["diff"]
    assert not (project / "palettes").exists()
    assert "palette:" not in (project / "stack.yml").read_text()


def test_reset_accent_removes_the_palette_and_the_line(project: Path) -> None:
    run("brand", "accent", "#0b6e4f")

    code, _ = document("brand", "reset", "accent")

    assert code == 0
    assert not (project / "palettes/acme.yml").exists()
    assert "palette:" not in (project / "stack.yml").read_text()


def test_reset_accent_keeps_what_the_accent_did_not_write(project: Path) -> None:
    run("brand", "accent", "#0b6e4f")
    path = project / "palettes/acme.yml"
    path.write_text(path.read_text() + '  previous: "#6b7280"\n')

    code, _ = document("brand", "reset", "accent")

    kept = yaml.safe_load(path.read_text())
    assert code == 0
    assert kept == {"extends": "bottle", "dark": {"previous": "#6b7280"}}
    assert "palette: acme\n" in (project / "stack.yml").read_text()
    assert (
        resolve("acme", project)["light"]["accent"]
        == resolve("bottle")["light"]["accent"]
    )


def test_reset_accent_points_stack_yml_at_the_base_when_the_file_is_empty(
    project: Path,
) -> None:
    (project / "palettes").mkdir()
    (project / "palettes/acme.yml").write_text(
        'extends: fjord\nlight:\n  accent: "#0b6e4f"\n'
    )
    (project / "stack.yml").write_text(
        (project / "stack.yml").read_text() + "palette: acme\n"
    )

    code, _ = document("brand", "reset", "accent")

    assert code == 0
    assert not (project / "palettes/acme.yml").exists()
    assert "palette: fjord\n" in (project / "stack.yml").read_text()


def test_the_accent_soft_tint_follows_the_accent_at_harbors_share(
    project: Path,
) -> None:
    code, result = document("brand", "accent", "#0b6e4f")

    soft = yaml.safe_load((project / "palettes/acme.yml").read_text())
    resolved = resolve("acme", project)
    assert code == 0 and check(resolved) == []
    assert result["accent"]["soft"] == {
        mode: soft[mode]["accent-soft"] for mode in ("light", "dark")
    }
    for mode in ("light", "dark"):
        shown = soft[mode]["accent-soft"]
        assert shown != HARBOR[mode]["accent-soft"]
        assert abs(oklch(shown)[2] - oklch(soft[mode]["accent"])[2]) < 15
        assert contrast(shown, HARBOR[mode]["surface"]) < 1.5


def test_the_core_mark_is_the_light_accent_tile_and_the_dark_mark_a_fixed_light_tile(
    project: Path,
) -> None:
    run("brand", "accent", "#0b6e4f")
    palette = resolve("acme", project)

    shown = effective({}, palette)
    code, _ = document("brand", "preview", "--png", "shots")

    ground, lines = tile_colours(palette["light"])
    for name in ("mark.svg", "logo.svg", "logo-dark.svg"):
        assert f'rx="9" fill="{ground}"'.encode() in shown[name] or (
            f'rx="9.75" fill="{ground}"'.encode() in shown[name]
        )
        assert lines.encode() in shown[name]
    # The dark mark is one light tile on every palette, so it reads on any dark surface.
    assert b'fill="#f2f4f7"' in shown["mark-dark.svg"]
    assert b"#0b6e4f" not in shown["mark-dark.svg"]
    assert palette["light"]["ink"].encode() in shown["logo.svg"]
    assert palette["dark"]["ink"].encode() in shown["logo-dark.svg"]
    assert b"#0b6e4f" in shown["mark.svg"] and b"#0b6e4f" in shown["logo.svg"]
    for name in shown:
        assert b"#256abf" not in shown[name] and b"#15171a" not in shown[name]
    assert code == 0 and not (project / "brand").exists()


def test_the_core_mark_falls_back_to_the_ink_when_the_accent_is_too_pale() -> None:
    light = {**HARBOR["light"], "accent": "#f2e9a0", "accent-ink": "#15171a"}
    palette = {**HARBOR, "light": light}

    shown = effective({}, palette)

    assert contrast(light["accent"], light["surface"]) < 3
    assert b"#f2e9a0" not in shown["mark.svg"]
    assert light["ink"].encode() in shown["mark.svg"]


def test_a_core_palette_is_named_in_stack_yml(project: Path) -> None:
    code, _ = document("brand", "palette", "fjord")

    assert code == 0
    assert "palette: fjord\n" in (project / "stack.yml").read_text()


def test_an_unknown_palette_is_refused_with_the_nearest_name(project: Path) -> None:
    code, result = document("brand", "palette", "fiord")

    assert code == 1
    assert result["refusals"][0]["code"] == "palette.unknown"
    assert result["refusals"][0]["suggestion"] == "fjord"


def test_a_palette_name_cannot_reach_outside_the_palettes_folder(
    project: Path, tmp_path: Path
) -> None:
    (tmp_path / "evil.yml").write_text("extends: harbor\n")

    code, result = document("brand", "palette", "../../evil")

    assert code == 1
    assert result["refusals"][0]["code"] == "palette.unknown"
    assert "palette:" not in (project / "stack.yml").read_text()


def test_apply_takes_a_palette_and_an_accent_together(project: Path) -> None:
    (project / "brand.yml").write_text("palette: fjord\naccent: '#0b6e4f'\n")

    code, result = document("brand", "apply", "brand.yml")

    palette = yaml.safe_load((project / "palettes/acme.yml").read_text())
    assert code == 0 and palette["extends"] == "fjord"
    assert result["accent"]["light"] == "#0b6e4f"


def test_apply_resets_the_palette_with_null(project: Path) -> None:
    run("brand", "accent", "#0b6e4f")
    (project / "brand.yml").write_text("accent: null\n")

    code, _ = document("brand", "apply", "brand.yml")

    assert code == 0 and not (project / "palettes/acme.yml").exists()


def test_an_accent_dark_without_an_accent_is_refused(project: Path) -> None:
    (project / "brand.yml").write_text("accent_dark: '#3fb68b'\n")

    code, result = document("brand", "apply", "brand.yml")

    assert code == 1 and result["refusals"][0]["field"] == "accent_dark"


def test_a_logo_that_vanishes_in_dark_mode_needs_a_dark_logo(project: Path) -> None:
    (project / "logo.svg").write_bytes(svg(40, 10, DARK_BAR))

    code, result = document("brand", "logo", "logo.svg")

    refusal = result["refusals"][0]
    assert code == 1 and not (project / "brand").exists()
    assert refusal["code"] == "brand.contrast"
    assert refusal["field"] == "brand/logo.svg (dark)"
    assert (
        refusal["suggestion"] == "add brand/logo-dark.svg, drawn for the dark surface"
    )


def test_a_dark_logo_clears_the_contrast_refusal(project: Path) -> None:
    (project / "logo.svg").write_bytes(svg(40, 10, DARK_BAR))
    (project / "logo-dark.svg").write_bytes(svg(40, 10))

    code, result = document("brand", "logo", "logo.svg", "--dark", "logo-dark.svg")

    measured = [c for c in result["checks"] if c["code"] == "brand.contrast"]
    assert code == 0 and len(measured) == 2 and all(c["passed"] for c in measured)


def test_a_mark_too_pale_for_the_light_surface_names_a_colour_that_passes(
    project: Path,
) -> None:
    pale = '<rect width="10" height="10" fill="#dddddd"/>'
    (project / "mark.svg").write_bytes(svg(10, 10, pale))

    code, result = document("brand", "mark", "mark.svg")

    refusal = result["refusals"][0]
    assert code == 1 and refusal["field"] == "brand/mark.svg (light)"
    assert "redraw it with #" in refusal["suggestion"]


def test_mb_check_refuses_a_pale_mark_committed_by_hand(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    pale = '<rect width="10" height="10" fill="#f4f4f4"/>'
    (project / "brand").mkdir()
    (project / "brand/mark.svg").write_bytes(svg(10, 10, pale))

    code = brand_main([str(project / "brand/mark.svg")])

    assert code == 1
    assert "brand/mark.svg (light)" in capsys.readouterr().out


def test_mb_check_reruns_the_brand_rules_when_a_palette_file_changes() -> None:
    assert is_brand_input(Path("palettes/acme.yml"))
    assert not is_brand_input(Path("docs/acme.yml"))


def test_a_palette_change_is_held_to_the_logo_contrast(project: Path) -> None:
    (project / "palettes").mkdir()
    (project / "palettes/grey.yml").write_text(
        'extends: harbor\nlight:\n  surface: "#f0f0f0"\n  previous: "#6b6b6b"\n'
        '  input: "#858585"\n'
    )
    (project / "logo.svg").write_bytes(
        svg(40, 10, '<rect width="40" height="10" fill="#949494"/>')
    )

    assert run("brand", "logo", "logo.svg")[0] == 0
    code, result = document("brand", "palette", "grey")

    assert code == 1
    assert [r["code"] for r in result["refusals"]] == ["brand.contrast"]
    assert result["refusals"][0]["field"] == "brand/logo.svg (light)"
    assert "palette: grey" not in (project / "stack.yml").read_text()


def test_the_font_block_names_the_pinned_stylesheet_and_its_hash() -> None:
    page = "<head>\n    <!-- font -->\n    <!-- font end -->\n</head>\n"

    stamped = stamp(page, "ibm-plex-sans") or ""

    pin = PINS["ibm-plex-sans"]
    assert f"{pin.package}@{pin.version}/index.css" in stamped
    assert f'integrity="{pin.integrity}"' in stamped
    assert 'crossorigin="anonymous"' in stamped
    assert '--mb-font: "IBM Plex Sans Variable"' in stamped
    assert stamped.startswith("<head>\n    <!-- font -->\n")
    assert stamp(stamped, "ibm-plex-sans") == stamped


def test_a_report_without_the_markers_takes_no_font_block() -> None:
    assert stamp("<head></head>\n", "inter") is None


def test_every_pinned_font_has_a_hash_and_a_version() -> None:
    assert all(
        pin.integrity.startswith("sha384-") and pin.version for pin in PINS.values()
    )


REPORT = "<head>\n    <!-- font -->\n    <!-- font end -->\n</head>\n"


def test_the_font_formatter_writes_the_projects_typeface_into_its_reports(
    project: Path,
) -> None:
    report = project / "semantic/apps/flash.html"
    report.parent.mkdir(parents=True)
    report.write_text(REPORT)

    run("brand", "font", "ibm-plex-sans")
    stale = report.read_text()

    # A stale block is a warning, never a failure (K2).
    assert stamp_fonts([str(report)]) == 0
    assert report.read_text() == stale
    assert stamp_fonts(["--write", str(report)]) == 0
    assert stamp_fonts([str(report)]) == 0
    assert PINS["ibm-plex-sans"].integrity in report.read_text()
    assert PINS["inter"].integrity not in report.read_text()


def test_brand_check_ignores_a_deleted_report_but_checks_remaining_fonts(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    removed = project / "semantic/apps/deleted.html"
    remaining = removed.with_name("kept.html")
    remaining.parent.mkdir(parents=True)
    remaining.write_text(REPORT)
    removed.write_text(REPORT)
    removed.unlink()

    assert brand_main([str(removed)]) == 0
    capsys.readouterr()
    assert brand_main([str(removed), str(remaining)]) == 0
    assert str(remaining) in capsys.readouterr().out


def test_a_report_in_a_template_takes_the_default_typeface(tmp_path: Path) -> None:
    report = tmp_path / "ecommerce/semantic/apps/flash.html"
    report.parent.mkdir(parents=True)
    report.write_text(REPORT)
    (tmp_path / "ecommerce/template.yml").write_text("name: ecommerce\n")

    assert stamp_fonts([str(report)]) == 0
    assert stamp_fonts(["--write", str(report)]) == 0
    assert stamp_fonts([str(report)]) == 0
    assert PINS["inter"].integrity in report.read_text()


def test_mb_fmt_runs_the_font_writer_on_a_projects_reports(
    repository: Repository,
    fake_runner: FakeRunner,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(fmt_command, "runner", fake_runner)
    repository.write("stack.yml", STACK)
    repository.write("semantic/apps/flash.html", REPORT)
    repository.commit()

    CliRunner().invoke(app, ["fmt"])

    # Isolated host tools exclude modules planted in the project.
    fonts = [sys.executable, "-I", "-m", "metrics_book.brand.stamp_fonts"]
    ours = [call for call in fake_runner.calls if call[:4] == fonts]
    assert ours == [[*fonts, "--write", "--", "semantic/apps/flash.html"]]


def test_mb_fmt_formats_a_new_report_that_git_has_not_seen_yet(
    repository: Repository,
    fake_runner: FakeRunner,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(fmt_command, "runner", fake_runner)
    repository.write("stack.yml", STACK)
    repository.commit()
    repository.write("semantic/apps/new.html", REPORT)

    CliRunner().invoke(app, ["fmt"])

    # Isolated host tools exclude modules planted in the project.
    fonts = [sys.executable, "-I", "-m", "metrics_book.brand.stamp_fonts"]
    ours = [call for call in fake_runner.calls if call[:4] == fonts]
    assert ours == [[*fonts, "--write", "--", "semantic/apps/new.html"]]


def test_the_template_reports_carry_the_current_font_block() -> None:
    reports = sorted(TEMPLATES.rglob("*.html"))

    assert len(reports) == 8
    for report in reports:
        text = report.read_text()
        assert stamp(text, "inter") == text, report.name
        assert "Inter Variable, Inter" not in text, report.name
