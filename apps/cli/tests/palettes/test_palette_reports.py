import json
import re
import sys
from pathlib import Path

import pytest
import yaml
from cli_support import FakeRunner, Repository
from palette_support import STACK
from typer.testing import CliRunner

from metrics_book.assets import ASSETS
from metrics_book.brand import tokens as kit
from metrics_book.checks.registry import Invocation
from metrics_book.checks.runner import Outcome, run_checks
from metrics_book.cli import app
from metrics_book.commands import fmt as fmt_command
from metrics_book.palettes import GRADIENT_ROLES, ROLES, TONE_ROLES
from metrics_book.palettes.__main__ import main
from metrics_book.palettes.render import block, strip_block, stylesheet
from metrics_book.palettes.reports import problems, project_of, stamp
from metrics_book.palettes.resolve import resolve

REPORT = """\
<!doctype html>
<html lang="en">
  <head>
    <style>
      body {
        background: var(--mb-page);
        color: var(--mb-ink);
        border: 1px solid transparent;
        fill: currentColor;
      }
    </style>
  </head>
  <body>
    <a href="#top">Top</a> &#169; <script>const ink = css("--mb-ink");</script>
  </body>
</html>
"""
SPEC = Path(__file__).resolve().parents[4] / "docs/design/palettes.md"


def harbor_block() -> str:
    return block("harbor", resolve("harbor"))


def issues(text: str) -> list[tuple[int | None, str]]:
    """(line, sentence) of each finding for a report against Harbor."""
    return [(f.line, f.what) for f in problems(text, "harbor", resolve("harbor"))]


def test_the_block_is_the_text_the_spec_shows() -> None:
    lines = harbor_block().splitlines()

    assert lines[:4] == [
        "      /* palette harbor: written by mb fmt from the project's palette; "
        "change the palette, not this block */",
        "      :root {",
        "        --mb-page: #f4f5f7;",
        "        --mb-surface: #ffffff;",
    ]
    assert lines[-3:] == [
        "        --mb-warning-soft: #382d17;",
        "      }",
        "      /* palette end */",
    ]
    assert "      .dark {\n        --mb-page: #0e1013;" in harbor_block()


def spec_section(start: str, end: str) -> str:
    return SPEC.read_text().split(start)[1].split(end)[0]


@pytest.mark.parametrize(
    ("name", "start", "end", "rows"),
    [
        ("iris", "## Iris", "## Bottle", 25),
        ("bottle", "## Bottle (the default)", "## Harbor", 29),
        ("harbor", "## Harbor", "## Fjord and Graphite", 29),
        ("fjord", "Fjord is Harbor with teal", "Graphite is Harbor with", 21),
        ("graphite", "Graphite is Harbor with", "Both ramps keep", 20),
    ],
)
def test_the_spec_tables_and_the_palette_files_say_the_same_thing(
    name: str, start: str, end: str, rows: int
) -> None:
    palette = resolve(name)
    table = re.findall(
        r"^\| ((?:`[a-z0-9-]+`(?:, | to )?)+) \| (.+) \| (.+) \|$",
        spec_section(start, end),
        re.M,
    )

    assert len(table) == rows
    for roles, light, dark in table:
        names = re.findall(r"`([a-z0-9-]+)`", roles)
        if " to " in roles:
            first, last = (int(name.rsplit("-", 1)[1]) for name in names)
            prefix = names[0].rsplit("-", 1)[0]
            names = [f"{prefix}-{n}" for n in range(first, last + 1)]
        for mode, cell in (("light", light), ("dark", dark)):
            colours = re.findall(r"#\w+", cell)
            if len(names) == 1 or len(colours) == 1:
                colours = colours * len(names)
            assert colours == [palette[mode][role] for role in names], (name, names)


