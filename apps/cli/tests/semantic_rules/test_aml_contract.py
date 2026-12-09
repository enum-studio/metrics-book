from pathlib import Path

import pytest

from metrics_book.anfra_check.check import CORE_ANFRA_SETTINGS
from metrics_book.checks.findings import split_findings
from metrics_book.semantic_rules.__main__ import main
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import check_aml
from metrics_book_runner.catalog.semantic import read_semantic

from .semantic_rules_support import DATA_SOURCES, anfra_show, write_files


@pytest.mark.parametrize("direction", [", 'one_way'", ", direction: 'one_way'"])
def test_relationship_direction_reaches_catalog_input(
    tmp_path: Path, direction: str
) -> None:
    write_files(
        tmp_path / "semantic",
        {
            "join.dataset.aml": "Model orders { dimension date {} } "
            "Model dates { dimension day {} } "
            "Dataset sales { models: [orders, dates] relationships: ["
            f"relationship(orders.date > dates.day, true{direction})" + "] }"
        },
    )
    graph = read_semantic(tmp_path)
    assert (
        graph.nodes["relationship:sales/orders.date>dates.day"].attrs["direction"]
        == "one_way"
    )


def test_dollar_format_and_unusual_filename_agree_with_anfra(
    tmp_path: Path, anfra_tool: str
) -> None:
    root = write_files(
        tmp_path / "semantic",
        {
            ".anfra/config.yml": CORE_ANFRA_SETTINGS,
            ".anfra/data_sources.yml": DATA_SOURCES,
            "datasets/sneaky.aml": r"""Dataset sales { label: 'Sales'
              data_source_name: 'serve' models: [] relationships: []
          metric Bad_Name { label: 'Bad' type: 'number' format: '\$#,##0'
            definition: @aql 1 ;; } }""",
        },
    )
    shown = anfra_show(root, "sales", anfra_tool)
    metric = read_repo(root)[0].fields[0]
    assert metric.format == shown["metrics"][0]["format"] == "$#,##0"
    assert any(
        p.field == "name" and p.value == "Bad_Name"
        for p in check_aml(root, read_repo(root))
    )


@pytest.mark.parametrize(
    ("text", "form", "field"),
    [
        ("Metric shared {}", "Metric", "shared"),
        ("const detail = []", "const", "detail"),
        ("use shared { shared_metric }", "use", "shared"),
        ("PartialDataset sales {}", "PartialDataset", "sales"),
        ("Module shared {}", "Module", "shared"),
        ("Dataset sales = base.extend({})", "Dataset assignment", "sales"),
        (
            "Dataset sales { relationships: [RelationshipConfig {}] }",
            "RelationshipConfig",
            "relationships",
        ),
    ],
)
def test_unsupported_forms_have_one_actionable_refusal(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], text: str, form: str, field: str
) -> None:
    (tmp_path / "stack.yml").write_text("format: 3")
    root = write_files(tmp_path / "semantic", {"forms.aml": text})
    assert main([str(root / "forms.aml")]) == 1
    findings, rest = split_findings(capsys.readouterr().out)
    assert rest == ""
    (finding,) = findings
    assert (finding["code"], finding["field"], finding["value"]) == (
        "aml_form_unsupported",
        field,
        form,
    )
    assert "catalog" in finding["rule"] and "plain" in finding["suggestion"]
    assert finding["line"] == 1 and finding["file"] == str(root / "forms.aml")


@pytest.mark.parametrize("reverse", [False, True])
def test_active_and_inactive_relationships_accept_either_order(
    tmp_path: Path, reverse: bool
) -> None:
    active = "relationship(orders.created > dates.day, true)"
    inactive = (
        "relationship(dates.day - orders.shipped, false)"
        if reverse
        else "relationship(orders.shipped > dates.day, false)"
    )
    root = write_files(
        tmp_path,
        {
            "roles.model.aml": "Dataset sales { relationships: ["
            + active
            + ","
            + inactive
            + "] }"
        },
    )
    assert check_aml(root, read_repo(root)) == []
    (root / "roles.model.aml").write_text(
        "Dataset sales { relationships: [" + inactive + "," + active + "] }"
    )
    assert check_aml(root, read_repo(root)) == []
