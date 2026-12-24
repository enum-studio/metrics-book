"""What a data block says it answers: its title and about: rows, their check,
score, documentation sections and catalog rows."""

import json
import shutil
from pathlib import Path
from typing import Any

import pytest
import yaml
from typer.testing import CliRunner

from metrics_book.block_about import compiled_sections, data_blocks
from metrics_book.cli import app
from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.render import render
from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError
from metrics_book.project.pages import block_catalog, load_pages
from metrics_book.quality.build import quality_document, quality_json
from metrics_book.quality.score import gaps, resource_scores
from metrics_book.quality.templates import Documentation
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.block_about import check_block_about
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

ASKS = {"question": "Which partners do we have?"}
TILES = {"metrics": ["number_of_partners"]}
TABLE = {"rows": "partners.country", "columns": ["number_of_partners"]}


@pytest.fixture
def page_project(page_project: Path) -> Path:
    """The shared project without the pages it ships."""
    shutil.rmtree(page_project / "pages")
    return page_project


def page(
    root: Path, *blocks: dict[str, Any], path: str = "partners/overview", **keys: Any
) -> None:
    """A page of one section for each block."""
    write(root, [{"blocks": [block]} for block in blocks], path=path, **keys)


def write(
    root: Path,
    sections: list[dict[str, Any]],
    *,
    path: str = "partners/overview",
    **keys: Any,
) -> None:
    target = root / f"pages/{path}.yml"
    target.parent.mkdir(parents=True, exist_ok=True)
    document = {"page": "Overview", "sections": sections, **keys}
    target.write_text(yaml.safe_dump(document, sort_keys=False))


def tiles(**keys: Any) -> dict[str, Any]:
    return {"kpi_tiles": {**TILES, **keys}}


def table(**keys: Any) -> dict[str, Any]:
    return {"table": {**TABLE, **keys}}


def template(root: Path, **body: Any) -> None:
    (root / "conventions.yml").write_text(
        yaml.safe_dump({"format": 1, "documentation": {"block": body}})
    )


def findings(root: Path) -> list[Problem]:
    semantic = root / "semantic"
    return check_block_about(semantic, read_repo(semantic))


def found(root: Path) -> list[tuple[str, str]]:
    return [(p.code, p.severity) for p in findings(root)]


def page_findings(root: Path) -> list[Problem]:
    """What check_pages says of the pages; the shell lists ones the fixture drops."""
    semantic = root / "semantic"
    return [
        p for p in check_pages(semantic, read_repo(semantic)) if "pages" in p.path.parts
    ]


def block_scores(root: Path) -> dict[str, float]:
    return {
        r["key"]: c["earned"]
        for r in quality_document(root, count_blocks=True)["resources"]
        if r["kind"] == "page"
        for c in r["checks"]
        if c["check"] == "block_about"
    }


def served(root: Path) -> list[dict[str, Any]]:
    [only] = [
        p
        for p in json.loads(page_catalog_json(root))["pages"]
        if p["path"] == "partners/overview"
    ]
    return [
        next(iter(block.values()))
        for section in only["sections"]
        for block in section["blocks"]
    ]


def test_the_data_blocks_take_title_and_about_and_no_other_kind_does() -> None:
    kinds = {
        "kpi_tiles",
        "trend",
        "table",
        "pivot",
        "map",
        "waterfall",
        "bridge",
        "drivers",
        "statement",
        "profit_and_loss",
        "metric_card",
        "custom",
    }
    assert data_blocks() == kinds
    for kind, schema in block_catalog().items():
        assert ("title" in schema["properties"]) == (kind in kinds), kind
        assert schema["additionalProperties"] is False, kind


@pytest.mark.parametrize(
    "keys",
    [
        {"about": []},
        {"about": [{}]},
        {"about": [{"question": "No question mark"}]},
        {"about": [{"question": "x" * 200 + "?"}]},
        {"about": [{"question": "Two\nlines?"}]},
        {"about": [{"question": " Space first?"}]},
        {"about": [ASKS] * 6},
        {"about": [{**ASKS, "Decision": "x"}]},
        {"about": [{**ASKS, "decision": "x" * 501}]},
        {"title": ""},
        {"title": "x" * 33},
        {"title": "Two\nlines"},
    ],
)
def test_the_schema_refuses_what_the_keys_do_not_allow(
    page_project: Path, keys: dict[str, Any]
) -> None:
    page(page_project, table(**keys))
    with pytest.raises(ProjectError, match=r"pages/partners/overview\.yml"):
        load_pages(page_project)
    # check_pages reports it on its line; this rule adds nothing and does not stop.
    assert findings(page_project) == []