def test_the_stylesheet_has_the_same_properties_and_no_markers() -> None:
    css = stylesheet(resolve("harbor"))

    assert css.startswith(":root {\n  --mb-page: #f4f5f7;\n")
    assert "palette" not in css
    explicit, system = css.split("@media (prefers-color-scheme: dark) {", 1)
    # The app's stylesheet also has the gradient's two ends and the tones in each
    # mode, which a report's block leaves out.
    own = 2 * len((*GRADIENT_ROLES, *TONE_ROLES))
    assert harbor_block().count("--mb-") + own == explicit.count("--mb-")
    assert "gradient" not in harbor_block()
    assert "  :root:not([data-theme]) {" in system
    for role in ROLES:
        assert f"--mb-{role}: {resolve('harbor')['dark'][role]};" in system


def test_stamp_writes_the_block_once_and_then_changes_nothing() -> None:
    stamped = stamp(REPORT, "harbor", resolve("harbor"))

    assert stamped is not None
    assert stamped.startswith(REPORT.split("</style>")[0].split("body {")[0])
    assert stamped.count("/* palette end */") == 1
    assert issues(stamped) == []
    assert stamp(stamped, "harbor", resolve("harbor")) == stamped
    assert strip_block(stamped) == REPORT


def test_stamp_replaces_a_block_of_another_palette() -> None:
    stamped = stamp(REPORT, "harbor", resolve("harbor")) or ""

    fjord = stamp(stamped, "fjord", resolve("fjord")) or ""

    assert "palette fjord" in fjord
    assert "palette harbor" not in fjord
    assert strip_block(fjord) == REPORT


def test_stamp_refuses_two_blocks_and_a_report_with_no_style() -> None:
    stamped = stamp(REPORT, "harbor", resolve("harbor")) or ""
    twice = stamped.replace("    </style>", f"{harbor_block()}\n    </style>")

    assert stamp(twice, "harbor", resolve("harbor")) is None
    assert stamp("<p>x</p>\n", "harbor", resolve("harbor")) is None


def test_a_report_with_no_block_is_refused_at_its_style() -> None:
    assert issues(REPORT) == [(4, "has no palette block; run mb fmt")]


def test_two_blocks_are_refused_at_the_second() -> None:
    stamped = stamp(REPORT, "harbor", resolve("harbor")) or ""
    twice = stamped.replace("    </style>", f"{harbor_block()}\n    </style>")

    [(line, what)] = issues(twice)

    assert what == "has more than one palette block"
    assert twice.splitlines()[line - 1].strip().startswith("/* palette harbor")
    assert line > 5


def test_a_stale_block_is_refused_at_its_first_line() -> None:
    stamped = stamp(REPORT, "harbor", resolve("harbor")) or ""

    stale = stamped.replace("--mb-page: #f4f5f7", "--mb-page: #f4f5f8")

    assert issues(stale) == [(5, "palette block is stale; run mb fmt")]


@pytest.mark.parametrize(
    ("line", "colour"),
    [
        ("color: #abc;", "#abc"),
        ("color: #AABBCCDD;", "#AABBCCDD"),
        ("background: rgb(1 2 3);", "rgb(1 2 3)"),
        ("background: hsl(10, 20%, 30%);", "hsl(10, 20%, 30%)"),
        ("color: oklch(0.5 0.1 200);", "oklch(0.5 0.1 200)"),
        ("border: 1px solid red;", "red"),
        ("box-shadow: 0 0 1px darkslategray;", "darkslategray"),
    ],
)
def test_a_colour_outside_the_block_is_refused_at_its_line(
    line: str, colour: str
) -> None:
    stamped = stamp(REPORT, "harbor", resolve("harbor")) or ""
    edited = stamped.replace("fill: currentColor;", line)

    [(number, what)] = issues(edited)

    assert edited.splitlines()[number - 1].strip() == line
    assert what == f"colour {colour} is outside the palette block"


