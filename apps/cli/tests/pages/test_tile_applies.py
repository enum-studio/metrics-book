"""Which entities a tile applies to (docs/decisions/pages.md)."""

import json
from importlib.resources import files
from pathlib import Path
from typing import Any

import pytest
import yaml
from jsonschema import Draft202012Validator

from metrics_book.page_catalog import page_catalog_json
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

ENTITY = "pages/partners/[partner].yml"
COUNTRY = {"partners.country": ["DK", "NO"]}
AT = "sections.0.blocks.0.kpi_tiles.metrics.0.applies_when"


def write(root: Path, rule: Any, path: str = ENTITY, **more: Any) -> None:
    """A page whose first tile applies as `rule` says. `block` sets the rest of
    its block, and the other names the page's own keys."""
    block = more.pop("block", {})
    tiles = {
        "metrics": [
            {"metric": "number_of_partners", "applies_when": rule},
            "number_of_partners",
        ],
        **block,
    }
    document = {"page": "Partner", "sections": [{"blocks": [{"kpi_tiles": tiles}]}]}
    (root / path).parent.mkdir(parents=True, exist_ok=True)
    (root / path).write_text(yaml.safe_dump({**document, **more}, sort_keys=False))


def add_fields(root: Path) -> None:
    """A true or false field on the partner, a region each partner is in, and
    the visits a partner has many of."""
    models = root / "semantic/models/partners.aml"
    models.write_text(
        models.read_text().replace(
            "dimension country ",
            "dimension has_shop { type: 'truefalse' } "
            "dimension region_id { type: 'text' } dimension country ",
        )
    )
    (root / "semantic/models/more.aml").write_text(
        "Model regions { dimension region_id { type: 'text' primary_key: true } "
        "dimension region_name { type: 'text' } }\n"
        "Model visits { dimension partner_id { type: 'text' } "
        "dimension visit_kind { type: 'text' } }\n"
        "Dataset partner_regions { models: [partners, regions, visits] "
        "relationships: [relationship(partners.region_id > regions.region_id, true), "
        "relationship(visits.partner_id > partners.partner_id, true)] "
        "metric number_of_visits { type: 'number' } }"
    )


def findings(root: Path) -> list[Problem]:
    return [
        p
        for p in check_pages(root / "semantic", read_repo(root / "semantic"))
        if p.code not in ("pages.not_in_shell", "pages.figure_repeated")
    ]


def compiled(root: Path, path: str = "partners/[partner]") -> dict[str, Any]:
    catalog = json.loads(page_catalog_json(root))
    return next(p for p in catalog["pages"] if p["path"] == path)


def test_a_tile_compiles_with_its_rule_and_the_dataset_that_reads_it(
    page_project: Path,
) -> None:
    write(page_project, COUNTRY)
    assert findings(page_project) == []
    page = compiled(page_project)
    ruled, plain = page["sections"][0]["blocks"][0]["kpi_tiles"]["metrics"]
    assert ruled["applies_when"] == {
        "field": "partners.country",
        "values": ["DK", "NO"],
        "source": "sales",
    }
    assert "applies_when" not in plain
    # The rule is read with the header, so the page has one that shows no fact.
    assert page["header"] == {"dataset": "sales", "facts": []}


def test_a_page_with_a_header_reads_the_rule_with_it(page_project: Path) -> None:
    header = {"status": "partners.country", "facts": ["partners.account_manager"]}
    write(page_project, COUNTRY, header=header)
    assert findings(page_project) == []
    page = compiled(page_project)
    assert page["header"]["status"] == "partners.country"
    assert len(page["header"]["facts"]) == 1


