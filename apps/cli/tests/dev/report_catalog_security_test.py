import json
from pathlib import Path

import testkit
from testkit.reports import install_reports

from metrics_book import guide_tree
from metrics_book.page_catalog import page_catalog_json
from metrics_book.report_catalog import report_catalog_json


def test_report_audiences_survive_the_catalog_snapshot(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "shop", template="ecommerce")
    install_reports(root)

    reports = json.loads(report_catalog_json(root))["reports"]

    assert len(reports) == 8
    assert all(report["audience"] == ["viewer"] for report in reports)


def test_example_catalog_serves_native_pages() -> None:
    root = Path(__file__).resolve().parents[4] / "examples/ecommerce"

    reports = json.loads(report_catalog_json(root))["reports"]
    pages = json.loads(page_catalog_json(root))["pages"]

    assert reports == []
    # The project's own pages, then the core's guides, which come from the wheel.
    # Sorted lists, not sets: a page listed twice fails.
    assert sorted(page["path"] for page in pages) == sorted(
        [
            *(
                path.relative_to(root / "pages").with_suffix("").as_posix()
                for path in (root / "pages").rglob("*.yml")
            ),
            *(guide.path for guide in guide_tree.core_guides()),
        ]
    )
    core = [page for page in pages if page["path"].startswith("help/")]
    assert len(core) == len(guide_tree.core_guides()) > 0
    assert all(page["kind"] == "guide" for page in core)
    assert all(page["audience"] == "everyone" for page in core)
    overview = next(page for page in pages if page["path"] == "management/overview")
    assert overview["audience"] == "everyone"
    assert {"dataset": "ecommerce_sales", "metric": "total_net_sales_excl_vat"} in (
        overview["sections"][0]["blocks"][0]["kpi_tiles"]["metrics"]
    )
