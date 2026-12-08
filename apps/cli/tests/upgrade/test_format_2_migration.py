"""mb upgrade from project format 1 to 2 (design kit, Compatibility): the kit's
file checks and the palette rules input at 3:1 and lighter dark grounds refuse at
format 2, so the migration moves a failing input, rewrites exact type-size and
space literals to their tokens, writes the look and kit blocks, and lists for the
agent what it left: a dark ordering, and every literal with no exact token."""

import json
from pathlib import Path
from typing import Any

import pytest
import testkit
import yaml
from typer.testing import CliRunner
from upgrade_support import CORE, commit, snapshot

from metrics_book.cli import app
from metrics_book.commands import upgrade
from metrics_book.kit import block as kit
from metrics_book.kit.__main__ import main as kit_main
from metrics_book.kit.checks import RADII
from metrics_book.palettes.__main__ import main as palette_main
from metrics_book.palettes.colour import contrast, over
from metrics_book.palettes.resolve import resolve
from metrics_book.palettes.rules import check
from metrics_book.project import load_project
from metrics_book.upgrade.format_2 import describe

# The light input Harbor shipped before the design kit, 1.5:1 on its surface.
OLD_INPUT = "#15171a33"
# A dark raised ground darker than the surface: which way to fix it is the
# brand's call, so the migration lists it and never guesses.
DARK_RAISED = "#121417"
# The kit.css core 0.1.2 shipped as kit 0.1.0, whose block reports still hold.
KIT_0_1_0 = Path(__file__).with_name("kit-0.1.0.css")
# The ecommerce template's block as core 0.1.0 to 0.1.2 shipped it: its picker's
# margin is in rem, which the kit counts at 16 px.
STEP_CHART_0_1_2 = Path(__file__).with_name("step_chart-0.1.2.js")
STEP_CHART = "blocks/step_chart.js"
RADIUS = f"{RADII['control']:g}px"
FLASH = "semantic/apps/sales/flash.html"
OLD = "semantic/apps/sales/old.html"
LATIN = "semantic/apps/sales/latin.html"


def report(style: str, block: list[str] | None = None) -> str:
    return "\n".join(
        [
            "<!doctype html>",
            '<html lang="en">',
            "  <head>",
            "    <style>",
            *(block or []),
            style,
            "    </style>",
            "  </head>",
            '  <body><h1 class="title">Sales</h1><p class="note">Today</p></body>',
            "</html>",
            "",
        ]
    )


