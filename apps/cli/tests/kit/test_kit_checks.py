import json
from pathlib import Path

import pytest
from testkit.reports import install_reports
from typer.testing import CliRunner

from metrics_book.brand import tokens
from metrics_book.checks.findings import split_findings
from metrics_book.checks.registry import checks_for, load_checks
from metrics_book.cli import app
from metrics_book.kit.__main__ import main
from metrics_book.kit.checks import (
    FAMILY_ROLE,
    LITERAL,
    PROPERTIES_FILE,
    ROLE_PROPERTIES,
    check_file,
    check_text,
)
from metrics_book.kit.css import declarations
from metrics_book.kit.files import files_of, is_kit_input
from metrics_book.palettes import ROLES, TONE_ROLES
from metrics_book.palettes.render import block
from metrics_book.palettes.resolve import resolve

STACK = """\
format: 4
name: acme
core: 0.1.0
warehouse:
  type: duckdb
  settings: {}
secrets:
  provider: sops
schedules: []
search:
  provider: openai
  model: text-embedding-3-large
checks:
  off: []
"""
WEB = Path(__file__).resolve().parents[4] / "apps/web/src/look_tokens.test.ts"


def report(css: str) -> str:
    return f"<html>\n<head>\n<style>\n.x {{\n  {css}\n}}\n</style>\n</head>\n</html>\n"


def found(css: str) -> list[tuple[str, object, object]]:
    return [
        (f.refusal.code, f.refusal.value, f.refusal.suggestion)
        for f in check_text(report(css), "a.html")
    ]


@pytest.mark.parametrize(
    ("css", "code", "value", "suggestion"),
    [
        ("font-size: 14px;", "kit.literal.size", "14px", "var(--mb-type-ui)"),
        ("font-size: 1.25em;", "kit.literal.size", "1.25em", "var(--mb-type-heading)"),
        ("padding: 0 12px;", "kit.literal.space", "12px", "var(--mb-space-3)"),
        (
            "margin-top: -8px;",
            "kit.literal.space",
            "-8px",
            "calc(-1 * var(--mb-space-2))",
        ),
        (
            "border-radius: 6px;",
            "kit.literal.radius",
            "6px",
            "var(--mb-radius-control)",
        ),
        (
            "border-radius: 999px;",
            "kit.literal.radius",
            "999px",
            "var(--mb-radius-pill)",
        ),
        (
            "box-shadow: 0 1px 2px black;",
            "kit.literal.shadow",
            "0 1px 2px black",
            "var(--mb-shadow-card)",
        ),
        (
            "font-family: Inter, sans-serif;",
            "kit.literal.font",
            "Inter",
            "var(--mb-font-text), or var(--mb-font-numbers) for figures",
        ),
        ("font-weight: 300;", "kit.literal.weight", "300", "400"),
        ("font-weight: bolder;", "kit.literal.weight", "bolder", "600"),
        ("font-weight: 700;", "kit.literal.weight", "700", "600"),
        ("font-weight: 550;", "kit.literal.weight", "550", "500"),
        (
            "transition: opacity 150ms ease-out;",
            "kit.literal.motion",
            "150ms",
            "var(--mb-duration-short) and var(--mb-ease)",
        ),
        (
            "color: var(--mb-cat-3);",
            "kit.role.property",
            "cat-3",
            "var(--mb-ink)",
        ),
        (
            "background: var(--mb-ink);",
            "kit.role.property",
            "ink",
            "var(--mb-surface)",
        ),
    ],
)
def test_each_check_warns_a_literal_with_the_nearest_token(
    css: str, code: str, value: str, suggestion: str
) -> None:
    assert found(css) == [(code, value, suggestion)]