def test_the_schema_takes_five_questions_and_rows_without_one(
    page_project: Path,
) -> None:
    rows = [{"question": "x" * 199 + "?"}] + [ASKS] * 4 + [{"decision": "Who."}]
    page(page_project, table(about=rows, title="x" * 32))
    load_pages(page_project)


@pytest.mark.parametrize("kind", ["notice", "records", "prose", "metric_list"])
def test_the_other_blocks_refuse_both_keys(page_project: Path, kind: str) -> None:
    inputs = block_catalog()[kind]["examples"][0]
    for keys in ({"title": "A name"}, {"about": [ASKS]}):
        page(page_project, {kind: {**inputs, **keys}})
        with pytest.raises(ProjectError, match="unknown key"):
            load_pages(page_project)


def test_blocks_without_questions_warn_once_a_page_and_name_each(
    page_project: Path,
) -> None:
    page(page_project, tiles(), table(title="By country"), {"naming": {}})
    [problem] = findings(page_project)
    assert (problem.code, problem.severity) == ("pages.block_about_missing", "warning")
    assert problem.value == [
        "kpi_tiles at sections[0].blocks[0]: question",
        'table "By country" at sections[1].blocks[0]: question',
    ]
    assert "pages/partners/overview.yml" in problem.suggestion
    page(page_project, tiles(about=[ASKS]), table(about=[{"question": "Where?"}]))
    assert findings(page_project) == []


def test_a_sub_page_owes_its_own_and_a_guide_owes_nothing(page_project: Path) -> None:
    page(page_project, tiles(about=[ASKS]), subpages=["managers"])
    page(page_project, tiles(), path="partners/overview/managers")
    write(
        page_project,
        [{"blocks": [tiles(), table(about=[ASKS])]}],
        path="guides/start",
        kind="guide",
    )
    [problem] = findings(page_project)
    assert problem.path.name == "managers.yml"
    assert block_scores(page_project) == {
        "page:partners/overview": 1,
        "page:partners/overview/managers": 0,
    }


def test_decision_and_action_are_written_freely_and_asked_only_when_listed(
    page_project: Path,
) -> None:
    page(page_project, tiles(about=[ASKS, {"decision": "Who."}]), table(about=[ASKS]))
    assert [p.code for p in findings(page_project)] == ["pages.block_question_repeated"]
    template(page_project, sections=[{"name": "Decision"}])
    page(
        page_project,
        tiles(about=[ASKS, {"decision": "Who."}]),
        table(about=[{"question": "Where?"}]),
    )
    [problem] = findings(page_project)
    assert problem.value == ["table at sections[1].blocks[0]: decision"]


def test_applies_to_a_block_kind_and_a_required_section_refuses(
    page_project: Path,
) -> None:
    template(
        page_project,
        sections=[
            {"name": "Target", "applies_to": "block:kpi_tiles"},
            {"name": "Data owner", "required": True, "applies_to": ["block:table"]},
        ],
    )
    page(page_project, tiles(about=[ASKS]), table(about=[{"question": "Where?"}]))
    assert [(p.severity, p.value) for p in findings(page_project)] == [
        ("error", ["table at sections[1].blocks[0]: data_owner"]),
        ("warning", ["kpi_tiles at sections[0].blocks[0]: target"]),
    ]
    page(
        page_project,
        tiles(about=[ASKS, {"target": "Growth"}]),
        table(about=[{"question": "Where?", "data_owner": "Operations"}]),
    )
    assert findings(page_project) == []
    # A kind names the contract: a drawing of a table owes what a table owes.
    (page_project / "blocks").mkdir(exist_ok=True)
    (page_project / "blocks/mine.js").write_text("mb.onData(() => {});\n")
    page(page_project, table(about=[ASKS], draw="mine"))
    [problem] = findings(page_project)
    assert problem.value == ["table at sections[0].blocks[0]: data_owner"]


