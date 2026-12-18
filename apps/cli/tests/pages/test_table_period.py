"""A table whose rows ignore the page's period says so, and mb check names it."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.page_catalog import page_catalog_json
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

NO_METRIC: dict[str, object] = {
    "rows": "partners.partner",
    "dataset": "sales",
    "columns": ["country"],
}
# Its column follows the period on the profit dataset's date; its rows do not.
HALF: dict[str, object] = {**NO_METRIC, "columns": ["country", "net_profit"]}
DATED: dict[str, object] = {**NO_METRIC, "columns": ["number_of_partners"]}


@pytest.fixture
def dated_project(page_project: Path) -> Path:
    (page_project / "semantic/models/profit.aml").write_text(
        "Dataset profit { models: [partners] metric net_profit { type: 'number' } }"
    )
    (page_project / "semantic/metric_values.yml").write_text(
        yaml.safe_dump(
            {
                "datasets": {
                    "sales": {"date": "partners.joined_date"},
                    "profit": {"date": "partners.joined_date"},
                }
            }
        )
    )
    shell = yaml.safe_load((page_project / "shell.yml").read_text())
    named = [f for f in shell.get("filters", []) if f["name"] != "compare"]
    shell["filters"] = [*named, {"name": "compare", "kind": "compare"}]
    (page_project / "shell.yml").write_text(yaml.safe_dump(shell, sort_keys=False))
    return page_project


def write(
    root: Path,
    *blocks: dict[str, object],
    filters: tuple[str, ...] = ("period", "compare"),
) -> None:
    (root / "pages/partners/overview.yml").write_text(
        yaml.safe_dump(
            {
                "page": "Partners overview",
                "filters": list(filters),
                "sections": [{"blocks": list(blocks)}],
            }
        )
    )


def period_findings(root: Path) -> list[Problem]:
    found = check_pages(root / "semantic", read_repo(root / "semantic"))
    return [p for p in found if p.code == "pages.table_period"]


def built(root: Path) -> dict[str, Any]:
    pages = json.loads(page_catalog_json(root))["pages"]
    page: dict[str, Any] = next(p for p in pages if p["path"] == "partners/overview")
    return page


def tables(page: dict[str, Any]) -> list[str | None]:
    return [
        block["table"].get("dates")
        for section in page["sections"]
        for block in section["blocks"]
        if "table" in block
    ]


def test_a_table_the_period_cannot_narrow_is_named_with_what_to_add(
    dated_project: Path,
) -> None:
    for table in (NO_METRIC, HALF):
        write(dated_project, {"table": table})
        [problem] = period_findings(dated_project)
        assert problem.severity == "warning"
        assert problem.field.endswith(".table")
        assert problem.value == "sales"
        for words in ("number_of_partners", "filters", "period: false"):
            assert words in problem.suggestion
    write(dated_project, {"table": DATED})
    assert period_findings(dated_project) == []


def test_no_warning_where_the_page_offers_no_period_or_the_author_means_it(
    dated_project: Path,
) -> None:
    write(dated_project, {"table": NO_METRIC}, filters=())
    assert period_findings(dated_project) == []
    assert tables(built(dated_project)) == [None]
    write(dated_project, {"table": {**NO_METRIC, "period": False}})
    assert period_findings(dated_project) == []
    # It silences the warning, never the words a reader needs.
    assert tables(built(dated_project)) == ["all"]


@pytest.mark.parametrize("table", [NO_METRIC, HALF, DATED])
def test_period_false_reads_the_whole_table_without_a_period(
    dated_project: Path, table: dict[str, object]
) -> None:
    own = {"table": {**table, "period": False}}
    write(dated_project, own, {"table": DATED})
    assert period_findings(dated_project) == []
    page = built(dated_project)
    assert tables(page) == ["all", None]
    assert page["filters"] == ["period", "compare"]
    read = page["sections"][0]["blocks"][0]["table"]
    assert read["period"] is False
    assert not any("follows_period" in c for c in read["columns"] if "metric" in c)
    # Alone on its page, nothing is left for the period to change.
    write(dated_project, own)
    assert built(dated_project)["filters"] == []
    # A page without a period filter still hands the choice to the reads.
    write(dated_project, own, filters=())
    page = built(dated_project)
    assert tables(page) == [None]
    assert page["sections"][0]["blocks"][0]["table"]["period"] is False


def test_a_drawn_table_without_a_period_leaves_the_filter_to_other_blocks(
    dated_project: Path,
) -> None:
    (dated_project / "blocks").mkdir(exist_ok=True)
    (dated_project / "blocks/own.js").write_text("Anfra.block;\n")
    own = {"table": {**DATED, "draw": "own", "period": False}}
    write(dated_project, own)
    assert built(dated_project)["filters"] == []
    write(dated_project, own, {"table": DATED})
    assert built(dated_project)["filters"] == ["period", "compare"]


def test_a_table_without_a_period_or_a_metric_names_its_dataset(
    dated_project: Path,
) -> None:
    table = {"rows": "partners.partner", "columns": ["country"], "period": False}
    write(dated_project, {"table": table}, filters=())
    [problem] = period_findings(dated_project)
    assert problem.severity == "warning"
    assert problem.field.endswith(".table.period")
    assert problem.suggestion == "Set dataset to one of profit, sales"
    listed = {"rows": ["partners.partner", "partners.country"], "period": False}
    write(dated_project, {"table": listed}, filters=())
    assert {p.severity for p in period_findings(dated_project)} == {"warning"}
    write(dated_project, {"table": {**table, "dataset": "sales"}}, filters=())
    assert period_findings(dated_project) == []
    (dated_project / "semantic/models/profit.aml").unlink()
    write(dated_project, {"table": table}, filters=())
    assert period_findings(dated_project) == []
    [block] = built(dated_project)["sections"][0]["blocks"]
    assert block["table"]["dataset"] == "sales"


@pytest.mark.parametrize("filters", [(), ("period", "compare")])
def test_a_change_on_a_table_without_a_period_is_refused(
    dated_project: Path, filters: tuple[str, ...]
) -> None:
    column = {"metric": "number_of_partners", "change": "percent"}
    table = {**DATED, "columns": [column]}

    def changes() -> list[Problem]:
        found = check_pages(
            dated_project / "semantic", read_repo(dated_project / "semantic")
        )
        return [p for p in found if p.code == "pages.table_change"]

    write(dated_project, {"table": table}, filters=filters)
    assert changes() == []
    write(dated_project, {"table": {**table, "period": False}}, filters=filters)
    [problem] = changes()
    assert problem.severity == "error"
    assert problem.field.endswith(".table.columns.0.change")
    assert problem.suggestion == "Remove change, or remove period: false"


def test_the_page_offers_the_period_only_where_a_block_follows_it(
    dated_project: Path,
) -> None:
    write(dated_project, {"table": NO_METRIC})
    assert built(dated_project)["filters"] == []
    (dated_project / "blocks").mkdir(exist_ok=True)
    (dated_project / "blocks/own.js").write_text("Anfra.block;\n")
    write(dated_project, {"table": {**NO_METRIC, "draw": "own"}})
    assert built(dated_project)["filters"] == ["period", "compare"]
    (dated_project / "blocks/own.js").unlink()
    tile = {"kpi_tiles": {"metrics": ["number_of_partners"]}}
    for others, marks in (
        ((tile,), ["all"]),
        (({"areas": {}},), ["all"]),
        (({"table": DATED},), ["all", None]),
        (({"table": HALF},), ["all", "rows"]),
    ):
        write(dated_project, {"table": NO_METRIC}, *others)
        page = built(dated_project)
        assert page["filters"] == ["period", "compare"]
        assert tables(page) == marks


def test_a_drawing_with_its_own_days_leaves_the_period_to_the_other_blocks(
    dated_project: Path,
) -> None:
    (dated_project / "blocks").mkdir(exist_ok=True)
    (dated_project / "blocks/own.js").write_text("Anfra.block;\n")
    follows = {"custom": {"script": "own", "datasets": ["sales"]}}
    own = {"custom": {**follows["custom"], "period": False}}
    write(dated_project, own, {"table": NO_METRIC})
    page = built(dated_project)
    assert page["filters"] == []
    assert page["sections"][0]["blocks"][0]["custom"]["dates"] == "own"
    for other in (follows, {"table": DATED}):
        write(dated_project, own, other)
        page = built(dated_project)
        assert page["filters"] == ["period", "compare"]
        assert "dates" not in page["sections"][0]["blocks"][0]["custom"]


@pytest.mark.parametrize(
    ("name", "inputs"),
    [
        ("prose", {"text": "A paragraph."}),
        ("glossary", {}),
        ("naming", {}),
        ("records", {"type": "partner_note"}),
    ],
)
def test_drawn_blocks_keep_the_period_that_the_script_receives(
    dated_project: Path, name: str, inputs: dict[str, str]
) -> None:
    write(dated_project, {"table": NO_METRIC}, {name: inputs})
    assert built(dated_project)["filters"] == []

    (dated_project / "blocks").mkdir(exist_ok=True)
    (dated_project / "blocks/own.js").write_text("Anfra.block;\n")
    write(dated_project, {"table": NO_METRIC}, {name: {**inputs, "draw": "own"}})
    assert built(dated_project)["filters"] == ["period", "compare"]