@pytest.mark.parametrize(
    "css",
    [
        "font-size: var(--mb-type-ui);",
        "font-size: 100%;",
        "padding: 0 var(--mb-space-3) var(--mb-density-pad) auto;",
        "margin-top: calc(-1 * var(--mb-space-2));",
        "border-radius: var(--mb-radius-card);",
        "border-radius: 50%;",
        "box-shadow: var(--mb-shadow-card);",
        "box-shadow: none;",
        "box-shadow: inset 0 -1px 0 var(--mb-border);",
        "font-family: var(--mb-font-numbers);",
        "font-family: inherit;",
        "font-weight: 500;",
        "stroke: var(--mb-surface);",
        "font-weight: normal;",
        "transition: opacity var(--mb-duration-short) var(--mb-ease);",
        "transition: opacity var(--mb-duration-medium);",
        "transition: none;",
        "color: var(--mb-ink-muted);",
        "fill: var(--mb-cat-3);",
        "background: var(--mb-seq-2);",
        "border: 1px solid var(--mb-input);",
        "outline: 2px solid var(--mb-accent);",
        "background: color-mix(in srgb, var(--mb-ink) var(--mb-state-hover),"
        " var(--mb-surface));",
        "gap: inherit; margin: unset; padding: initial;",
    ],
)
def test_tokens_keywords_and_percentages_pass(css: str) -> None:
    assert found(css) == []


def test_a_custom_property_carries_its_role_and_its_literal_to_where_it_is_used() -> (
    None
):
    css = (
        "--primary: var(--mb-accent); --tile: 12px; --own-gap: var(--mb-space-2);"
        " color: var(--primary); background: var(--primary); fill: var(--primary);"
        " padding: var(--tile); gap: var(--own-gap); margin: var(--unknown);"
    )

    assert found(css) == [
        ("kit.role.property", "accent", "var(--mb-current)"),
        ("kit.literal.space", "12px", "var(--mb-space-3)"),
    ]


def test_the_field_is_the_file_the_line_and_the_selector() -> None:
    text = "<style>\n@media (min-width: 1024px) {\n  .kpi .value,\n  .kpi h2 {\n"
    text += "    font-size: 16px;\n  }\n}\n</style>\n"

    [finding] = check_text(text, "semantic/apps/sales/flash.html")

    assert not finding.warning
    assert finding.line == 5
    assert (
        finding.refusal.field == "semantic/apps/sales/flash.html:5 .kpi .value, .kpi h2"
    )
    assert "severity" not in finding.to_json()


def test_style_attributes_and_style_strings_in_script_are_read() -> None:
    text = "\n".join(
        [
            '<div style="padding: 10px; color: var(--mb-ink)">',
            "<script>",
            'figure.style.cssText = "margin:0;font-size:10px";',
            'label.style.fontWeight = "900";',
            'plot.style.setProperty("border-radius", "3px");',
            'chip.setAttribute("style", "gap: 6px");',
            "tile.style.padding = `${pad}px`;",
            'const data = { name: "padding: 3px" };',
            "</script>",
        ]
    )

    assert [
        (f.line, f.refusal.code, f.refusal.value) for f in check_text(text, "a.js")
    ] == [
        (1, "kit.literal.space", "10px"),
        (3, "kit.literal.size", "10px"),
        (4, "kit.literal.weight", "900"),
        (5, "kit.literal.radius", "3px"),
        (6, "kit.literal.space", "6px"),
    ]
    assert {d.selector for d in declarations(text)} == {
        "<div style attribute>",
        "script",
    }


def test_the_blocks_mb_fmt_writes_are_not_read() -> None:
    palette = block("harbor", resolve("harbor"))
    look = tokens.block("harbor", {}, ("light", "dark"))
    text = f"<style>\n{palette}\n{look}\n.x {{ color: var(--mb-ink); }}\n</style>\n"

    assert check_text(text, "a.html") == []


def test_outline_none_needs_a_focus_visible_rule_that_draws_one() -> None:
    kept = report("outline: none;") + "<style>.x:focus-visible { outline: 2px solid"
    kept += " var(--mb-accent); }\n.y:focus { outline: 0; }\n"
    kept += (
        ".y:focus-visible { outline: var(--mb-focus-width) solid var(--mb-accent); }"
    )
    kept += "\n.z:focus { outline: none; }\n</style>"

    [finding] = check_text(kept, "a.html")

    assert (finding.refusal.code, finding.refusal.value) == (
        "kit.literal.focus",
        "none",
    )
    assert finding.refusal.field == f"a.html:{kept.count(chr(10))} .z:focus"
    assert finding.refusal.suggestion == (
        "outline: var(--mb-focus-width) solid var(--mb-accent) on .z:focus-visible"
    )


