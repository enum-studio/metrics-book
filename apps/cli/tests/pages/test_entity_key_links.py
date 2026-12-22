"""Rows open an entity page by its key's own name, or by a declared one."""

from pathlib import Path

import pytest
import yaml

from metrics_book.output import codes
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages


@pytest.mark.parametrize(
    ("declared", "refused"),
    [
        ({}, True),
        ({"partners.partner_id": "partner"}, False),
        ({"partners.partner_id": "country"}, True),
        ({"partners.country": "partner"}, True),
    ],
)
def test_rows_under_another_name_link_once_declared(
    page_project: Path, declared: dict[str, str], refused: bool
) -> None:
    (page_project / "semantic/metric_values.yml").write_text(
        yaml.safe_dump({"entity_keys": declared})
    )
    table = {"rows": "partners.partner_id", "link": "partners/[partner]"}
    (page_project / "pages/partners/overview.yml").write_text(
        yaml.safe_dump(
            {"page": "Partners", "sections": [{"blocks": [{"table": table}]}]}
        )
    )
    found = check_pages(page_project / "semantic", read_repo(page_project / "semantic"))
    assert (codes.PAGES_LINK_PARAMETER in [p.code for p in found]) is refused
