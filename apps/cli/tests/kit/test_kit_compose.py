import json
import os
from pathlib import Path

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.kit.checks import check_file
from metrics_book.kit.compose import check_page, check_script
from metrics_book.kit.files import files_of, is_kit_input

REPO = Path(__file__).resolve().parents[4]


def tiles(count: int, extra: str = "") -> str:
    metrics = "\n".join(f"            - metric_{n}" for n in range(count))
    return f"      - kpi_tiles:\n{extra}          metrics:\n{metrics}\n"


def page(*blocks: str, title: str = "", kind: str = "") -> str:
    head = f"page: P\n{kind}sections:\n"
    section = f"  - {title}blocks:\n" if title else "  - blocks:\n"
    return head + section + "".join(blocks)


def codes_of(found: list) -> list[str]:
    return [f.refusal.code for f in found]


def test_nine_tiles_in_one_row_refuse_and_eight_do_not() -> None:
    assert check_page(page(tiles(8)), "pages/a.yml") == []
    assert check_page(page(tiles(7), tiles(1)), "pages/a.yml") == []

    [finding] = check_page(page(tiles(8), tiles(1)), "pages/a.yml")

    assert not finding.warning
    assert finding.refusal.code == "kit.compose.kpi_row"
    assert finding.refusal.value == 9
    assert finding.refusal.field == "pages/a.yml:14 sections[0].blocks[1] kpi_tiles"
    assert "move blocks[1:] into a new section (a title is optional)" in (
        finding.refusal.suggestion or ""
    )


def test_adjacent_blocks_count_together_and_the_ninth_tiles_block_is_named() -> None:
    [finding] = check_page(page(tiles(5), tiles(4)), "pages/a.yml")

    assert finding.refusal.value == 9
    assert "sections[0].blocks[1]" in finding.refusal.field
    assert check_page(page(tiles(4), tiles(4)), "pages/a.yml") == []


@pytest.mark.parametrize("starts", ["title: More", "hint: How", "class: headline"])
def test_a_block_with_a_heading_or_a_class_starts_a_row(starts: str) -> None:
    own = tiles(4, f"          {starts}\n")
    assert check_page(page(tiles(5), own), "pages/a.yml") == []


def test_no_block_joins_a_row_with_a_class_of_its_own() -> None:
    own = tiles(5, "          class: headline\n")
    assert check_page(page(own, tiles(4)), "pages/a.yml") == []
    # The two after it share a row again.
    [finding] = check_page(page(own, tiles(5), tiles(4)), "pages/a.yml")
    assert "sections[0].blocks[2]" in finding.refusal.field


def test_tiles_two_thirds_wide_join_no_row() -> None:
    narrow = tiles(4, "          width: two_thirds\n")
    assert check_page(page(tiles(5), narrow), "pages/a.yml") == []


def test_a_section_title_splits_the_row() -> None:
    two_sections = page(tiles(5)) + "  - title: More\n    blocks:\n" + tiles(4)

    assert check_page(two_sections, "pages/a.yml") == []


@pytest.mark.parametrize(
    "between",
    [
        "      - trend:\n          metrics:\n            - m\n",
        tiles(1, "          draw: custom\n"),
        tiles(1, "          width: half\n"),
        tiles(1, "          width: third\n"),
    ],
)
def test_a_other_block_a_custom_drawing_or_a_narrower_block_splits_the_row(
    between: str,
) -> None:
    assert check_page(page(tiles(5), between, tiles(4)), "pages/a.yml") == []


def test_a_guide_is_not_a_dashboard() -> None:
    guide = page(tiles(8), tiles(1), kind="kind: guide\n")
    assert check_page(guide, "pages/a.yml") == []
    assert check_page(guide.replace("guide", "dashboard"), "pages/a.yml")


def test_a_page_that_is_not_yaml_is_left_to_its_own_check() -> None:
    assert check_page("a: [", "pages/a.yml") == []


def test_alerts_and_records_are_invisible_to_the_row_the_app_merges() -> None:
    for hidden in ("alerts", "records"):
        between = f"      - {hidden}:\n          metrics:\n            - m\n"

        [finding] = check_page(page(tiles(5), between, tiles(5)), "pages/a.yml")

        assert finding.refusal.value == 10
        assert "sections[0].blocks[2]" in finding.refusal.field


def glow(count: int) -> str:
    return (
        "<body>\n"
        + '<div class="mb-glow"><p class="mb-glow-label">x</p></div>\n' * count
    )


