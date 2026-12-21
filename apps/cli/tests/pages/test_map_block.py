"""mb check on a map block: its fields belong to its points' model and one
dataset holds that model and every metric (pages.map_dataset)."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError
from metrics_book.project.map_places import Bounds, project_places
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


LISBON: dict[str, Any] = {
    "name": "Lisbon",
    "bounds": {"west": -9.25, "south": 38.68, "east": -9.08, "north": 38.80},
}
PORTO: dict[str, Any] = {
    "name": "Porto",
    "bounds": {"west": -8.70, "south": 41.12, "east": -8.55, "north": 41.19},
}


def test_map_places_pass_and_reach_the_catalog_and_the_job(page_project: Path) -> None:
    write_map(page_project, {**MAP, "places": [PORTO, LISBON]})
    assert findings(page_project) == []
    catalog = json.loads(page_catalog_json(page_project))
    page = next(p for p in catalog["pages"] if p["path"] == "partners/overview")
    assert page["sections"][0]["blocks"][0]["map"]["places"] == [PORTO, LISBON]
    assert project_places(page_project) == (
        Bounds(-9.25, 38.68, -9.08, 38.80),
        Bounds(-8.70, 41.12, -8.55, 41.19),
    )


def test_a_map_with_places_may_open_on_every_point(page_project: Path) -> None:
    write_map(page_project, {**MAP, "places": [LISBON], "opens": "everywhere"})
    assert findings(page_project) == []
    catalog = json.loads(page_catalog_json(page_project))
    page = next(p for p in catalog["pages"] if p["path"] == "partners/overview")
    assert page["sections"][0]["blocks"][0]["map"]["opens"] == "everywhere"


@pytest.mark.parametrize(
    "inputs", [{"opens": "everywhere"}, {"places": [LISBON], "opens": "Lisbon"}]
)
def test_opens_takes_everywhere_and_needs_places(
    page_project: Path, inputs: dict[str, object]
) -> None:
    write_map(page_project, {**MAP, **inputs})
    with pytest.raises(ProjectError, match=r"opens|places"):
        page_catalog_json(page_project)


@pytest.mark.parametrize(
    ("second", "field", "value", "suggestion"),
    [
        (LISBON, "name", "Lisbon", "Rename the place"),
        (
            {"name": "Swap", "bounds": {**LISBON["bounds"], "west": -9.0}},
            "bounds.west",
            -9.0,
            "west: -9.08, east: -9",
        ),
        (
            {"name": "Wide", "bounds": {**LISBON["bounds"], "north": 44.0}},
            "bounds.north",
            44.0,
            "one city",
        ),
        (
            {"name": "Dot", "bounds": {**LISBON["bounds"], "east": -9.249}},
            "bounds.east",
            -9.249,
            "one city",
        ),
    ],
)
def test_map_refuses_places_the_schema_cannot_judge(
    page_project: Path,
    second: dict[str, object],
    field: str,
    value: object,
    suggestion: str,
) -> None:
    write_map(page_project, {**MAP, "places": [LISBON, second]})
    load_pages(page_project)
    [problem] = findings(page_project, "pages.map_places")
    assert problem.field.endswith(f".map.places.1.{field}")
    assert problem.value == value
    assert suggestion in problem.suggestion
    with pytest.raises(ValueError, match=f"places.1.{field}"):
        project_places(page_project)
    with pytest.raises(RefusalError):
        page_catalog_json(page_project)


@pytest.mark.parametrize(
    "places",
    [
        [],
        [{"name": f"Place {n}", "bounds": LISBON["bounds"]} for n in range(31)],
        [{"name": "", "bounds": LISBON["bounds"]}],
        [{"name": "a" * 61, "bounds": LISBON["bounds"]}],
        [{"name": "Lis\x07bon", "bounds": LISBON["bounds"]}],
        [{"name": "Pole", "bounds": {**LISBON["bounds"], "north": 86}}],
        [{**LISBON, "zoom": 12}],
    ],
)
def test_the_format_refuses_places_outside_it(
    page_project: Path, places: list[dict[str, object]]
) -> None:
    write_map(page_project, {**MAP, "places": places})
    with pytest.raises(ProjectError, match="places"):
        load_pages(page_project)


def test_map_mix_splits_an_additive_first_metric_by_a_dimension_of_its_dataset(
    page_project: Path,
) -> None:
    (page_project / "semantic/models/shops.aml").write_text(
        "Model shops { dimension shop_id { type: 'text' } "
        "dimension latitude { type: 'number' } "
        "dimension longitude { type: 'number' } "
        "dimension category { type: 'text' } }\n"
        "Dataset shop_sales { models: [shops] "
        "@tag('domain:sales.shops') @tag('rollup:sum') "
        "metric shop_net_sales { type: 'number' } "
        "@tag('domain:sales.shops') @tag('rollup:ratio') "
        "metric shop_basket { type: 'number' } }"
    )
    shops: dict[str, object] = {
        "points": "shops.shop_id",
        "latitude": "shops.latitude",
        "longitude": "shops.longitude",
        "metrics": ["shop_net_sales", "shop_basket"],
        "places": [LISBON],
        "mix": {"by": "shops.category", "label": "Sells more of"},
    }
    write_map(page_project, shops)
    load_pages(page_project)
    assert findings(page_project) == []

    write_map(page_project, {**shops, "mix": {"by": "shops.categories"}})
    [problem] = findings(page_project, "pages.unknown_dimension")
    assert problem.field.endswith(".map.mix.by")
    assert problem.suggestion == "shops.category"

    # A dimension of another dataset cannot split this one's metric.
    write_map(page_project, {**shops, "mix": {"by": "partners.country"}})
    assert findings(page_project, "pages.unknown_dimension") != []

    write_map(page_project, {**shops, "metrics": ["shop_basket", "shop_net_sales"]})
    [problem] = findings(page_project, "pages.map_mix")
    assert problem.field.endswith(".map.metrics[0]")
    assert problem.value == "shop_basket"

    # The count that says how much a point rests on is a metric of the map.
    counted = {"metric": "shop_net_sales", "label": "sales", "at_least": 30}
    write_map(page_project, {**shops, "count": counted})
    load_pages(page_project)
    assert findings(page_project) == []
    write_map(page_project, {**shops, "count": {**counted, "metric": "shop_visits"}})
    [problem] = findings(page_project, "pages.map_count")
    assert problem.field.endswith(".map.count.metric")
    assert problem.suggestion == "Add shop_visits to the map's metrics"

    # The points take their mix's colour on the street map alone.
    write_map(page_project, {k: v for k, v in shops.items() if k != "places"})
    with pytest.raises(ProjectError, match="places"):
        load_pages(page_project)


def place(name: str, west: float, south: float, side: float) -> dict[str, Any]:
    bounds = {"west": west, "south": south, "east": west + side, "north": south + side}
    return {"name": name, "bounds": bounds}


def test_map_refuses_one_place_whose_tiles_pass_the_jobs_cap(
    page_project: Path,
) -> None:
    write_map(page_project, {**MAP, "places": [place("North", 10, 57.5, 5)]})
    [problem] = findings(page_project, "pages.map_places")
    assert problem.field.endswith(".map.places")
    assert problem.value == 1_254_957
    assert "at most 1000000 map tiles; these need 1254957" in problem.rule
    assert "at most 2.5 degrees" in problem.suggestion
    write_map(page_project, {**MAP, "places": [place("North", 10, 58.75, 2.5)]})
    assert findings(page_project, "pages.map_places") == []


def test_map_refuses_places_that_pass_the_cap_together(page_project: Path) -> None:
    places = [place(f"Place {n}", n * 10, 43.5, 3) for n in range(4)]
    write_map(page_project, {**MAP, "places": places})
    [problem] = findings(page_project, "pages.map_places")
    assert problem.value == 1_278_626
    assert "Name at most 3 of these places" in problem.suggestion
    write_map(page_project, {**MAP, "places": places[:3]})
    assert findings(page_project, "pages.map_places") == []


# A heat layer: customers' home areas drawn as heat under the partners' points.
AREAS = (
    "Model areas { dimension area_id { type: 'text' primary_key: true } "
    "dimension area_name { type: 'text' } "
    "dimension latitude { type: 'number' } "
    "dimension longitude { type: 'number' } }\n"
    "Dataset customers { models: [areas] "
    "@tag('domain:sales.customers') metric number_of_customers { type: 'number' } }"
)
HEAT: dict[str, object] = {
    "points": "areas.area_id",
    "latitude": "areas.latitude",
    "longitude": "areas.longitude",
    "label": "areas.area_name",
    "metric": "number_of_customers",
}


def heat_project(root: Path, extra: str = "") -> None:
    (root / "semantic/models/areas.aml").write_text(AREAS + extra)


def test_heat_from_another_dataset_passes_and_reaches_the_catalog(
    page_project: Path,
) -> None:
    heat_project(page_project)
    write_map(page_project, {**MAP, "views": ["points", "clusters"], "heat": HEAT})
    load_pages(page_project)
    assert findings(page_project) == []
    catalog = json.loads(page_catalog_json(page_project))
    page = next(p for p in catalog["pages"] if p["path"] == "partners/overview")
    inputs = page["sections"][0]["blocks"][0]["map"]
    # The points keep their own dataset; the heat names the one that holds it.
    assert inputs["dataset"] == "sales"
    assert inputs["heat"] == {
        **HEAT,
        "dataset": "customers",
        "metric": {"metric": "number_of_customers", "dataset": "customers"},
    }


def test_heat_without_views_passes_with_the_points_own_category(
    page_project: Path,
) -> None:
    """The heat with the points over it is the whole map: no view to pick, and
    the points keep their label and category."""
    heat_project(page_project)
    write_map(page_project, {**MAP, "category": "partners.country", "heat": HEAT})
    assert findings(page_project) == []


@pytest.mark.parametrize(
    ("key", "value", "code", "suggestion"),
    [
        ("latitude", "areas.latitud", "pages.unknown_dimension", "areas.latitude"),
        ("label", "areas.area", "pages.unknown_dimension", "areas.area_id"),
        ("metric", "number_of_customer", "pages.unknown_metric", "number_of_customers"),
    ],
)
def test_heat_names_dimensions_and_a_metric_the_project_has(
    page_project: Path, key: str, value: str, code: str, suggestion: str
) -> None:
    heat_project(page_project)
    write_map(page_project, {**MAP, "heat": {**HEAT, key: value}})
    [problem] = findings(page_project, code)
    assert problem.field.endswith(f".map.heat.{key}")
    assert problem.value == value
    assert problem.suggestion == suggestion
    assert findings(page_project, "pages.map_heat_dataset") == []


def test_heat_refuses_a_metric_its_places_dataset_cannot_answer(
    page_project: Path,
) -> None:
    heat_project(page_project)
    write_map(page_project, {**MAP, "heat": {**HEAT, "metric": "number_of_partners"}})
    [problem] = findings(page_project, "pages.map_heat_dataset")
    assert problem.field.endswith(".map.heat.metric")
    assert problem.value == "number_of_partners"
    assert "One dataset" in problem.rule
    assert problem.suggestion == (
        "Use a metric of customers, or add number_of_partners to one of them"
    )
    # The suggestion passes.
    write_map(page_project, {**MAP, "heat": HEAT})
    assert findings(page_project, "pages.map_heat_dataset") == []


def test_heat_refuses_fields_no_one_dataset_holds(page_project: Path) -> None:
    heat_project(page_project)
    write_map(
        page_project,
        {**MAP, "heat": {**HEAT, "latitude": "partners.latitude"}},
    )
    [problem] = findings(page_project, "pages.map_heat_dataset")
    assert problem.field.endswith(".map.heat.points")
    assert problem.value == "areas.area_id"
    assert problem.suggestion == (
        "Name the heat's fields from one dataset's models; no dataset holds "
        "areas, partners"
    )


@pytest.mark.parametrize("chosen", [None, "customers", "people", "sales"])
def test_heat_names_its_dataset_when_several_hold_it(
    page_project: Path, chosen: str | None
) -> None:
    heat_project(
        page_project,
        "\nDataset people { models: [areas] "
        "metric number_of_customers { type: 'number' } }",
    )
    heat: dict[str, object] = dict(HEAT)
    if chosen is not None:
        heat["dataset"] = chosen
    write_map(page_project, {**MAP, "heat": heat})
    problems = findings(page_project, "pages.map_heat_dataset")
    if chosen in ("customers", "people"):
        assert problems == []
        return
    [problem] = problems
    assert problem.field.endswith(".map.heat.dataset")
    assert problem.value == (chosen or "customers, people")
    assert problem.suggestion == "Set dataset to customers or people"


def test_catalog_refuses_a_heat_no_one_dataset_answers(page_project: Path) -> None:
    heat_project(page_project)
    write_map(page_project, {**MAP, "heat": {**HEAT, "metric": "number_of_partners"}})
    with pytest.raises(RefusalError) as refused:
        page_catalog_json(page_project)
    assert [r.code for r in refused.value.refusals] == ["pages.map_heat_dataset"]


@pytest.mark.parametrize(
    ("extra", "field", "suggestion"),
    [
        (
            {"views": ["points", "heatmap"]},
            ".map.views.1",
            "Remove heatmap from views",
        ),
        (
            {"views": ["heatmap"]},
            ".map.views.0",
            "Remove heatmap from views, or leave views out",
        ),
        (
            {"draw": "step_chart"},
            ".map.heat",
            "Remove heat, or remove draw to show the heat under the points",
        ),
    ],
)
def test_heat_refuses_a_heatmap_of_the_points_and_a_drawn_map(
    page_project: Path, extra: dict[str, object], field: str, suggestion: str
) -> None:
    heat_project(page_project)
    write_map(page_project, {**MAP, **extra, "heat": HEAT})
    [problem] = findings(page_project, "pages.map_heat_views")
    assert problem.field.endswith(field)
    assert problem.suggestion == suggestion


def test_heat_is_optional_and_strict(page_project: Path) -> None:
    heat_project(page_project)
    write_map(page_project, {**MAP, "heat": {**HEAT, "weight": "x"}})
    with pytest.raises(ProjectError):
        load_pages(page_project)
    write_map(page_project, {**MAP, "heat": {"points": "areas.area_id"}})
    with pytest.raises(ProjectError):
        load_pages(page_project)
