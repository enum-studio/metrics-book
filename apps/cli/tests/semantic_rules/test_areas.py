from pathlib import Path

import pytest
import testkit

from metrics_book.checks.project_files import project_of
from metrics_book.checks.semantic import is_semantic_input
from metrics_book.project import ProjectError, load_project
from metrics_book.semantic_rules.__main__ import run_rules
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.areas import check_areas

from .test_reading_metadata import findings


def test_area_schema_and_references(tmp_path: Path) -> None:
    findings(tmp_path, tags="@tag('importance:high') ")
    root = tmp_path / "semantic"
    (root / "areas").mkdir()
    area = root / "areas/sales.yml"
    area.write_text(
        "label: Sales\nline: Trading\nquestion: How is demand?\n"
        "order: 1\nmetrics: [number_of_orders]\n"
    )
    assert not check_areas(root, read_repo(root))
    assert not [p for p in run_rules(root) if p.code.startswith("areas.")]
    area.rename(root / "areas/salez.yml")
    found = check_areas(root, read_repo(root))
    assert found[0].code == "areas.unknown_domain"
    assert found[0].suggestion == "sales"
    area = root / "areas/salez.yml"
    area.rename(root / "areas/sales.yml")
    area = root / "areas/sales.yml"
    area.write_text("label: Sales\nquestion: Demand?\nmetrics: [number_of_ordrs]\n")
    found = check_areas(root, read_repo(root))
    assert found[0].code == "areas.unknown_metric"
    assert found[0].suggestion == "number_of_orders"
    area.write_text("label: Sales\nquestion: Demand?\norder: wrong\n")
    assert check_areas(root, read_repo(root))[0].field == "order"


def test_area_metrics_belong_to_domain(tmp_path: Path) -> None:
    findings(tmp_path)
    root = tmp_path / "semantic"
    path = root / "sales.aml"
    path.write_text(path.read_text().replace("domain:sales.orders", "domain:returns"))
    (root / "areas").mkdir()
    (root / "areas/sales.yml").write_text(
        "label: Sales\nquestion: Demand?\nmetrics: [number_of_orders]\n"
    )
    assert "areas.metric_domain" in [p.code for p in check_areas(root, read_repo(root))]


def test_area_files_reach_project_loader(tmp_path: Path) -> None:
    project = testkit.project(tmp_path / "shop", "shop")
    path = project / "semantic/areas/sales.yml"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("label: Sales\nquestion: Demand?\n")
    assert is_semantic_input(path)
    assert project_of(path) == project
    load_project(project)
    path.write_text("label: Sales\n")
    with pytest.raises(ProjectError, match="question"):
        load_project(project)