def test_two_glows_refuse_and_one_does_not() -> None:
    assert check_script(glow(1), "r.html", report=True) == []

    [finding] = check_script(glow(2), "r.html", report=True)

    assert finding.refusal.code == "kit.compose.glow"
    assert finding.refusal.value == 2
    assert finding.refusal.field == "r.html:3 mb-glow"
    assert "keep the first" in (finding.refusal.suggestion or "")
    assert not finding.warning


def test_a_glow_selector_in_style_or_a_comment_is_not_a_use() -> None:
    text = (
        glow(1)
        + '<style>.mb-glow { color: red }\n.mb-glow {}</style><!-- class="mb-glow" -->'
    )

    assert check_script(text, "r.html", report=True) == []


def test_glows_made_by_a_script_count() -> None:
    script = (
        'a.className = "mb-glow";\nb.innerHTML = \'<div class="mb-glow"></div>\';\n'
    )

    assert codes_of(check_script(script, "blocks/b.js", report=False)) == [
        "kit.compose.glow"
    ]
    assert check_script('a.querySelector(".x");\n', "blocks/b.js", report=False) == []


def button(classes: str) -> str:
    return f'<button class="{classes}" type="button">Go</button>\n'


def test_two_primary_buttons_refuse_in_any_class_order_and_one_does_not() -> None:
    assert check_script(button("mb-button primary"), "r.html", report=True) == []

    [finding] = check_script(
        button("mb-button primary") + button("primary mb-button") + button("mb-button"),
        "r.html",
        report=True,
    )

    assert finding.refusal.code == "kit.compose.primary"
    assert finding.refusal.value == 2
    assert "keep the first" in (finding.refusal.suggestion or "")


def test_a_block_with_two_primary_buttons_refuses() -> None:
    script = 'a.className = "mb-button primary";\nb.className = "primary mb-button";\n'

    [finding] = check_script(script, "blocks/b.js", report=False)

    assert finding.refusal.field == "blocks/b.js:2 mb-button primary"


def project(root: Path, pages: dict[str, str], blocks: dict[str, str]) -> Path:
    (root / "stack.yml").write_text("format: 5\n")
    for name, text in pages.items():
        (root / "pages" / name).parent.mkdir(parents=True, exist_ok=True)
        (root / "pages" / name).write_text(text)
    for name, text in blocks.items():
        (root / "blocks").mkdir(exist_ok=True)
        (root / "blocks" / name).write_text(text)
    return root


def test_pages_are_kit_inputs_and_check_file_reads_them(tmp_path: Path) -> None:
    root = project(tmp_path, {"a/b.yml": page(tiles(8), tiles(1))}, {})
    path = root / "pages/a/b.yml"

    assert is_kit_input(path)
    assert files_of(root) == [path]
    assert codes_of(check_file(path, "pages/a/b.yml")) == ["kit.compose.kpi_row"]
    assert not is_kit_input(root / "other/b.yml")


