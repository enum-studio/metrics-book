"""A column opens the page of what a row names, by the rules of a row's link."""

from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.output import codes
from metrics_book.project import ProjectError
from metrics_book.project.pages import load_pages
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages, table_fields

LINK = {"dimension": "partners.country", "link": "partners/[partner]"}


def write(project: Path, column: dict[str, Any], **table: Any) -> None:
    table = {"rows": "partners.country", "columns": [column], **table}
    (project / "pages/partners/overview.yml").write_text(
        yaml.safe_dump(
            {"page": "Partners", "sections": [{"blocks": [{"table": table}]}]}
        )
    )


def refused(project: Path) -> list[tuple[str, str]]:
    found = check_pages(project / "semantic", read_repo(project / "semantic"))
    return [(p.code, p.field) for p in found if ".columns." in p.field]


@pytest.mark.parametrize(
    ("column", "keys", "code"),
    [
        ({**LINK, "key": "partners.partner"}, {}, None),
        ({"dimension": "partners.partner", "link": LINK["link"]}, {}, None),
        ({**LINK, "key": "partner"}, {}, None),
        (LINK, {}, codes.PAGES_LINK_PARAMETER),
        ({**LINK, "key": "partners.partner_id"}, {}, codes.PAGES_LINK_PARAMETER),
        (
            {**LINK, "key": "partners.partner_id"},
            {"partners.partner_id": "partner"},
            None,
        ),
        ({**LINK, "key": "partners.nothing"}, {}, codes.PAGES_UNKNOWN_DIMENSION),
        ({**LINK, "link": "partners/nowhere"}, {}, codes.PAGES_UNKNOWN_PAGE),
        ({**LINK, "link": "partners/overview"}, {}, codes.PAGES_LINK_PARAMETER),
    ],
)
def test_a_column_opens_a_page_by_its_key(
    page_project: Path, column: dict[str, Any], keys: dict[str, str], code: str | None
) -> None:
    (page_project / "semantic/metric_values.yml").write_text(
        yaml.safe_dump({"entity_keys": keys})
    )
    write(page_project, column)
    found = [each for each, _ in refused(page_project)]
    assert (code in found) if code else found == []


def test_a_hidden_key_is_refused(page_project: Path) -> None:
    model = page_project / "semantic/models/partners.aml"
    shown = "dimension partner { type: 'text' }"
    assert shown in model.read_text()
    model.write_text(
        model.read_text().replace(
            shown, "dimension partner { type: 'text' hidden: true }"
        )
    )
    write(page_project, {**LINK, "key": "partners.partner"})
    assert codes.PAGES_HIDDEN_DIMENSION in [code for code, _ in refused(page_project)]


def test_a_drawn_table_has_no_column_link(page_project: Path) -> None:
    (page_project / "blocks").mkdir(exist_ok=True)
    (page_project / "blocks/bars.js").write_text("mb.onData(() => {});\n")
    write(page_project, {**LINK, "key": "partners.partner"}, draw="bars")
    assert codes.PAGES_LINK_DRAW in [code for code, _ in refused(page_project)]


def test_a_key_without_a_link_breaks_the_schema(page_project: Path) -> None:
    write(page_project, {"dimension": "partners.country", "key": "partners.partner"})
    with pytest.raises(ProjectError):
        load_pages(page_project)


def test_the_key_counts_when_the_table_picks_its_dataset() -> None:
    table = {
        "rows": "contracts.id",
        "columns": [{**LINK, "key": "customers.customer"}],
    }
    assert table_fields(table, {}) == ["customers.customer", "partners.country"]