def test_a_tab_reads_the_rule_for_its_parents_entity(page_project: Path) -> None:
    (page_project / "pages/partners").mkdir(parents=True, exist_ok=True)
    (page_project / ENTITY).write_text(
        "page: Partner\nsubpages: [notes]\nsections: []\n"
    )
    write(page_project, COUNTRY, "pages/partners/[partner]/notes.yml")
    assert findings(page_project) == []
    assert compiled(page_project, "partners/[partner]/notes")["header"] == {
        "dataset": "sales",
        "facts": [],
    }
    assert "header" not in compiled(page_project)


@pytest.mark.parametrize(
    ("path", "more", "suggestion"),
    [
        (
            "pages/partners/overview.yml",
            {},
            "Remove applies_when, or move the tile to a page named after the "
            "entity's key: [product].yml",
        ),
        (
            ENTITY,
            {"kind": "guide"},
            "Remove applies_when, or move the tile to a page named after the "
            "entity's key: [product].yml",
        ),
        (
            ENTITY,
            {"block": {"draw": "step_chart"}},
            "Remove applies_when, or remove draw",
        ),
    ],
)
def test_a_rule_stands_on_a_built_in_tile_of_an_entity_page(
    page_project: Path, path: str, more: dict[str, Any], suggestion: str
) -> None:
    write(page_project, COUNTRY, path, **more)
    assert (AT, suggestion) in [
        (problem.field, problem.suggestion)
        for problem in findings(page_project)
        if problem.code == "pages.applies_when"
    ]


@pytest.mark.parametrize(
    ("rule", "code", "field", "suggestion"),
    [
        (
            {"partners.countri": ["DK"]},
            "pages.unknown_dimension",
            ".partners.countri",
            "partners.country",
        ),
        # A partner has many visits, so no one answer.
        (
            {"visits.visit_kind": ["tour"]},
            "pages.applies_when",
            ".visits.visit_kind",
            "Name a field of partners, or of a model it reaches by a many-to-one "
            "relationship",
        ),
        # One value per partner, in a dataset the header does not read.
        (
            {"regions.region_name": ["North"]},
            "pages.applies_when",
            ".regions.region_name",
            "Name a field of partners, or set header.dataset to partner_regions",
        ),
        (
            {"partners.joined_date": ["2026-01-01"]},
            "pages.applies_when",
            ".partners.joined_date",
            "Name another field, or add a true or false field that says what the "
            "tile needs",
        ),
        (
            {"partners.has_shop": ["yes"]},
            "pages.applies_when",
            ".partners.has_shop.0",
            "Write true or false, without quotes",
        ),
        (
            {"partners.has_shop": [True, False]},
            "pages.applies_when",
            ".partners.has_shop",
            "Keep true or false, or remove applies_when",
        ),
    ],
)
def test_a_rule_names_one_field_of_the_entity(
    page_project: Path, rule: Any, code: str, field: str, suggestion: str
) -> None:
    add_fields(page_project)
    # Two datasets hold the partner; the header names the one it reads.
    write(page_project, rule, header={"dataset": "sales"})
    [problem] = findings(page_project)
    assert (problem.code, problem.field, problem.suggestion) == (
        code,
        AT + field,
        suggestion,
    )


@pytest.mark.parametrize(
    ("rule", "fits"),
    [
        ({"partners.country": ["DK"]}, True),
        ({"partners.has_shop": [True]}, True),
        ({}, False),
        ({"partners.country": []}, False),
        ({"partners.country": "DK"}, False),
        ({"country": ["DK"]}, False),
        ({"partners.country": ["DK"], "partners.account_manager": ["Kim"]}, False),
    ],
)
def test_a_rule_is_one_field_with_a_list_of_values(rule: Any, fits: bool) -> None:
    schema = json.loads(
        (files("metrics_book") / "schemas/page.schema.json").read_text()
    )
    tile = {"metric": "number_of_partners", "applies_when": rule}
    blocks = [{"kpi_tiles": {"metrics": [tile]}}]
    page = {"page": "Partner", "sections": [{"blocks": blocks}]}
    assert Draft202012Validator(schema).is_valid(page) is fits