def test_mb_kit_check_reports_the_compositions_with_their_count(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = project(
        tmp_path,
        {"a.yml": page(tiles(8), tiles(1))},
        {"b.js": 'a.className = "mb-glow";\nb.className = "mb-glow";\n'},
    )
    (root / "stack.yml").write_text(
        (REPO / "apps/cli/tests/kit/test_kit_checks.py")
        .read_text()
        .split('STACK = """\\\n')[1]
        .split('"""')[0]
    )
    monkeypatch.chdir(root)

    result = CliRunner().invoke(app, ["kit", "check", "--json"])

    assert result.exit_code == 1, result.output
    document = json.loads(result.stdout)
    assert document["refusals_by_code"] == {
        "kit.compose.glow": 1,
        "kit.compose.kpi_row": 1,
    }
    assert {r["code"]: r["value"] for r in document["refusals"]} == {
        "kit.compose.glow": 2,
        "kit.compose.kpi_row": 9,
    }


@pytest.mark.parametrize("folder", ["examples/ecommerce", "templates/ecommerce"])
def test_the_core_pages_blocks_and_reports_raise_no_composition_finding(
    folder: str,
) -> None:
    root = REPO / folder
    found = [
        f
        for path in [*(root / "pages").rglob("*.yml"), *(root / "blocks").glob("*.js")]
        for f in check_file(path, str(path.relative_to(root)))
        if f.refusal.code.startswith("kit.compose.")
    ]

    assert found == []


def test_the_core_report_fixtures_raise_no_composition_finding() -> None:
    root = REPO / "stack/testkit/fixtures/reports/ecommerce"
    found = [
        f
        for path in root.rglob("*.html")
        for f in check_file(path, str(path.relative_to(root)))
        if f.refusal.code.startswith("kit.compose.")
    ]

    assert found == []


def test_a_comment_is_not_a_use_but_a_url_in_a_string_is_not_a_comment() -> None:
    script = (
        '// a.className = "mb-glow";\n'
        '/* b.className = "mb-glow"; */\n'
        'a.href = "https://example.com"; a.className = "mb-glow";\n'
        'b.className = "mb-glow";\n'
    )

    [finding] = check_script(script, "blocks/b.js", report=False)

    assert finding.refusal.value == 2
    assert finding.refusal.field == "blocks/b.js:4 mb-glow"


def test_asking_for_a_class_is_not_drawing_it() -> None:
    script = (
        'if (a.classList.contains("mb-glow")) a.classList.remove("mb-glow");\n'
        'a.classList.add("mb-glow");\n'
    )

    assert check_script(script, "blocks/b.js", report=False) == []


def test_an_unquoted_class_attribute_counts() -> None:
    markup = "<div class=mb-glow></div>\n<div class=mb-glow></div>\n"
    script = "a.innerHTML = '<p class=mb-glow></p><p class=mb-glow></p>';\n"

    assert codes_of(check_script(markup, "r.html", report=True)) == ["kit.compose.glow"]
    assert codes_of(check_script(script, "blocks/b.js", report=False)) == [
        "kit.compose.glow"
    ]


def draws(*names: str, key: str = "kpi_tiles") -> str:
    return "".join(f"      - {key}:\n          draw: {n}\n" for n in names)


BLOCKS = {
    "one": 'a.className = "mb-glow";\n',
    "two": 'a.className = "mb-glow";\n',
    "none": 'a.className = "x";\n',
}


def test_two_blocks_with_one_glow_each_refuse_on_the_page() -> None:
    assert check_page(page(draws("one", "none")), "pages/a.yml", BLOCKS.get) == []

    [finding] = check_page(page(draws("one", "none", "two")), "pages/a.yml", BLOCKS.get)

    assert not finding.warning
    assert finding.refusal.code == "kit.compose.glow"
    assert finding.refusal.value == 2
    assert finding.refusal.field == "pages/a.yml:8 sections[0].blocks[2] two"
    assert "keep the first mb-glow (sections[0].blocks[0] one)" in (
        finding.refusal.suggestion or ""
    )


def test_one_block_drawn_twice_refuses_on_its_second_drawing() -> None:
    [finding] = check_page(page(draws("one", "one")), "pages/a.yml", BLOCKS.get)

    assert finding.refusal.value == 2
    assert "sections[0].blocks[1] one" in finding.refusal.field


def test_the_glows_of_two_sections_add_up_and_a_guide_counts_too() -> None:
    two = page(draws("one")) + "  - blocks:\n" + draws("two")

    assert codes_of(check_page(two, "pages/a.yml", BLOCKS.get)) == ["kit.compose.glow"]
    guide = page(draws("one", "two"), kind="kind: guide\n")
    assert codes_of(check_page(guide, "pages/a.yml", BLOCKS.get)) == [
        "kit.compose.glow"
    ]


def test_check_file_reads_the_blocks_a_page_draws(tmp_path: Path) -> None:
    root = project(
        tmp_path, {"a.yml": page(draws("one", "two"))}, {"one.js": BLOCKS["one"]}
    )
    (root / "blocks/two.js").write_text(BLOCKS["two"])
    (root / "blocks/../../escape.js").write_text('a.className = "mb-glow";\n')
    path = root / "pages/a.yml"
    path.write_text(page(draws("one", "../../escape")))

    assert check_file(path, "pages/a.yml") == []
    path.write_text(page(draws("one", "two")))
    assert codes_of(check_file(path, "pages/a.yml")) == ["kit.compose.glow"]


def test_a_block_that_links_out_of_blocks_or_is_a_fifo_is_not_read(
    tmp_path: Path,
) -> None:
    root = project(tmp_path, {"a.yml": ""}, {"one.js": BLOCKS["one"]})
    outside = tmp_path / "outside.js"
    outside.write_text(BLOCKS["two"])
    (root / "blocks/linked.js").symlink_to(outside)
    os.mkfifo(root / "blocks/pipe.js")
    path = root / "pages/a.yml"

    path.write_text(page(draws("one", "linked")))
    assert check_file(path, "pages/a.yml") == []
    # A FIFO would block a read forever; the check skips it and returns.
    path.write_text(page(draws("one", "pipe")))
    assert check_file(path, "pages/a.yml") == []


def test_line_numbers_stay_right_after_many_literals_on_one_line() -> None:
    glows = 'a.className = "mb-glow";\nb.className = "mb-glow";\n'
    script = '"x";' * 50 + '\n"y";\n' + glows

    [finding] = check_script(script, "blocks/a.js", report=False)

    assert finding.refusal.field == "blocks/a.js:4 mb-glow"
