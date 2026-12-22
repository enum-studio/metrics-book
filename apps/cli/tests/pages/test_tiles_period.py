"""kpi_tiles with period: false read every date; no sparkline beside it (#917)."""

from pathlib import Path

import yaml

from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem


def problems(root: Path, tiles: dict[str, object]) -> list[Problem]:
    (root / "pages/partners/overview.yml").write_text(
        yaml.safe_dump(
            {
                "page": "Partners overview",
                "filters": ["period"],
                "sections": [{"blocks": [{"kpi_tiles": tiles}]}],
            }
        )
    )
    return check_pages(root / "semantic", read_repo(root / "semantic"))


def test_tiles_without_the_period_pass(page_project: Path) -> None:
    found = problems(page_project, {"metrics": ["number_of_partners"], "period": False})
    assert found == []


def test_a_sparkline_beside_period_false_is_refused(page_project: Path) -> None:
    found = problems(
        page_project,
        {"metrics": ["number_of_partners"], "period": False, "sparkline": True},
    )
    [problem] = [p for p in found if p.code == "pages.tiles_period"]
    assert problem.field.endswith("kpi_tiles.sparkline")
    assert problem.suggestion == "Remove sparkline, or remove period: false"