def test_applies_to_a_kind_no_block_has_is_refused(page_project: Path) -> None:
    """It would apply nowhere, so a required section would ask nothing."""
    template(
        page_project,
        sections=[
            {"name": "Data owner", "required": True, "applies_to": "block:tables"}
        ],
    )
    with pytest.raises(RefusalError) as refused:
        load_conventions(page_project)
    [refusal] = refused.value.refusals
    assert refusal.value == "block:tables"
    assert refusal.suggestion == "Use block:table."


def test_off_ends_the_request_and_keeps_the_key(page_project: Path) -> None:
    template(page_project, off=["Question"])
    page(page_project, tiles(), table(about=[ASKS]))
    assert findings(page_project) == []
    assert block_scores(page_project) == {}
    template(page_project, off=["Question"], sections=[{"name": "Known gaps"}])
    [problem] = findings(page_project)
    assert problem.value == [
        "kpi_tiles at sections[0].blocks[0]: known_gaps",
        "table at sections[1].blocks[0]: known_gaps",
    ]


def test_a_key_no_section_has_is_refused_with_the_nearest(page_project: Path) -> None:
    page(page_project, tiles(about=[{**ASKS, "descision": "x"}]))
    [problem] = findings(page_project)
    assert (problem.code, problem.severity) == ("pages.about_unknown_section", "error")
    assert problem.suggestion.startswith("Use decision")
    assert problem.line > 1
    # A project's section where it does not apply is no section of that block.
    template(page_project, sections=[{"name": "Target", "applies_to": "block:trend"}])
    page(page_project, tiles(about=[{**ASKS, "target": "x"}]))
    assert [p.code for p in findings(page_project)] == ["pages.about_unknown_section"]


def test_a_projects_own_section_is_answered_once_a_block(page_project: Path) -> None:
    template(page_project, sections=[{"name": "Known gaps"}])
    gap = {"known_gaps": "None."}
    page(page_project, tiles(about=[{**ASKS, **gap}, gap]))
    assert [p.code for p in findings(page_project)] == ["pages.about_repeated"]


def test_a_question_two_blocks_hold_is_named_across_pages(page_project: Path) -> None:
    page(page_project, tiles(about=[ASKS, ASKS]))
    assert findings(page_project) == []
    page(
        page_project,
        table(title="By country", about=[{"question": "which partners, do we have?"}]),
        path="partners/where",
    )
    [problem] = findings(page_project)
    assert (problem.code, problem.severity) == (
        "pages.block_question_repeated",
        "warning",
    )
    assert problem.path.name == "where.yml"
    assert 'table "By country" at sections[0].blocks[0]' in problem.rule
    assert "kpi_tiles at sections[0].blocks[0] in pages/partners/overview.yml" in (
        problem.rule
    )


def test_titles_are_told_apart_and_asked_for_where_a_section_holds_several(
    page_project: Path,
) -> None:
    write(
        page_project,
        [
            {
                "title": "Partners",
                "blocks": [
                    tiles(title="Partners", about=[ASKS]),
                    table(about=[{"question": "Where?"}]),
                ],
            }
        ],
    )
    [problem] = findings(page_project)
    assert (problem.code, problem.severity) == (
        "pages.block_title_missing",
        "warning",
    )
    assert problem.value == ['table "Partners" at sections[0].blocks[1]']
    page(
        page_project,
        tiles(title="Partners", about=[ASKS]),
        table(title="Partners", about=[{"question": "Where?"}]),
    )
    assert found(page_project) == [("pages.block_title_repeated", "warning")]


def test_tiles_that_share_a_row_need_no_title_of_their_own(
    page_project: Path,
) -> None:
    """A title would start a row of its own, so the section's title names them."""
    rows = [tiles(about=[ASKS]), tiles(about=[{"question": "How many?"}])]
    section = {"title": "Partners", "blocks": rows}
    write(page_project, [section])
    assert findings(page_project) == []
    section["blocks"] = [*rows, table(about=[{"question": "Where?"}])]
    write(page_project, [section])
    [problem] = findings(page_project)
    assert problem.value == ['table "Partners" at sections[0].blocks[2]']
    # A title of its own starts a row, so each row is then named.
    section["blocks"] = [
        rows[0],
        tiles(title="Again", about=rows[1]["kpi_tiles"]["about"]),
    ]
    write(page_project, [section])
    [problem] = findings(page_project)
    assert problem.value == ['kpi_tiles "Partners" at sections[0].blocks[0]']