def kit_0_1_0_block() -> list[str]:
    body = kit._body(KIT_0_1_0.read_text())
    assert kit._digest(body) in kit.EARLIER
    return [
        f"{kit.BLOCK_INDENT}{kit.KIT_START}0.1.0: {kit.NOTE} */",
        *body,
        f"{kit.BLOCK_INDENT}{kit.KIT_END}",
    ]


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A project at format 1 holding every case the migration meets."""
    root = testkit.project(tmp_path / "project", "acme")
    stack = root / "stack.yml"
    stack.write_text(
        stack.read_text().replace("format: 2", "format: 1") + "palette: acme\n"
    )
    (root / "palettes").mkdir()
    (root / "palettes/acme.yml").write_text(
        "# The brand's own palette.\n"
        "extends: harbor\n"
        "light:\n"
        f'  input: "{OLD_INPUT}"  # the edge of a field\n'
        "dark:\n"
        f'  surface-raised: "{DARK_RAISED}"\n'
    )
    (root / FLASH).parent.mkdir(parents=True)
    # An exact type size, an exact space beside one with no match, a radius that
    # matches today's default, and a size with no token. No kit block.
    (root / FLASH).write_text(
        report(
            f"      .title {{ font-size: 13px; padding: 8px 5px; "
            f"border-radius: {RADIUS}; }}\n"
            "      .note { font-size: 14px; }"
        )
    )
    # A report holding the kit block an earlier core wrote.
    (root / OLD).write_text(
        report("      .title { color: var(--mb-ink); }", kit_0_1_0_block())
    )
    step_chart(root)
    commit(root)
    monkeypatch.chdir(root)
    return root


def step_chart(root: Path) -> None:
    (root / "blocks").mkdir(exist_ok=True)
    (root / STEP_CHART).write_text(STEP_CHART_0_1_2.read_text())


def invoke(*arguments: str) -> tuple[int, str]:
    result = CliRunner().invoke(app, ["upgrade", CORE, *arguments])
    return result.exit_code, result.output


def findings(main: Any, *paths: str, capsys: pytest.CaptureFixture[str]) -> list:
    capsys.readouterr()
    main(["--json", *paths])
    return [json.loads(line) for line in capsys.readouterr().out.splitlines()]


def test_the_core_palettes_pass_the_rules_that_now_refuse() -> None:
    for name in ("bottle", "harbor", "fjord", "graphite", "iris"):
        assert check(resolve(name)) == [], name


def test_a_dry_run_shows_the_migration_and_changes_nothing(project: Path) -> None:
    before = snapshot(project)

    code, output = invoke("--dry-run", "--json")

    assert code == 0, output
    document = json.loads(output)
    assert document["migrations"] == [1]
    [migrated] = document["migrated"]
    assert migrated["from_format"] == 1
    assert [m["field"] for m in migrated["colours_moved"]] == ["light.input"]
    assert "+      .title { font-size: var(--mb-type-ui);" in document["diff"]
    assert "+format: 2" in document["diff"]
    assert snapshot(project) == before


def test_the_upgrade_fixes_what_it_can_and_lists_the_rest(
    project: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    [suggested] = [
        f.refusal.suggestion
        for f in check({"light": resolve("acme", project)["light"]})
        if f.refusal.code == "palette.contrast.input"
    ]
    monkeypatch.setattr(upgrade, "real_check", lambda _: (0, "{}"))

    code, output = invoke("--json")

    assert code == 0, output
    [migrated] = json.loads(output)["migrated"]
    # input moves to the colour mb check suggests, and passes.
    [moved] = migrated["colours_moved"]
    assert moved == {
        "file": "palettes/acme.yml",
        "field": "light.input",
        "old": OLD_INPUT,
        "new": suggested,
        "ratio": moved["ratio"],
    }
    light = resolve("acme", project)["light"]
    assert light["input"] == suggested
    assert contrast(over(suggested, light["surface"]), light["surface"]) >= 3
    palette = (project / "palettes/acme.yml").read_text()
    assert "# The brand's own palette.\n" in palette
    assert f'  surface-raised: "{DARK_RAISED}"' in palette
    # The dark ordering is listed, not guessed.
    [ordering] = migrated["orderings_left"]
    assert (ordering["code"], ordering["field"]) == (
        "palette.grounds.order",
        "dark.surface-raised",
    )
    assert ordering["suggestion"].startswith("#")
    # Exact type sizes and spaces become tokens; the rest stays and is listed.
    assert [
        (r["file"], r["old"], r["new"]) for r in migrated["literals_rewritten"]
    ] == [
        (FLASH, "13px", "var(--mb-type-ui)"),
        (FLASH, "8px 5px", "var(--mb-space-2) 5px"),
        (STEP_CHART, "0.5rem 0.75rem 0", "var(--mb-space-2) var(--mb-space-3) 0"),
    ]
    flash = (project / FLASH).read_text()
    assert (
        ".title { font-size: var(--mb-type-ui); padding: var(--mb-space-2) 5px; "
        f"border-radius: {RADIUS}; }}"
    ) in flash
    left = {(r["code"], r["value"]) for r in migrated["literals_left"]}
    assert left == {
        ("kit.literal.space", "5px"),
        ("kit.literal.radius", RADIUS),
        ("kit.literal.size", "14px"),
    }
    # Both reports carry the current look and kit blocks.
    for name in (FLASH, OLD):
        text = (project / name).read_text()
        assert kit.block() in text
        assert "/* kit 0.1.0" not in text
        assert "/* look end */" in text
    assert "format: 2" in (project / "stack.yml").read_text()
    load_project(project)

    # What still refuses is exactly what the migration listed.
    palette_found = findings(palette_main, "stack.yml", capsys=capsys)
    assert [
        (f["code"], f["field"]) for f in palette_found if f.get("severity") != "warning"
    ] == [("palette.grounds.order", "dark.surface-raised")]
    assert not [f for f in palette_found if f["code"].startswith("kit.block")]
    kit_found = findings(kit_main, FLASH, OLD, capsys=capsys)
    assert sorted(f["field"] for f in kit_found) == sorted(
        r["field"] for r in migrated["literals_left"]
    )


def test_a_0_1_x_ecommerce_project_upgrades_to_a_passing_check(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    root = testkit.project(tmp_path / "project", "acme")
    stack = root / "stack.yml"
    stack.write_text(stack.read_text().replace("format: 2", "format: 1"))
    step_chart(root)
    commit(root)
    monkeypatch.chdir(root)
    monkeypatch.setattr(upgrade, "real_check", lambda _: (0, "{}"))

    code, output = invoke("--json")

    assert code == 0, output
    [migrated] = json.loads(output)["migrated"]
    assert [r["line"] for r in migrated["literals_rewritten"]] == [38]
    assert (
        'cssText = "margin:var(--mb-space-2) var(--mb-space-3) 0;'
        in (root / STEP_CHART).read_text()
    )
    # mb check's kit and palette checks, the ones format 2 makes refuse, pass.
    result = CliRunner().invoke(app, ["kit", "check", "--json"])
    assert result.exit_code == 0, result.output
    assert findings(palette_main, "stack.yml", capsys=capsys) == []


@pytest.mark.parametrize(
    "light",
    [
        'light: {{input: "{input}", accent: "{accent}"}}\n',
        '"light":\n  accent: "{accent}"\n  input: "{input}"\n',
    ],
    ids=["flow mapping", "quoted key"],
)
def test_input_moves_in_a_palette_of_any_yaml_shape(
    project: Path, monkeypatch: pytest.MonkeyPatch, light: str
) -> None:
    accent = resolve("harbor")["light"]["accent"]
    (project / "palettes/acme.yml").write_text(
        "extends: harbor\n" + light.format(input=OLD_INPUT, accent=accent)
    )
    commit(project)
    [suggested] = [
        f.refusal.suggestion
        for f in check({"light": resolve("acme", project)["light"]})
        if f.refusal.code == "palette.contrast.input"
    ]
    monkeypatch.setattr(upgrade, "real_check", lambda _: (0, "{}"))

    code, output = invoke("--json")

    assert code == 0, output
    text = (project / "palettes/acme.yml").read_text()
    assert yaml.safe_load(text) == {
        "extends": "harbor",
        "light": {"input": suggested, "accent": accent},
    }
    assert text.count("light") == 1


def test_the_text_result_names_every_change_and_what_is_left(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(upgrade, "real_check", lambda _: (0, "{}"))

    code, output = invoke()

    assert code == 0, output
    assert "moved palettes/acme.yml light.input from #15171a33 to #" in output
    assert "left for you: dark.surface-raised OKLCH L strictly lighter" in output
    assert f"rewrote {FLASH}:" in output
    assert "font-size 13px to var(--mb-type-ui)" in output
    assert f"left for you: {FLASH}:" in output
    assert "kit.literal.radius" in output


def test_a_file_that_is_not_utf8_is_listed_and_left_as_it_is(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Latin-1 bytes: the kit cannot read the file, so it refuses at format 2.
    latin = report("      .title { font-family: Caf\xe9; font-size: 13px; }")
    (project / LATIN).write_bytes(latin.encode("latin-1"))
    commit(project)
    monkeypatch.setattr(upgrade, "real_check", lambda _: (0, "{}"))

    code, output = invoke("--json")

    assert code == 0, output
    [migrated] = json.loads(output)["migrated"]
    assert migrated["files_unreadable"] == [
        {
            "file": LATIN,
            "code": "kit.file.encoding",
            "field": LATIN,
            "value": "invalid UTF-8",
            "rule": migrated["files_unreadable"][0]["rule"],
            "suggestion": "Save this file as UTF-8",
        }
    ]
    assert (project / LATIN).read_bytes() == latin.encode("latin-1")
    assert LATIN not in {r["file"] for r in migrated["literals_rewritten"]}
    assert (
        f"left for you: {LATIN} kit.file.encoding invalid UTF-8; "
        "Save this file as UTF-8"
    ) in describe(migrated)


def test_a_core_palette_project_is_left_alone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = testkit.project(tmp_path / "project", "acme")
    stack = root / "stack.yml"
    stack.write_text(stack.read_text().replace("format: 2", "format: 1"))
    commit(root)
    monkeypatch.chdir(root)
    monkeypatch.setattr(upgrade, "real_check", lambda _: (0, "{}"))

    code, output = invoke("--json")

    assert code == 0, output
    [migrated] = json.loads(output)["migrated"]
    assert migrated == {
        "from_format": 1,
        "colours_moved": [],
        "orderings_left": [],
        "literals_rewritten": [],
        "literals_left": [],
        "files_unreadable": [],
    }
    assert not (root / "palettes").exists()