def test_a_colour_in_script_and_in_a_style_attribute_is_refused() -> None:
    stamped = stamp(REPORT, "harbor", resolve("harbor")) or ""
    edited = stamped.replace('css("--mb-ink")', '"#112233"').replace(
        "<a ", '<a style="color: tomato" '
    )

    found = [what for _, what in issues(edited)]

    assert found == [
        "colour #112233 is outside the palette block",
        "colour tomato is outside the palette block",
    ]


def test_project_of_finds_the_project_a_file_decides_the_colours_of(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    (tmp_path / "stack.yml").write_text(STACK)
    (tmp_path / "palettes").mkdir()
    (tmp_path / "semantic/apps/sales").mkdir(parents=True)

    assert project_of(Path("stack.yml")) == Path(".")
    assert project_of(Path("palettes/acme.yml")) == Path(".")
    assert project_of(Path("semantic/apps/sales/flash.html")) == Path(".")
    assert project_of(Path("semantic/apps/sales/_meta.yaml")) is None
    assert project_of(Path("docs/page.html")) is None


@pytest.fixture
def acme(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.chdir(tmp_path)
    (tmp_path / "stack.yml").write_text(STACK + "palette: acme\n")
    (tmp_path / "palettes").mkdir()
    (tmp_path / "palettes/acme.yml").write_text(
        'extends: harbor\nlight:\n  accent: "#0b6e4f"\ndark:\n  accent: "#3fb68b"\n'
    )
    (tmp_path / "semantic/apps").mkdir(parents=True)
    (tmp_path / "semantic/apps/flash.html").write_text(REPORT)
    return tmp_path


def test_write_stamps_the_projects_palette_into_every_report_and_check_passes(
    acme: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    report = acme / "semantic/apps/flash.html"

    assert main(["semantic/apps/flash.html"]) == 1
    assert "flash.html:4: has no palette block; run mb fmt" in capsys.readouterr().out
    assert main(["--write", "stack.yml"]) == 0

    assert "/* palette acme:" in report.read_text()
    assert "--mb-accent: #0b6e4f;" in report.read_text()
    assert main(["semantic/apps/flash.html"]) == 0


def test_changing_the_palette_makes_every_report_stale(
    acme: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert main(["--write", "stack.yml"]) == 0
    (acme / "palettes/acme.yml").write_text("extends: fjord\n")
    capsys.readouterr()

    assert main(["palettes/acme.yml"]) == 1
    assert "flash.html:5: palette block is stale; run mb fmt" in capsys.readouterr().out


def test_a_palette_that_fails_a_rule_is_refused_naming_its_file(
    acme: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (acme / "palettes/acme.yml").write_text(
        'extends: harbor\nlight:\n  ink-muted: "#9aa1ab"\n'
    )

    assert main(["stack.yml"]) == 1
    assert (
        "palettes/acme.yml: light: ink-muted is 2.60:1 on surface, below 4.5:1"
        in capsys.readouterr().out
    )


@pytest.mark.parametrize("rail", ["light", "dark"])
def test_a_dark_rail_under_light_only_is_held_to_the_dark_rules_and_reports_stay_light(
    acme: Path, rail: str, capsys: pytest.CaptureFixture[str]
) -> None:
    (acme / "stack.yml").write_text(
        STACK
        + "palette: acme\n"
        + f"brand:\n  modes: [light]\n  components: {{rail: {{style: {rail}}}}}\n"
    )
    (acme / "palettes/acme.yml").write_text(
        'extends: harbor\ndark:\n  ink-muted: "#3a3f46"\n'
    )

    assert main(["--write", "stack.yml"]) == (1 if rail == "dark" else 0)
    found = "palettes/acme.yml: dark: ink-muted is" in capsys.readouterr().out
    assert found == (rail == "dark")
    # A report offers the project's modes alone: its block is light only either way.
    light = {"light": resolve("acme", acme)["light"]}
    assert block("acme", light) in (acme / "semantic/apps/flash.html").read_text()
    assert ".dark {" not in (acme / "semantic/apps/flash.html").read_text()


def test_a_weak_dark_rail_colour_under_light_only_refuses(
    acme: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (acme / "stack.yml").write_text(
        STACK
        + "palette: acme\n"
        + "brand:\n  modes: [light]\n  components: {rail: {style: dark}}\n"
    )
    (acme / "palettes/acme.yml").write_text(
        'extends: harbor\ndark:\n  input: "#2f353d"\n'
    )

    code = main(["--write", "--json", "stack.yml"])

    found = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    refused = [f for f in found if f.get("severity") != "warning"]
    assert [(f["code"], f["field"]) for f in refused] == [
        ("palette.contrast.input", "dark.input")
    ]
    assert refused[0]["suggestion"].startswith("#")
    assert code == 1


def test_an_unrelated_invalid_file_never_makes_light_only_draw_dark(
    acme: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # A palette with light roles alone, as a light only project may own.
    harbor = yaml.safe_load((ASSETS / "palettes/harbor.yml").read_text())
    (acme / "palettes/acme.yml").write_text(yaml.safe_dump({"light": harbor["light"]}))
    (acme / "stack.yml").write_text(STACK + "palette: acme\nbrand:\n  modes: [light]\n")
    (acme / "goals").mkdir()
    (acme / "goals/2026.yml").write_text("not: [valid\n")

    assert main(["--write", "stack.yml"]) == 0
    assert "palette.role" not in capsys.readouterr().out
    assert ".dark {" not in (acme / "semantic/apps/flash.html").read_text()


def test_dark_only_with_a_dark_rail_holds_the_dark_roles_alone(
    acme: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (acme / "stack.yml").write_text(
        STACK
        + "palette: acme\n"
        + "brand:\n  modes: [dark]\n  components: {rail: {style: dark}}\n"
    )
    (acme / "palettes/acme.yml").write_text(
        'extends: harbor\nlight:\n  ink-muted: "#d0d3d8"\n'
        'dark:\n  ink-muted: "#3a3f46"\n'
    )

    assert main(["stack.yml"]) == 1
    out = capsys.readouterr().out
    assert "dark: ink-muted is" in out
    assert "light:" not in out


def test_an_unknown_palette_in_stack_yml_is_refused(
    acme: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (acme / "stack.yml").write_text(STACK + "palette: nope\n")

    assert main(["stack.yml"]) == 1
    assert "stack.yml: no palette named nope" in capsys.readouterr().out


def test_mb_fmt_runs_the_palette_writer_on_a_projects_reports(
    repository: Repository, fake_runner: FakeRunner, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(fmt_command, "runner", fake_runner)
    repository.write("stack.yml", STACK)
    repository.write("semantic/apps/flash.html", REPORT)
    repository.commit()

    CliRunner().invoke(app, ["fmt"])
    CliRunner().invoke(app, ["fmt", "--check"])

    # Isolated host tools exclude modules planted in the project.
    palettes = [sys.executable, "-I", "-m", "metrics_book.palettes"]
    ours = [call for call in fake_runner.calls if call[:4] == palettes]
    assert ours == [
        [*palettes, "--write", "--json", "--", "semantic/apps/flash.html"],
        [*palettes, "--json", "--", "semantic/apps/flash.html"],
    ]


def test_json_findings_carry_the_file_the_line_and_a_refusal(
    acme: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    report = acme / "semantic/apps/flash.html"
    report.write_text(REPORT.replace("var(--mb-ink)", "#15171a"))

    assert main(["--json", "semantic/apps/flash.html"]) == 1

    found = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    missing, stray = (f for f in found if f.get("severity") != "warning")
    # No look or kit block either, which is only a warning (design kit, K2).
    assert [f["code"] for f in found if f.get("severity") == "warning"] == [
        "kit.look.missing",
        "kit.block.missing",
    ]
    assert missing | {"file": ""} == {
        "file": "",
        "line": 4,
        "what": "has no palette block; run mb fmt",
        "code": "palette.report.missing",
        "field": "palette-block",
        "value": None,
        "rule": "one current block",
        "suggestion": "mb fmt",
    }
    assert stray["file"].endswith("semantic/apps/flash.html")
    assert (stray["line"], stray["code"], stray["value"]) == (
        7,
        "palette.report.colour",
        "#15171a",
    )
    assert stray["suggestion"] == "var(--mb-ink)"


def test_the_runner_lifts_findings_into_the_result_and_shows_them_as_lines() -> None:
    finding = {
        "file": "a.html",
        "line": 7,
        "what": "colour red is outside the palette block",
        "code": "palette.report.colour",
        "field": "colour",
        "value": "red",
        "rule": "only var(--mb-...) outside the palette block",
        "suggestion": None,
    }
    output = json.dumps(finding) + "\nsomething else\n"

    [result] = run_checks(
        [Invocation("palettes", "semantic", ("palettes",))],
        lambda argv, cwd: Outcome(1, output),
        Path(),
    )

    assert result.findings == (finding,)
    assert result.output_tail == (
        "something else\na.html:7: colour red is outside the palette block"
    )


LOOK = kit.block("harbor", {}, ("light", "dark"))


def look_issues(text: str) -> list[tuple[int | None, str, bool]]:
    found = problems(text, "harbor", resolve("harbor"), LOOK)
    return [(f.line, f.what, f.warning) for f in found]


def test_the_look_block_follows_the_palette_block_and_is_stamped_once() -> None:
    stamped = stamp(REPORT, "harbor", resolve("harbor"), LOOK) or ""

    lines = stamped.splitlines()
    palette_end = lines.index("      /* palette end */")
    assert lines[palette_end + 1].startswith("      /* look harbor:")
    assert stamped.count("/* look end */") == 1
    assert look_issues(stamped) == []
    assert stamp(stamped, "harbor", resolve("harbor"), LOOK) == stamped
    assert strip_block(stamped) == REPORT


def test_a_missing_stale_or_doubled_look_block_is_only_a_warning() -> None:
    palette_only = stamp(REPORT, "harbor", resolve("harbor")) or ""
    stamped = stamp(REPORT, "harbor", resolve("harbor"), LOOK) or ""
    stale = stamped.replace("--mb-radius-card: 14px", "--mb-radius-card: 2px")
    twice = stamped.replace("    </style>", f"{LOOK}\n    </style>")

    assert look_issues(palette_only) == [(4, "has no look block; run mb fmt", True)]
    [(line, what, warning)] = look_issues(stale)
    assert (what, warning) == ("look block is stale; run mb fmt", True)
    assert stale.splitlines()[line - 1].strip().startswith("/* look harbor")
    [(line, what, warning)] = look_issues(twice)
    assert (what, warning) == ("has two look blocks; run mb fmt", True)
    # mb fmt, which the warning suggests, makes the two one again.
    assert stamp(twice, "harbor", resolve("harbor"), LOOK) == stamped


def test_the_look_blocks_shadow_colours_are_not_stray_colours() -> None:
    stamped = stamp(REPORT, "harbor", resolve("harbor"), LOOK) or ""

    assert "rgba(23, 27, 30, 0.07)" in stamped
    assert issues(stamped) == []


def test_write_stamps_the_projects_look_and_a_stale_look_still_exits_0(
    acme: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    report = acme / "semantic/apps/flash.html"
    assert main(["--write", "stack.yml"]) == 0
    assert "/* look acme:" in report.read_text()
    assert "--mb-radius-card: 14px;" in report.read_text()

    (acme / "stack.yml").write_text(
        STACK + "palette: acme\nbrand:\n  radius:\n    card: 4\n"
    )
    capsys.readouterr()

    assert main(["--json", "semantic/apps/flash.html"]) == 0
    [finding] = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert (finding["code"], finding["severity"]) == ("kit.look.stale", "warning")
    assert main(["--write", "stack.yml"]) == 0
    assert "--mb-radius-card: 4px;" in report.read_text()