def test_a_project_without_the_keys_only_warns_and_keeps_its_catalog(
    page_project: Path,
) -> None:
    write(page_project, [{"blocks": [tiles(), table()]}])
    assert page_findings(page_project) == []
    assert {p.severity for p in findings(page_project)} == {"warning"}
    for block in served(page_project):
        assert not {"about", "title"} & block.keys()


def test_the_catalog_serves_the_rows_and_resolves_nothing_in_them(
    page_project: Path,
) -> None:
    # Words that look like references, under section names that are block keys.
    template(
        page_project,
        sections=[{"name": "Metric"}, {"name": "Text"}, {"name": "Hint"}],
    )
    rows = [
        {"hint": "Ask.", "question": "How is [[number_of_partners]] doing?"},
        {"metric": "no_such_metric", "text": "[[number_of_partners]] by month"},
    ]
    write(page_project, [{"blocks": [tiles(about=rows), table(about=rows)]}])
    assert page_findings(page_project) == []
    for block in served(page_project):
        assert block["about"] == [
            [
                {
                    "section": "question",
                    "name": "Question",
                    "origin": "core",
                    "text": "How is [[number_of_partners]] doing?",
                },
                {
                    "section": "hint",
                    "name": "Hint",
                    "origin": "project",
                    "text": "Ask.",
                },
            ],
            [
                {
                    "section": "metric",
                    "name": "Metric",
                    "origin": "project",
                    "text": "no_such_metric",
                },
                {
                    "section": "text",
                    "name": "Text",
                    "origin": "project",
                    "text": "[[number_of_partners]] by month",
                },
            ],
        ]


def test_quality_scores_the_share_of_blocks_and_names_no_title(
    page_project: Path,
) -> None:
    page(
        page_project,
        tiles(about=[ASKS]),
        table(title="Margin by store"),
        about=[{**ASKS, "decision": "Who.", "action": "Call."}],
    )
    document = quality_document(page_project, count_blocks=True)
    [resource] = [r for r in document["resources"] if r["kind"] == "page"]
    checks = {c["check"]: c for c in resource["checks"]}
    assert [c["points"] for c in resource["checks"]] == [25, 25, 25, 25]
    assert checks["block_about"]["earned"] == 0.5
    assert checks["block_about"]["detail"] == (
        "1 of 2 blocks lack a section: sections[1].blocks[0] (table): question"
    )
    [gap] = [
        g
        for g in gaps(document, resource_scores(document))
        if g["resource"]["kind"] == "page"
    ]
    assert gap["checks"][0]["suggestion"].endswith("in pages/partners/overview.yml")
    assert "under about: on each block" in gap["checks"][0]["suggestion"]


def test_the_written_document_counts_no_blocks(page_project: Path) -> None:
    """The api serves it to everyone who may open a page, so a count over blocks
    would tell of one they may not see. A sub page stays unscored, as it was."""
    page(page_project, tiles(about=[ASKS]), subpages=["managers"])
    page(page_project, tiles(), path="partners/overview/managers")
    written = quality_json(page_project)
    assert "block_about" not in written
    assert "blocks lack" not in written
    assert [
        r["name"] for r in json.loads(written)["resources"] if r["kind"] == "page"
    ] == ["partners/overview"]


def test_a_page_of_many_blocks_has_a_short_detail(page_project: Path) -> None:
    write(page_project, [{"blocks": [tiles() for _ in range(40)]}])
    document = quality_document(page_project, count_blocks=True)
    [detail] = [
        c["detail"]
        for r in document["resources"]
        if r["kind"] == "page"
        for c in r["checks"]
        if c["check"] == "block_about"
    ]
    assert detail.startswith("40 of 40 blocks lack a section: sections[0].blocks[0] ")
    assert detail.endswith("; and 35 more")
    assert len(detail) <= 500


def test_show_lists_the_sections_of_all_six_types(page_project: Path) -> None:
    template(page_project, sections=[{"name": "Data owner", "required": True}])
    result = CliRunner().invoke(app, ["conventions", "show", "--json"])
    assert result.exit_code == 0, result.output
    shown = json.loads(result.output)["documentation"]
    assert list(shown) == ["metric", "dataset", "model", "source", "page", "block"]
    assert [
        (s["id"], s["origin"], s["asked"], s["required"]) for s in shown["block"]
    ] == [
        ("question", "core", True, False),
        ("decision", "core", False, False),
        ("action", "core", False, False),
        ("data_owner", "project", True, True),
    ]