def test_an_easing_left_out_passes_and_one_written_out_warns() -> None:
    assert found("transition: color var(--mb-duration-short);") == []
    assert [code for code, *_ in found("animation: fade 0s linear;")] == [
        "kit.literal.motion"
    ]


@pytest.fixture
def acme(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    (tmp_path / "stack.yml").write_text(STACK)
    (tmp_path / "semantic/apps/sales").mkdir(parents=True)
    (tmp_path / "semantic/apps/sales/flash.html").write_text(
        report("font-size: 14px; color: var(--mb-ink);")
    )
    (tmp_path / "blocks").mkdir()
    (tmp_path / "blocks/bar.js").write_text('el.style.cssText = "padding: 5px";\n')
    (tmp_path / "blocks/ok.js").write_text('el.style.color = "var(--mb-ink)";\n')
    monkeypatch.chdir(tmp_path)
    return tmp_path


def test_the_check_module_prints_refusals_and_exits_1(
    acme: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    paths = ["semantic/apps/sales/flash.html", "blocks/bar.js", "stack.yml"]

    assert main(["--json", *paths]) == 1

    findings, rest = split_findings(capsys.readouterr().out)
    assert rest == ""
    assert [(f["file"], f["code"], f.get("severity")) for f in findings] == [
        ("semantic/apps/sales/flash.html", "kit.literal.size", None),
        ("blocks/bar.js", "kit.literal.space", None),
    ]
    assert main(["--json", "blocks/ok.js"]) == 0


def test_mb_check_runs_the_kit_on_reports_and_blocks(acme: Path) -> None:
    load_checks()

    def names(path: str) -> set[str]:
        return {check.name for check in checks_for([acme / path], all=False)}

    assert "kit" in names("semantic/apps/sales/flash.html")
    assert "kit" in names("blocks/bar.js")
    assert "kit" not in names("stack.yml")
    assert not is_kit_input(acme / "pages/bar.js")


def test_project_check_warns_on_new_kit_rules_and_kit_check_refuses(
    acme: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = Path("semantic/apps/sales/flash.html")
    text = (
        report("font-weight: 450;")
        + "<style>.y {font: bold var(--mb-type-ui) var(--mb-font-text)}</style>\n"
        + '<svg viewBox="0 0 760 280" width="100%"><text font-size="12">A</text>'
        + "</svg>\n"
        + "<script>sheet.replaceSync('.item {padding: 8px}');\n"
        + "label.setAttribute('font-weight', 300);</script>"
    )
    path.write_text(text)
    assert main(["--json", str(path)]) == 0
    findings, rest = split_findings(capsys.readouterr().out)
    assert rest == ""
    assert all(f["severity"] == "warning" for f in findings)
    assert {(f["code"], f["value"]) for f in findings} == {
        ("kit.literal.weight", "450"),
        ("kit.literal.weight", "bold"),
        ("kit.chart.stretched", "0 0 760 280"),
        ("kit.literal.size", "12"),
        ("kit.literal.space", "8px"),
        ("kit.literal.weight", "300"),
    }

    strict = CliRunner().invoke(app, ["kit", "check", "--json"])
    assert strict.exit_code == 1, strict.output
    result = json.loads(strict.stdout)
    assert result["warnings"] == []
    fields = ("field", "code", "value", "suggestion")
    assert [tuple(f[k] for k in fields) for f in findings] == [
        tuple(r[k] for k in fields)
        for r in result["refusals"]
        if r["field"].startswith(f"{path}:")
    ]

    path.write_text(text + report("font-weight: 300; padding: 8px;"))
    assert main(["--json", str(path)]) == 1
    mixed, _ = split_findings(capsys.readouterr().out)
    assert tuple(f for f in mixed if f.get("severity") == "warning") == findings
    assert [(f["code"], f["value"]) for f in mixed if "severity" not in f] == [
        ("kit.literal.weight", "300"),
        ("kit.literal.space", "8px"),
    ]


def test_mb_kit_check_refuses_every_literal_and_exits_1(acme: Path) -> None:
    result = CliRunner().invoke(app, ["kit", "check", "--json"])

    assert result.exit_code == 1, result.output
    document = json.loads(result.stdout)
    assert document["ok"] is False
    assert document["files"] == [
        "semantic/apps/sales/flash.html",
        "blocks/bar.js",
        "blocks/ok.js",
    ]
    assert document["refusals_by_code"] == {
        "kit.literal.size": 1,
        "kit.literal.space": 1,
    }
    assert document["warnings"] == []
    first = document["refusals"][0]
    assert {key: first[key] for key in ("code", "field", "value", "suggestion")} == {
        "code": "kit.literal.size",
        "field": "semantic/apps/sales/flash.html:5 .x",
        "value": "14px",
        "suggestion": "var(--mb-type-ui)",
    }

    text = CliRunner().invoke(app, ["kit", "check"])
    assert text.exit_code == 1
    assert "var(--mb-type-ui)" in text.output


def test_mb_kit_check_names_the_file_that_is_not_utf8(acme: Path) -> None:
    latin = acme / "semantic/apps/sales/latin.html"
    latin.write_bytes(b"<style>.x { font-family: Caf\xe9; }</style>")

    result = CliRunner().invoke(app, ["kit", "check", "--json"])

    assert result.exit_code == 1, result.output
    [refusal] = [
        r
        for r in json.loads(result.stdout)["refusals"]
        if r["code"] == "kit.file.encoding"
    ]
    assert refusal["field"] == "semantic/apps/sales/latin.html"
    assert refusal["suggestion"] == "Save this file as UTF-8"


def test_mb_kit_check_outside_a_project_is_used_wrongly(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)

    result = CliRunner().invoke(app, ["kit", "check", "--json"])

    assert result.exit_code == 2
    assert json.loads(result.stdout)["refusals"][0]["code"] == "project.unusable"


def test_the_core_report_fixtures_pass_the_checks_they_teach(
    acme: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    install_reports(acme)
    files = [str(path.relative_to(acme)) for path in files_of(acme)]

    assert main(["--json", *files]) == 1  # acme's own flash.html and bar.js refuse
    capsys.readouterr()
    assert main(["--json", *(f for f in files if "fixtures/ecommerce/" in f)]) == 0

    findings, _ = split_findings(capsys.readouterr().out)
    fixtures = [f for f in findings if "apps/fixtures/ecommerce/" in f["file"]]
    assert len({f for f in files if "apps/fixtures/ecommerce/" in f}) == 8
    assert fixtures == []


def test_the_spa_test_reads_the_one_property_list() -> None:
    shared = json.loads(PROPERTIES_FILE.read_text())
    source = WEB.read_text()

    assert set(shared["literal"]) == {
        "kit.literal.size",
        "kit.literal.space",
        "kit.literal.radius",
        "kit.literal.shadow",
        "kit.literal.font",
        "kit.literal.weight",
        "kit.literal.focus",
        "kit.literal.motion",
    }
    assert set(shared["spa"]) <= set(LITERAL)
    assert "cli/src/metrics_book/kit/properties.json" in source


def test_a_scroll_driven_animation_is_not_a_motion_literal() -> None:
    scrolled = "animation: scrolled linear both; animation-timeline: --across;"
    timed = "animation: scrolled linear both; animation-timeline: auto;"
    other = report(scrolled) + "<style>.y { animation: fade 120ms linear; }</style>"

    assert found(scrolled) == []
    assert [code for code, *_ in found(timed)] == ["kit.literal.motion"]
    assert [f.refusal.value for f in check_text(other, "a.html")] == ["120ms"]


@pytest.mark.parametrize(
    ("css", "expected"),
    [
        (
            "font: 600 14px/20px Inter;",
            [
                ("kit.literal.size", "14px", "var(--mb-type-ui)"),
                (
                    "kit.literal.font",
                    "Inter",
                    "var(--mb-font-text), or var(--mb-font-numbers) for figures",
                ),
            ],
        ),
        (
            "font: italic 300 var(--mb-type-ui) var(--mb-font-text);",
            [("kit.literal.weight", "300", "400")],
        ),
        ("font: 600 var(--mb-type-ui)/1.4 var(--mb-font-numbers);", []),
        (
            "font: bold var(--mb-type-body) / 1.5 var(--mb-font-text);",
            [("kit.literal.weight", "bold", "600")],
        ),
        ("font: inherit;", []),
        ("font: caption;", []),
        ("font: var(--own-font);", []),
    ],
)
def test_the_font_shorthand_is_read_for_size_weight_and_face(
    css: str, expected: list[tuple[str, str, str]]
) -> None:
    assert found(css) == expected


@pytest.mark.parametrize(
    ("css", "expected"),
    [
        ("stop-color: var(--mb-cat-2);", []),
        ("text-decoration: underline dotted var(--mb-ink-muted);", []),
        ("caret-color: var(--mb-accent);", []),
        ("border-top: 1px solid var(--mb-ink);", []),
        ("border-bottom-color: var(--mb-ink-secondary);", []),
        ("border-top: 1px solid var(--mb-ink-muted);", []),
        ("border-top: 1px solid var(--mb-border);", []),
        (
            "stop-color: var(--mb-surface);",
            [("kit.role.property", "surface", "var(--mb-current)")],
        ),
        (
            "text-decoration-color: var(--mb-cat-1);",
            [("kit.role.property", "cat-1", "var(--mb-ink)")],
        ),
        (
            "border-left: 1px solid var(--mb-ink);",
            [("kit.role.property", "ink", "var(--mb-border)")],
        ),
        (
            "border-left: 1px solid var(--mb-ink-muted);",
            [("kit.role.property", "ink-muted", "var(--mb-border)")],
        ),
        (
            "text-shadow: 0 0 2px var(--mb-cat-1);",
            [("kit.role.property", "cat-1", "use cat-1 in fill or stroke")],
        ),
    ],
)
def test_each_colour_property_has_a_family_and_a_suggestion_that_passes(
    css: str, expected: list[tuple[str, str, str]]
) -> None:
    assert found(css) == expected


def test_a_focus_ring_drawn_for_each_selector_of_a_list_keeps_outline_none() -> None:
    ring = "outline: var(--mb-focus-width) solid var(--mb-accent);"
    kept = "<style>button, a { outline: none; }\n"
    kept += f"button:focus-visible, a:focus-visible {{ {ring} }}\n"
    kept += f":is(p, li), q {{ outline: 0; }}\n:is(p, li):focus-visible {{ {ring} }}"
    kept += "</style>"

    [finding] = check_text(kept, "a.html")

    assert finding.refusal.field == "a.html:3 :is(p, li), q"
    assert finding.refusal.suggestion == f"{ring.removesuffix(';')} on q:focus-visible"


def test_font_face_and_page_descriptors_are_not_declarations() -> None:
    text = "<style>\n@font-face { font-family: Brand; font-weight: 300; src: url(a); }"
    text += "\n@page { margin: 12mm; @top-left { font-size: 9pt; } }"
    text += "\n.y { font-weight: 300; }\n</style>"

    assert [(f.line, f.refusal.value) for f in check_text(text, "a.html")] == [
        (4, "300")
    ]


@pytest.mark.parametrize(
    "rule",
    [
        ".a::before { content: '/*'; }",
        '.a::before { content: "\\""; }',
        ".a::before { content: '\\'/*'; }",
        "/* it's a note */",
    ],
)
def test_comment_marks_and_escaped_quotes_in_strings_do_not_hide_the_sheet(
    rule: str,
) -> None:
    text = f"<style>\n{rule}\n.b {{ font-size: 14px; }} /* end */\n</style>"

    assert [(f.line, f.refusal.value) for f in check_text(text, "a.html")] == [
        (3, "14px")
    ]


def test_only_a_style_attribute_is_read_as_one() -> None:
    text = '<div data-style="padding: 3px" style="gap: 6px">'

    assert [(d.property, d.value) for d in declarations(text)] == [("gap", "6px")]


@pytest.mark.parametrize(
    ("css", "suggestion"),
    [
        ("padding: 4mm;", "a var(--mb-space-N), N from 1 to 8"),
        ("margin: -1cm;", "calc(-1 * var(--mb-space-N)), N from 1 to 8"),
        (
            "font-size: clamp(12px, 2vw, 16px);",
            "a var(--mb-type-NAME), NAME one of title, heading, body, ui, meta, label",
        ),
        (
            "border-radius: max(4px, 1em);",
            "a var(--mb-radius-NAME), NAME one of control, card, pane, pill",
        ),
    ],
)
def test_a_value_not_in_px_names_the_scale_not_a_token(
    css: str, suggestion: str
) -> None:
    [(_, _, said)] = found(css)

    assert said == suggestion


def test_the_role_table_covers_every_palette_role() -> None:
    assert set(ROLE_PROPERTIES) == {*ROLES, *TONE_ROLES}


def test_the_role_each_family_falls_back_to_passes_in_that_family() -> None:
    for family, role in FAMILY_ROLE.items():
        assert family in ROLE_PROPERTIES[role]


def test_an_angle_after_oblique_is_not_the_size() -> None:
    assert found("font: oblique 10deg 600 12px Inter;") == [
        ("kit.literal.size", "12px", "var(--mb-type-meta)"),
        (
            "kit.literal.font",
            "Inter",
            "var(--mb-font-text), or var(--mb-font-numbers) for figures",
        ),
    ]


@pytest.mark.parametrize("css", ["margin-left: -1px;", "margin-left: 1px;"])
def test_a_hairline_is_not_a_space_literal(css: str) -> None:
    assert found(css) == []
    assert found("margin-left: 0.5px;") == []


def test_a_length_past_the_hairline_still_warns() -> None:
    assert found("margin-left: -6px;") == [
        ("kit.literal.space", "-6px", "calc(-1 * var(--mb-space-1))")
    ]
    assert [v for _, v, _ in found("margin: -1px 8px;")] == ["8px"]


def test_a_timeline_set_in_supports_skips_the_animation_of_the_same_selector() -> None:
    apart = (
        "<style>.a { animation: f 1s linear; }\n"
        "@supports (animation-timeline: scroll()) {\n"
        "  .a { animation-timeline: scroll(); }\n}</style>"
    )
    other = apart + "<style>.b { animation: g 1s linear; }</style>"

    assert check_text(apart, "a.html") == []
    assert [f.refusal.value for f in check_text(other, "a.html")] == ["1s"]


def test_a_file_that_is_not_utf8_is_one_refusal(tmp_path: Path) -> None:
    path = tmp_path / "bad.html"
    path.write_bytes(b"<style>.x { font-family: Caf\xe9; }</style>")

    [finding] = check_file(path, "bad.html")

    assert not finding.warning
    assert finding.file == "bad.html"
    assert finding.refusal.code == "kit.file.encoding"
    assert finding.refusal.suggestion == "Save this file as UTF-8"


@pytest.mark.parametrize(
    "css",
    [
        'font-family: "Helvetica Neue", Arial;',
        'font: 14px "Helvetica Neue", Arial;',
    ],
)
def test_a_quoted_family_is_reported_whole(css: str) -> None:
    [(_code, value, _)] = [f for f in found(css) if f[0] == "kit.literal.font"]

    assert value == '"Helvetica Neue"'


@pytest.mark.parametrize(
    "css",
    [
        "padding: calc(var(--mb-density-pad) * 0.75);",
        "gap: calc(var(--mb-space-1) / 2);",
        "padding: calc(2 * var(--mb-space-5)) calc(var(--mb-space-3) / 2);",
        "gap: calc(var(--mb-density-pad) - var(--mb-space-1));",
        "margin: calc(var(--mb-space-8) + var(--mb-space-2) * 0.5);",
        "animation: spin calc(var(--mb-duration-medium) * 4) infinite;",
    ],
)
def test_a_token_times_or_over_a_number_and_a_sum_of_them_pass(css: str) -> None:
    assert found(css) == []


@pytest.mark.parametrize(
    ("css", "value"),
    [
        ("padding: calc(var(--mb-space-8) + 8px);", "8px"),
        ("padding: calc(var(--mb-space-2) * 2px);", "calc(var(--mb-space-2) * 2px)"),
        ("padding: calc(2 / var(--mb-space-2));", "calc(2 / var(--mb-space-2))"),
        ("padding: calc(var(--mb-type-ui) * 2);", "calc(var(--mb-type-ui) * 2)"),
        ("padding: calc(var(--x) * 2);", "calc(var(--x) * 2)"),
        ("padding: calc(var(--mb-space-1) * 37);", "calc(var(--mb-space-1) * 37)"),
        ("padding: calc(var(--mb-space-2) * 1.37);", "calc(var(--mb-space-2) * 1.37)"),
        ("padding: calc(var(--mb-space-2) / 3);", "calc(var(--mb-space-2) / 3)"),
    ],
)
def test_a_calc_with_a_literal_or_a_foreign_token_still_warns(
    css: str, value: str
) -> None:
    assert [(code, v) for code, v, _ in found(css)] == [("kit.literal.space", value)]


def test_a_type_size_is_never_scaled() -> None:
    [(code, value, _)] = found("font-size: calc(var(--mb-type-ui) * 2);")
    assert (code, value) == ("kit.literal.size", "calc(var(--mb-type-ui) * 2)")
    assert found("font-size: calc(var(--mb-type-ui));") == []


def test_kit_css_passes_the_kits_own_checks() -> None:
    """The kit's stylesheet is held to the rule it holds a report to: one
    definition of a literal, this checker's (packages/kit/kit.test.ts defers here)."""
    kit = Path(__file__).resolve().parents[4] / "packages/kit/kit.css"
    findings = check_text(f"<style>\n{kit.read_text()}</style>\n", "kit.css")
    assert [f.refusal.field + " " + f.what for f in findings] == []


def test_a_state_layers_content_through_an_own_property_is_left_out() -> None:
    css = (
        ".b { --_ink: var(--mb-ink); --_ground: var(--mb-surface); }\n"
        ".b:hover { background: color-mix(in srgb,"
        " var(--_ink) var(--mb-state-hover), var(--_ground)); }\n"
        ".c { --_fill: var(--mb-ink); background: var(--_fill); }"
    )
    text = f"<style>\n{css}\n</style>\n"
    assert [(f.refusal.code, f.refusal.value) for f in check_text(text, "a.html")] == [
        ("kit.role.property", "ink")
    ]


def drawn(script: str) -> list[tuple[int | None, str, object, object]]:
    return [
        (f.line, f.refusal.code, f.refusal.value, f.refusal.suggestion)
        for f in check_text(script, "blocks/a.js")
    ]


@pytest.mark.parametrize(
    ("script", "expected"),
    [
        (
            'node("text", { x: 1, "font-size": 12, fill: ink }, name);',
            [("kit.literal.size", "12", "var(--mb-type-meta)")],
        ),
        (
            "label.setAttribute('font-size', 11);",
            [("kit.literal.size", "11", "var(--mb-type-label)")],
        ),
        (
            'g.innerHTML = `<text x="1" font-size="14px">A</text>`;',
            [("kit.literal.size", "14px", "var(--mb-type-ui)")],
        ),
        (
            'node("text", { "font-size": wide ? 13 : "var(--mb-type-meta)" });',
            [("kit.literal.size", "13", "var(--mb-type-ui)")],
        ),
        (
            'node("text", { "font-weight": 700 });',
            [("kit.literal.weight", "700", "600")],
        ),
        (
            'node("text", { "font-family": "Arial" });',
            [
                (
                    "kit.literal.font",
                    "Arial",
                    "var(--mb-font-text), or var(--mb-font-numbers) for figures",
                )
            ],
        ),
        (
            'node("text", { font: "600 12px var(--mb-font-text)" });',
            [("kit.literal.size", "12px", "var(--mb-type-meta)")],
        ),
        # What the kit sets, or what is only known at run time.
        ('node("text", { class: "mb-chart-value" });', []),
        ('node("text", { "font-size": "var(--mb-type-meta)" });', []),
        ('node("text", { "font-weight": 600, "font-size": size });', []),
        ('node("text", { "stroke-width": 12, "data-font": "Arial" });', []),
        ("const css = `.a { font: 400 var(--mb-type-ui) var(--mb-font-text) }`;", []),
    ],
)
def test_a_chart_drawn_in_script_takes_its_text_from_the_kit(
    script: str, expected: list[tuple[str, str, str]]
) -> None:
    assert [each[1:] for each in drawn(script)] == expected


def test_a_stylesheet_written_in_script_is_read_at_its_own_lines() -> None:
    script = """const look = new CSSStyleSheet();
look.replaceSync(`
.bar { width: ${size}px; margin: 10px; }
.${name} b { font-weight: 700; }
`);
caption.textContent = `Sold: ${count}`;
"""

    assert drawn(script) == [
        (3, "kit.literal.space", "10px", "var(--mb-space-2)"),
        (4, "kit.literal.weight", "700", "600"),
    ]


STRETCHED = "kit.chart.stretched"


@pytest.mark.parametrize(
    ("script", "refused"),
    [
        (
            '<svg viewBox="0 0 760 280" width="100%"><text x="1">A</text></svg>',
            True,
        ),
        (
            "<style>.plot { width: 100% }</style>"
            '<svg class="plot" viewBox="0 0 760 280"><text>A</text></svg>',
            True,
        ),
        (
            'const plot = node("svg", { viewBox: "0 0 760 280", width: "100%" });'
            'plot.append(node("text", {}, name));',
            True,
        ),
        (
            'const plot = node("svg", { width: "100%" });'
            'plot.setAttribute("viewBox", "0 0 760 280");'
            'plot.append(node("text", {}, name));',
            True,
        ),
        # Measured, at its own size, without text, or an icon.
        (
            'const plot = node("svg", { width: "100%" });'
            'plot.setAttribute("viewBox", `0 0 ${width} ${height}`);'
            'plot.append(node("text", {}, name));',
            False,
        ),
        ('<svg viewBox="0 0 760 280" width="760"><text>A</text></svg>', False),
        ('<svg viewBox="0 0 760 280" width="100%"><path d="M0 0" /></svg>', False),
        (
            'const spark = node("svg", { viewBox: "0 0 760 280", width: "100%" });'
            'input.type = "text";',
            False,
        ),
        (
            'const spark = node("svg", { width: "100%" });'
            'spark.setAttribute("viewBox", "0 0 760 280");'
            'other.append(node("text", {}, name));',
            False,
        ),
        (
            '<svg viewBox="0 0 1..5 280" width="100%"><text>A</text></svg>',
            False,
        ),
        (
            '<svg viewBox="0 0 760 280" width="100%"/><svg><text>A</text></svg>',
            False,
        ),
        (
            'let plot = node("svg", { viewBox: "0 0 760 280", width: "100%" });'
            'plot = node("svg", {}); plot.append(node("text", {}, name));',
            False,
        ),
        (
            '<svg viewBox="-.5,+2 7.6e2 280" width="100%"><text>A</text></svg>',
            True,
        ),
        (
            'const plot = node("svg", { viewBox: "0 0 760 2..5", width: "100%" });'
            'plot.append(node("text", {}, name));',
            False,
        ),
        (
            'node("svg", { viewBox: "0 0 24 24", width: "100%" });'
            'node("text", {}, name);',
            False,
        ),
    ],
)
def test_a_chart_whose_text_would_scale_with_the_window_refuses(
    script: str, refused: bool
) -> None:
    assert [each[1] for each in drawn(script)] == ([STRETCHED] if refused else [])


def test_every_chart_text_class_passes_the_kits_own_check() -> None:
    kit = (Path(__file__).resolve().parents[4] / "packages/kit/kit.css").read_text()
    for name in ("headline", "value", "label", "axis"):
        assert f".mb-chart-{name}" in kit
