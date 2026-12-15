"""mb check on a map block: its fields belong to its points' model and one
dataset holds that model and every metric (pages.map_dataset)."""

import json
from pathlib import Path

import pytest
import yaml

from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project.pages import load_pages
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

MAP: dict[str, object] = {
    "points": "partners.partner_id",
    "latitude": "partners.latitude",
    "longitude": "partners.longitude",
    "label": "partners.partner",
    "metrics": ["number_of_partners"],
}


def write_map(root: Path, inputs: dict[str, object]) -> None:
    (root / "pages/partners/overview.yml").write_text(
        yaml.safe_dump(
            {
                "page": "Partners overview",
                "filters": ["period"],
                "sections": [{"blocks": [{"map": inputs}]}],
            }
        )
    )


def findings(root: Path, code: str | None = None) -> list[Problem]:
    found = check_pages(root / "semantic", read_repo(root / "semantic"))
    return [p for p in found if code is None or p.code == code]


def test_map_passes_with_dimensions_of_its_points_model(page_project: Path) -> None:
    write_map(page_project, {**MAP, "category": "partners.country"})
    load_pages(page_project)
    assert findings(page_project) == []


@pytest.mark.parametrize(
    ("key", "value", "suggestion"),
    [
        ("latitude", "partners.latitud", "partners.latitude"),
        ("category", "visits.country", "partners.country"),
    ],
)
def test_map_fields_are_dimensions_of_its_points_model(
    page_project: Path, key: str, value: str, suggestion: str
) -> None:
    (page_project / "semantic/models/visits.aml").write_text(
        "Model visits { dimension country { type: 'text' } }"
    )
    write_map(page_project, {**MAP, key: value})
    [problem] = findings(page_project, "pages.unknown_dimension")
    assert problem.field.endswith(f".map.{key}")
    assert problem.value == value
    assert "points' model" in problem.rule
    assert problem.suggestion == suggestion


@pytest.mark.parametrize(
    ("image", "held"), [("photos.thumbnail", True), ("visits.picture", False)]
)
def test_map_image_is_a_dimension_of_the_maps_dataset(
    page_project: Path, image: str, held: bool
) -> None:
    (page_project / "semantic/models/photos.aml").write_text(
        "Model photos { dimension thumbnail { type: 'text' } }\n"
        "Model visits { dimension picture { type: 'text' } }\n"
        "Dataset profit { models: [partners, photos] metric number_of_photos "
        "{ type: 'number' } }"
    )
    write_map(page_project, {**MAP, "metrics": ["number_of_photos"], "image": image})
    problems = findings(page_project, "pages.unknown_dimension")
    if held:
        assert problems == []
        return
    [problem] = problems
    assert problem.field.endswith(".map.image")
    assert "map's dataset" in problem.rule


def test_map_refuses_an_unknown_metric(page_project: Path) -> None:
    write_map(page_project, {**MAP, "metrics": ["number_of_partner"]})
    [problem] = findings(page_project, "pages.unknown_metric")
    assert problem.field.endswith(".map.metrics.0")
    assert problem.suggestion == "number_of_partners"


def test_map_refuses_a_metric_no_dataset_of_its_points_holds(
    page_project: Path,
) -> None:
    (page_project / "semantic/models/site.aml").write_text(
        "Model visits { dimension id { type: 'text' primary_key: true } }\n"
        "Dataset site { models: [visits] "
        "metric number_of_store_visits { type: 'number' } }"
    )
    write_map(
        page_project,
        {**MAP, "metrics": ["number_of_partners", "number_of_store_visits"]},
    )
    [problem] = findings(page_project, "pages.map_dataset")
    assert problem.field.endswith(".map.metrics.1")
    assert problem.value == "number_of_store_visits"
    assert "One dataset" in problem.rule
    assert problem.suggestion == (
        "Use metrics from sales, or show this metric on its own map"
    )


@pytest.mark.parametrize("chosen", [None, "profit", "sales", "site"])
def test_map_names_the_dataset_its_points_share(
    page_project: Path, chosen: str | None
) -> None:
    (page_project / "semantic/models/profit.aml").write_text(
        "Dataset profit { models: [partners] metric number_of_partners "
        "{ type: 'number' } }\n"
        "Model visits { dimension id { type: 'text' primary_key: true } }\n"
        "Dataset site { models: [visits] }"
    )
    inputs: dict[str, object] = dict(MAP)
    if chosen is not None:
        inputs["dataset"] = chosen
    write_map(page_project, inputs)
    problems = findings(page_project, "pages.map_dataset")
    if chosen in ("profit", "sales"):
        assert problems == []
        return
    [problem] = problems
    assert problem.field.endswith(".map.dataset")
    assert problem.value == (chosen or "profit, sales")
    assert "dataset" in problem.rule
    assert problem.suggestion == "Set dataset to profit, sales"


def test_map_link_names_the_points_parameter(page_project: Path) -> None:
    write_map(page_project, {**MAP, "link": "partners/[partner]"})
    [problem] = findings(page_project, "pages.link_parameter")
    assert problem.field.endswith(".map.points")
    assert problem.suggestion == "partners.partner"


def test_catalog_sets_the_one_dataset_and_names_metrics_in_it(
    page_project: Path,
) -> None:
    # A second dataset holds the points' model but not the metric, so only
    # one dataset answers the map.
    (page_project / "semantic/models/profit.aml").write_text(
        "Dataset profit { models: [partners] }"
    )
    write_map(page_project, MAP)
    catalog = json.loads(page_catalog_json(page_project))
    page = next(p for p in catalog["pages"] if p["path"] == "partners/overview")
    inputs = page["sections"][0]["blocks"][0]["map"]
    assert inputs["dataset"] == "sales"
    assert inputs["metrics"] == [{"metric": "number_of_partners", "dataset": "sales"}]
    assert inputs["points"] == "partners.partner_id"


def test_catalog_refuses_a_map_no_one_dataset_answers(page_project: Path) -> None:
    (page_project / "semantic/models/site.aml").write_text(
        "Model visits { dimension id { type: 'text' primary_key: true } }\n"
        "Dataset site { models: [visits] "
        "metric number_of_store_visits { type: 'number' } }"
    )
    write_map(page_project, {**MAP, "metrics": ["number_of_store_visits"]})
    with pytest.raises(RefusalError) as refused:
        page_catalog_json(page_project)
    assert [r.code for r in refused.value.refusals] == ["pages.map_dataset"]