def test_the_agent_guidance_holds_the_block_sections_a_project_sets(
    page_project: Path,
) -> None:
    (page_project / "conventions.yml").write_text("format: 1\n")
    loaded = load_conventions(page_project)
    assert loaded is not None
    assert "## Block documentation" not in render(loaded)
    template(
        page_project,
        sections=[{"name": "Known gaps", "applies_to": "block:table"}],
    )
    loaded = load_conventions(page_project)
    assert loaded is not None
    text = render(loaded)
    assert "## Block documentation" in text
    assert '"id": "known_gaps"' in text
    assert '"block:table"' in text


MANAGER = {"split": "partners.account_manager"}
SPLIT = {
    "rows": ["partners.country", "partners.account_manager"],
    "dataset": "sales",
    "columns": ["number_of_partners"],
}
OPENS = {
    "question": "Who manages our partners?",
    "opens": {"split": "partners.account_manager"},
}


@pytest.mark.parametrize(
    "row",
    [
        {"opens": MANAGER, "decision": "Where to go next."},
        {**ASKS, "opens": {}},
        {**ASKS, "opens": {"split": ""}},
        {**ASKS, "opens": {**MANAGER, "period": "last_7_days"}},
        {**ASKS, "opens": "partners.account_manager"},
    ],
)
def test_the_schema_holds_opens_to_a_split_beside_a_question(
    page_project: Path, row: dict[str, Any]
) -> None:
    page(page_project, {"table": {**SPLIT, "about": [row]}})
    with pytest.raises(ProjectError):
        load_pages(page_project)


@pytest.mark.parametrize(
    "block",
    [
        {"table": {**SPLIT, "about": [{**ASKS, "opens": {"split": "partners.name"}}]}},
        table(about=[{**ASKS, "opens": {"split": "partners.country"}}]),
        tiles(about=[{**ASKS, "opens": {"split": "partners.country"}}]),
    ],
)
def test_opens_names_a_split_the_table_offers(
    page_project: Path, block: dict[str, Any]
) -> None:
    page(page_project, block)
    [problem] = findings(page_project)
    assert (problem.code, problem.severity) == (
        "pages.about_opens_not_offered",
        "error",
    )


def test_opens_is_served_with_its_question_and_keeps_the_block_answered(
    page_project: Path,
) -> None:
    page(
        page_project,
        {"table": {**SPLIT, "about": [{**OPENS, "decision": "Where to go next."}]}},
    )
    assert findings(page_project) == []
    [loaded] = load_pages(page_project)
    [section] = compiled_sections(loaded, Documentation().template("block"))
    [[question, decision]] = section["blocks"][0]["table"]["about"]
    assert question["opens"] == {"split": "partners.account_manager"}
    assert "opens" not in decision


def test_no_project_section_takes_the_name_opens(page_project: Path) -> None:
    template(page_project, sections=[{"name": "Opens"}])
    with pytest.raises(RefusalError):
        load_conventions(page_project)


def test_a_project_or_one_page_may_write_no_titles(page_project: Path) -> None:
    """A title is the author's choice; the warning is a rule that can be off."""
    pair = [
        tiles(about=[ASKS]),
        table(about=[{"question": "Where?"}]),
    ]
    write(page_project, [{"title": "Partners", "blocks": pair}])

    def checked(conventions: str) -> list[str]:
        (page_project / "conventions.yml").write_text(f"format: 1\n{conventions}")
        loaded = load_conventions(page_project)
        assert loaded is not None
        semantic = page_project / "semantic"
        return [
            p.code
            for p in check_block_about(
                semantic,
                read_repo(semantic),
                conventions=loaded.conventions,
                exceptions=Exceptions(loaded.exceptions),
            )
        ]

    assert checked("") == ["pages.block_title_missing"]
    assert checked("off: [pages.block_title_missing]\n") == []
    waived = (
        "exceptions:\n- rule: pages.block_title_missing\n"
        "  path: pages/{}.yml\n  reason: Titles would repeat the section\n"
    )
    assert checked(waived.format("partners/overview")) == []
    assert checked(waived.format("partners/other")) == ["pages.block_title_missing"]
