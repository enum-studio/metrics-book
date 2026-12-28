import json
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest
import testkit
import yaml

from metrics_book.checks.project_files import project_of
from metrics_book.guide_tree import core_guides
from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError
from metrics_book.project.inputs import require_project_files


@pytest.fixture
def catalog_project(tmp_path: Path) -> Path:
    root = testkit.project(tmp_path / "project")
    documents = {
        "shell.yml": {
            "groups": [
                {
                    "name": "Sales",
                    "pages": [{"page": "overview", "badge": "number_of_orders"}],
                }
            ],
            "filters": [{"name": "country", "dimension": "orders.country"}],
            "csv": False,
        },
        "pages/overview.yml": {
            "page": "Orders",
            "subtitle": "Find an order.",
            "sections": [
                {
                    "blocks": [
                        {"kpi_tiles": {"metrics": ["number_of_orders"]}},
                        {
                            "table": {
                                "rows": "orders.order",
                                "columns": [
                                    "number_of_orders",
                                    {"metric": "number_of_orders", "bar": True},
                                    "country",
                                ],
                                "csv": True,
                            }
                        },
                        {"prose": {"text": "Read [[number_of_orders]]."}},
                    ]
                }
            ],
        },
        "pages/[order].yml": {"page": "Order", "exports": [], "sections": []},
        "actions/add_note.yml": {
            "label": "Add note",
            "entity": "orders.order",
            "fields": [],
            "target": {"records": "order_note"},
            "roles": ["admin"],
        },
        "records/order_note.yml": {
            "entity": "orders.order",
            "key": "orders.id",
            "fields": [],
            "edit": "own",
        },
        "connections/crm.yml": {
            "kind": "http",
            "origin": "https://crm.example.com",
            "secret_names": ["CONNECTION__CRM__TOKEN"],
            "allow": [{"operation": "note", "method": "POST", "path": "/notes"}],
        },
        "alerts/orders_up.yml": {
            "metric": "number_of_orders",
            "when": {"above": 10},
            "grain": "day",
            "severity": "info",
            "notify": ["admin"],
        },
        "semantic/areas/sales.yml": {"label": "Sales", "question": "Are we growing?"},
    }
    for relative, document in documents.items():
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(yaml.safe_dump(document))
    (root / "semantic/models/orders.aml").write_text(
        "Model orders { dimension id { type: 'text' primary_key: true } "
        "dimension order { type: 'text' } dimension country { type: 'text' } }\n"
        "Dataset sales { models: [orders] metric number_of_orders { type: 'number' } }"
    )
    return root


def test_catalog_binds_exact_expected_range_to_the_alert(catalog_project: Path) -> None:
    path = catalog_project / "alerts/orders_up.yml"
    document = yaml.safe_load(path.read_text())
    document["when"] = {"outside": "expected"}
    document["metric"] = "sales.number_of_orders"
    path.write_text(yaml.safe_dump(document))
    with pytest.raises(RefusalError) as refused:
        page_catalog_json(catalog_project)
    assert refused.value.refusals[0].code == "alerts.expected_range_undeclared"
    bounds = {"min": "-0.00000000000000000001", "max": "3.30000000000000000001"}
    values = {"metrics": {"sales.number_of_orders": {"expected": bounds}}}
    (catalog_project / "semantic/metric_values.yml").write_text(yaml.safe_dump(values))
    [rule] = json.loads(page_catalog_json(catalog_project))["alert_rules"]
    assert rule["expected"] == bounds
    assert rule["when"] == {"outside": "expected"}


def test_catalog_preserves_explicit_alert_recipient_ids(catalog_project: Path) -> None:
    path = catalog_project / "alerts/orders_up.yml"
    document = yaml.safe_load(path.read_text())
    document["notify"] = ["admin", "owner", "person:active_User-7"]
    path.write_text(yaml.safe_dump(document))

    [rule] = json.loads(page_catalog_json(catalog_project))["alert_rules"]
    assert rule["notify"] == document["notify"]


def test_catalog_resolves_metrics_and_defaults(catalog_project: Path) -> None:
    catalog = json.loads(page_catalog_json(catalog_project))
    metric = {"metric": "number_of_orders", "dataset": "sales"}
    assert catalog["shell"]["exports"] == [
        "present",
        "markdown",
        "pdf",
        "pptx",
        "png",
    ]
    assert catalog["shell"]["filters"][0]["kind"] == "dimension"
    assert catalog["shell"]["groups"][0]["pages"][0]["badge"] == metric
    entity, overview, *core = catalog["pages"]
    assert all(page["path"].startswith("help/") for page in core)
    assert entity["parameter"] == "order"
    assert entity["dimension"] == "orders.order"
    assert entity["entity_datasets"] == ["sales"]
    assert entity["exports"] == []
    assert overview["title"] == "Orders"
    assert overview["subtitle"] == "Find an order."
    assert overview["kind"] == "dashboard"
    assert overview["filters"] == ["country"]
    assert overview["csv"] is False
    blocks = overview["sections"][0]["blocks"]
    assert blocks[0]["kpi_tiles"]["metrics"] == [metric]
    assert blocks[1]["table"]["columns"] == [metric, {**metric, "bar": True}, "country"]
    assert blocks[1]["table"]["csv"] is True
    assert blocks[2]["prose"]["metrics"] == [metric]
    assert catalog["actions"][0]["name"] == "add_note"
    assert catalog["record_types"][0]["name"] == "order_note"
    assert catalog["connections"][0]["secret_names"] == ["CONNECTION__CRM__TOKEN"]
    assert catalog["alert_rules"][0]["metric"] == metric
    assert catalog["areas"] == [
        {
            "name": "sales",
            "label": "Sales",
            "question": "Are we growing?",
            "reading_minutes": 1,
        }
    ]


def test_a_block_resolves_unauthored_metric_labels_for_its_reader(
    catalog_project: Path,
) -> None:
    model = catalog_project / "semantic/models/orders.aml"
    model.write_text(
        model.read_text().replace(
            "metric number_of_orders",
            "metric net_sales { type: 'number' description: "
            "'**Definition:** A.\\n**Short name:** Sales' } metric number_of_orders",
        )
    )
    page = catalog_project / "pages/overview.yml"
    document = yaml.safe_load(page.read_text())
    entries = ["net_sales", {"metric": "net_sales", "label": "Own"}, "number_of_orders"]
    document["sections"][0]["blocks"] = [
        {"kpi_tiles": {"metrics": entries}},
        {"table": {"rows": "orders.order", "columns": entries}},
        {
            "profit_and_loss": {
                "lines": ["net_sales", *({**entries[1], "total": True},)]
            }
        },
        {"prose": {"text": "Read [[net_sales]]."}},
    ]
    page.write_text(yaml.safe_dump(document))
    catalog = json.loads(page_catalog_json(catalog_project))
    assert catalog["figure_name_metrics"]["overview"] == ["sales.net_sales"]
    overview = next(page for page in catalog["pages"] if page["path"] == "overview")
    tiles, table, statement, prose = overview["sections"][0]["blocks"]
    sales = {"metric": "net_sales", "dataset": "sales"}
    named = [
        sales,
        # The page's own words win.
        {**sales, "label": "Own"},
        {"metric": "number_of_orders", "dataset": "sales"},
    ]
    assert tiles["kpi_tiles"]["metrics"] == named
    assert table["table"]["columns"] == named
    assert statement["profit_and_loss"]["lines"] == [
        {"metric": sales},
        {"metric": sales, "label": "Own", "total": True},
    ]
    assert prose["prose"]["metrics"] == [sales]

    (catalog_project / "conventions.yml").write_text(
        "format: 1\ndocumentation:\n  metric:\n    sections: [{name: Short name}]\n"
    )
    # Short name is the core's own section, so a project's section of that name joins
    # it and its text still names the metric.
    named_again = json.loads(page_catalog_json(catalog_project))
    assert named_again["figure_name_metrics"] == catalog["figure_name_metrics"]


def test_a_metric_outside_a_block_takes_no_label(catalog_project: Path) -> None:
    """The api reads the home, a record type and an area as plain references, and
    refuses to start on a catalog that gives one a label."""
    model = catalog_project / "semantic/models/orders.aml"
    model.write_text(
        model.read_text().replace(
            "metric number_of_orders { type: 'number' }",
            "metric number_of_orders { type: 'number' description: "
            "'**Definition:** A.\n**Short name:** Orders' }",
        )
    )
    for relative, change in {
        "shell.yml": {"home": {"metrics": ["sales.number_of_orders"]}},
        "records/order_note.yml": {
            "attach": {
                "metrics": ["number_of_orders"],
                "date": "point",
                "narrow_by": [],
            }
        },
        "semantic/areas/sales.yml": {"metrics": ["number_of_orders"]},
    }.items():
        path = catalog_project / relative
        document = yaml.safe_load(path.read_text()) | change
        if "attach" in change:
            del document["entity"], document["key"]
        path.write_text(yaml.safe_dump(document))
    catalog = json.loads(page_catalog_json(catalog_project))
    orders = {"metric": "number_of_orders", "dataset": "sales"}
    [record] = catalog["record_types"]
    [area] = catalog["areas"]
    assert catalog["shell"]["home"]["metrics"] == [orders]
    assert catalog["shell"]["groups"][0]["pages"][0]["badge"] == orders
    assert record["attach"]["metrics"] == [orders]
    assert area["metrics"] == [orders]
    assert catalog["alert_rules"][0]["metric"] == orders


@pytest.mark.parametrize(
    ("grains", "finest"),
    [
        ({}, None),
        ({"number_of_orders": "day"}, None),
        ({"number_of_orders": "week"}, "week"),
        # One switch serves every metric of the trend: the coarsest decides.
        ({"number_of_orders": "week", "net_sales": "month"}, "month"),
    ],
)
def test_a_trend_carries_the_finest_step_its_metrics_are_kept_at(
    catalog_project: Path, grains: dict[str, str], finest: str | None
) -> None:
    model = catalog_project / "semantic/models/orders.aml"
    model.write_text(
        model.read_text().replace(
            "metric number_of_orders",
            "metric net_sales { type: 'number' } metric number_of_orders",
        )
    )
    page = catalog_project / "pages/overview.yml"
    document = yaml.safe_load(page.read_text())
    names = ["number_of_orders", "net_sales"]
    document["sections"][0]["blocks"] = [
        {"trend": {"metrics": names, "grain_switch": True}},
        {"kpi_tiles": {"metrics": names}},
    ]
    page.write_text(yaml.safe_dump(document))
    path = catalog_project / "semantic/metric_values.yml"
    values = yaml.safe_load(path.read_text()) if path.is_file() else {}
    for name, grain in grains.items():
        entries = values.setdefault("metrics", {})
        entries.setdefault(f"sales.{name}", {})["grain"] = grain
    path.write_text(yaml.safe_dump(values))
    pages = json.loads(page_catalog_json(catalog_project))["pages"]
    overview = next(page for page in pages if page["path"] == "overview")
    trend, tiles = overview["sections"][0]["blocks"]
    assert trend["trend"].get("finest_grain") == finest
    assert trend["trend"]["grain_switch"] is True
    assert "finest_grain" not in tiles["kpi_tiles"]


def test_api_loads_the_exact_python_output(
    catalog_project: Path, repo_root: Path
) -> None:
    # The columns chosen for a model's rows reach the API in the order written.
    # So do those of one metric's own lists, beside its other settings.
    rows = {"orders": ["orders.status", "orders.order_id"]}
    own = {"orders": ["orders.order_id"]}
    path = catalog_project / "semantic/metric_values.yml"
    values = yaml.safe_load(path.read_text()) if path.is_file() else {}
    metrics = {
        "sales.net_sales": {"rows": own, "matures_after_days": 3},
        "sales.number_of_orders": {"matures_after_days": 3},
    }
    path.write_text(yaml.safe_dump({**values, "rows": rows, "metrics": metrics}))
    written = json.loads(page_catalog_json(catalog_project))
    assert written["rows"] == rows
    assert written["metric_rows"] == {"sales.net_sales": own}
    catalog = page_catalog_json(catalog_project)
    (catalog_project / "catalog").mkdir()
    (catalog_project / "catalog/pages.json").write_text(catalog)
    result = subprocess.run(
        [
            "node",
            "--import",
            str(repo_root / "apps/api/node_modules/tsx/dist/loader.mjs"),
            "--eval",
            "import {loadPageCatalog} from './apps/api/src/access/page-catalog.ts'; "
            "console.log(JSON.stringify(loadPageCatalog(process.argv[1])))",
            str(catalog_project),
        ],
        cwd=repo_root,
        check=True,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert json.loads(result.stdout) == json.loads(catalog)


def test_empty_project_has_only_the_core_guides(tmp_path: Path) -> None:
    catalog = json.loads(page_catalog_json(tmp_path))
    guides = catalog["shell"].pop("guides")
    pages = catalog.pop("pages")
    assert sorted(page["path"] for page in pages) == sorted(
        guide.path for guide in core_guides()
    )
    assert sum(len(section["pages"]) for section in guides) == len(pages)
    assert catalog == {
        "shell": {
            "groups": [],
            "filters": [],
            "exports": ["present", "markdown", "pdf", "pptx", "png"],
            "csv": True,
            "ui": {"enabled": True, "sections": {"off": []}, "links": {}},
            "cache": {"fresh_seconds": 300},
        },
        "actions": [],
        "record_types": [],
        "connections": [],
        "alert_rules": [],
    }


@pytest.mark.parametrize("replacement", ["missing", "number_of_orders"])
def test_unresolved_or_ambiguous_metric_refuses(
    catalog_project: Path, replacement: str
) -> None:
    (catalog_project / "alerts/orders_up.yml").write_text(
        f"metric: {replacement}\nwhen: {{above: 10}}\n"
        "grain: day\nseverity: info\nnotify: [admin]\n"
    )
    if replacement == "number_of_orders":
        (catalog_project / "semantic/models/other.aml").write_text(
            "Dataset other { models: [] metric number_of_orders { type: 'number' } }"
        )
    with pytest.raises(ProjectError, match=replacement):
        page_catalog_json(catalog_project)


@pytest.mark.parametrize(
    "folder",
    [
        "pages",
        "blocks",
        "shell",
        "actions",
        "records",
        "connections",
        "apps",
        "handlers",
        "alerts",
        "palettes",
        "brand",
        "semantic/areas",
    ],
)
def test_new_folders_are_project_files_and_refuse_links(
    tmp_path: Path, folder: str
) -> None:
    root = testkit.project(tmp_path / "project")
    path = root / folder
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        shutil.rmtree(path)
    target = tmp_path / "outside"
    target.mkdir(exist_ok=True)
    path.symlink_to(target, target_is_directory=True)
    assert project_of(path / "definition.yml") == root
    with pytest.raises(RefusalError):
        require_project_files(root)


def test_a_maps_count_names_its_metrics_dataset(catalog_project: Path) -> None:
    """The app reads the count's metric as it reads the map's own (mapCountOf)."""
    path = catalog_project / "pages/overview.yml"
    document = yaml.safe_load(path.read_text())
    count = {"metric": "number_of_orders", "label": "orders", "at_least": 30}
    chart = {
        "points": "orders.order",
        "latitude": "orders.id",
        "longitude": "orders.id",
        "metrics": ["number_of_orders"],
        "count": count,
        "places": [
            {
                "name": "Lisbon",
                "bounds": {"west": -9.25, "south": 38.68, "east": -9.08, "north": 38.8},
            }
        ],
    }
    document["sections"] = [{"blocks": [{"map": chart}]}]
    path.write_text(yaml.safe_dump(document))
    catalog = json.loads(page_catalog_json(catalog_project))
    drawn = catalog["pages"][1]["sections"][0]["blocks"][0]["map"]
    assert drawn["count"] == {**count, "metric": drawn["metrics"][0]}


def test_block_exports_resolve_page_then_shell(catalog_project: Path) -> None:
    path = catalog_project / "pages/overview.yml"
    document = yaml.safe_load(path.read_text())
    document["exports"] = ["pdf", "markdown"]
    document["sections"][0]["blocks"][0]["kpi_tiles"]["exports"] = []
    path.write_text(yaml.safe_dump(document))
    overview = json.loads(page_catalog_json(catalog_project))["pages"][1]
    blocks = overview["sections"][0]["blocks"]
    assert blocks[0]["kpi_tiles"]["exports"] == []
    assert blocks[1]["table"]["exports"] == ["pdf", "markdown"]
    del document["exports"]
    path.write_text(yaml.safe_dump(document))
    overview = json.loads(page_catalog_json(catalog_project))["pages"][1]
    assert overview["sections"][0]["blocks"][1]["table"]["exports"] == [
        "present",
        "markdown",
        "pdf",
        "pptx",
        "png",
    ]


def test_catalog_carries_only_used_scripts_with_sha256(catalog_project: Path) -> None:
    import hashlib

    (catalog_project / "blocks").mkdir(exist_ok=True)
    script = "document.body.textContent = 'Step chart';"
    (catalog_project / "blocks/step_chart.js").write_text(script)
    path = catalog_project / "pages/overview.yml"
    document = yaml.safe_load(path.read_text())
    document["sections"][0]["blocks"][0]["kpi_tiles"]["draw"] = "step_chart"
    document["sections"][0]["blocks"][1]["table"]["draw"] = "step_chart"
    document["sections"][0]["blocks"].append(
        {"custom": {"script": "step_chart", "datasets": ["sales"]}}
    )
    path.write_text(yaml.safe_dump(document))
    catalog = json.loads(page_catalog_json(catalog_project))
    blocks = catalog["pages"][1]["sections"][0]["blocks"]
    expected = {"text": script, "sha256": hashlib.sha256(script.encode()).hexdigest()}
    assert blocks[0]["kpi_tiles"]["code"] == expected
    assert blocks[1]["table"]["code"] == expected
    assert blocks[-1]["custom"]["code"] == expected


def test_a_setting_means_nothing_to_the_catalog(catalog_project: Path) -> None:
    """Names the catalog reads elsewhere stay a script's own words here."""
    (catalog_project / "blocks").mkdir(exist_ok=True)
    (catalog_project / "blocks/split.js").write_text("void 0;")
    settings = {
        "metric": "no_metric_of_the_project",
        "badge": "new",
        "split_by": "country",
        "text": 30,
        "hint": "See [[nothing]]",
        "metrics": ["a", "b"],
        "breakdown": "country",
        "columns": ["web", 2.5, False],
        "lines": ["a"],
        "dataset": "payroll",
        "datasets": ["payroll"],
        "rules": ["late"],
        "code": "x",
    }
    path = catalog_project / "pages/overview.yml"
    document = yaml.safe_load(path.read_text())
    block = {"script": "split", "datasets": ["sales"], "settings": settings}
    document["sections"] = [{"blocks": [{"custom": block}]}]
    path.write_text(yaml.safe_dump(document, sort_keys=False))
    catalog = json.loads(page_catalog_json(catalog_project))
    custom = catalog["pages"][1]["sections"][0]["blocks"][0]["custom"]
    assert custom["settings"] == [
        {"name": name, "value": value} for name, value in settings.items()
    ]
    assert not {"metric", "metrics", "hint_metrics"} & set(custom)


def test_builtin_table_infers_its_dataset_without_a_metric(
    catalog_project: Path,
) -> None:
    path = catalog_project / "pages/overview.yml"
    document = yaml.safe_load(path.read_text())
    document["sections"] = [{"blocks": [{"table": {"rows": "orders.order"}}]}]
    path.write_text(yaml.safe_dump(document))
    catalog = json.loads(page_catalog_json(catalog_project))
    assert (
        catalog["pages"][1]["sections"][0]["blocks"][0]["table"]["dataset"] == "sales"
    )


def test_catalog_refuses_invalid_script_encoding(catalog_project: Path) -> None:
    (catalog_project / "blocks").mkdir(exist_ok=True)
    (catalog_project / "blocks/step_chart.js").write_bytes(b"\xff")
    with pytest.raises(RefusalError) as caught:
        page_catalog_json(catalog_project)
    problem = next(
        p for p in caught.value.refusals if p.code == "blocks.invalid_encoding"
    )
    assert problem.field == "encoding" and problem.value == "invalid UTF-8"
    assert "UTF-8" in problem.rule and "UTF-8" in problem.suggestion


def test_statement_label_resolves_its_dataset(catalog_project: Path) -> None:
    path = catalog_project / "pages/[order].yml"
    path.write_text(
        yaml.safe_dump(
            {
                "page": "Order",
                "sections": [{"blocks": [{"statement": {"label": "orders.order"}}]}],
            }
        )
    )
    catalog = json.loads(page_catalog_json(catalog_project))
    statement = catalog["pages"][0]["sections"][0]["blocks"][0]["statement"]
    assert statement["label"] == "orders.order"
    assert statement["dataset"] == "sales"


def test_statement_preserves_explicit_dataset_for_shared_entity_model(
    catalog_project: Path,
) -> None:
    (catalog_project / "semantic/models/other.aml").write_text(
        "Dataset other { models: [orders] }"
    )
    (catalog_project / "pages/[order].yml").write_text(
        yaml.safe_dump(
            {
                "page": "Order",
                "sections": [
                    {
                        "blocks": [
                            {"statement": {"label": "orders.order", "dataset": "other"}}
                        ]
                    }
                ],
            }
        )
    )
    catalog = json.loads(page_catalog_json(catalog_project))
    statement = catalog["pages"][0]["sections"][0]["blocks"][0]["statement"]
    assert statement["dataset"] == "other"


def write_page(root: Path, name: str, *blocks: dict[str, Any], **keys: Any) -> None:
    path = root / f"pages/{name}.yml"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        yaml.safe_dump({"page": name, **keys, "sections": [{"blocks": list(blocks)}]})
    )


def entity_labels(root: Path) -> dict[str, Any]:
    return {
        page["path"]: page["entity_label"]
        for page in json.loads(page_catalog_json(root))["pages"]
        if "entity_label" in page
    }


def test_an_entity_page_takes_the_label_a_block_already_gives_its_entities(
    catalog_project: Path,
) -> None:
    table = {"rows": "orders.order", "columns": ["country"]}
    linked = {"table": {**table, "label": "orders.id", "link": "[order]"}}
    named = {"table": {**table, "label": "orders.country", "dataset": "sales"}}
    statement = {"statement": {"label": "orders.order", "dataset": "sales"}}

    # Nothing names an order, so none is made up.
    write_page(catalog_project, "overview", {"table": table})
    write_page(catalog_project, "[order]", {"table": table})
    assert entity_labels(catalog_project) == {}

    # The table that links here names its rows; that is the order's name.
    write_page(catalog_project, "overview", linked)
    assert entity_labels(catalog_project) == {
        "[order]": {"dimension": "orders.id", "dataset": None, "datasets": ["sales"]}
    }

    # So does a map that opens an order from its point.
    chart = {
        "points": "orders.order",
        "latitude": "orders.id",
        "longitude": "orders.id",
        "metrics": ["number_of_orders"],
    }
    mapped = {"map": {**chart, "label": "orders.country", "link": "[order]"}}
    write_page(catalog_project, "overview", mapped)
    assert entity_labels(catalog_project)["[order]"]["dimension"] == "orders.country"

    # A table of orders on the page itself goes before it, and a tab shares it.
    write_page(catalog_project, "[order]", named, subpages=["items"])
    write_page(catalog_project, "[order]/items", {"table": table})
    country = {
        "dimension": "orders.country",
        "dataset": "sales",
        "datasets": ["sales"],
    }
    assert entity_labels(catalog_project) == {
        "[order]": country,
        "[order]/items": country,
    }

    # The statement, which prints the order's name, goes before every table.
    write_page(catalog_project, "[order]/items", statement)
    order = {"dimension": "orders.order", "dataset": "sales", "datasets": ["sales"]}
    assert entity_labels(catalog_project) == {"[order]": order, "[order]/items": order}


def test_a_page_says_that_it_stays_out_of_search(catalog_project: Path) -> None:
    table = {"table": {"rows": "orders.order", "columns": ["country"]}}
    for keys, search in (({}, None), ({"search": False}, False)):
        write_page(catalog_project, "[order]", table, **keys)
        (page,) = (
            page
            for page in json.loads(page_catalog_json(catalog_project))["pages"]
            if page["path"] == "[order]"
        )
        assert page.get("search") is search


def test_table_selects_its_metric_dataset_when_the_row_model_is_shared(
    catalog_project: Path,
) -> None:
    (catalog_project / "semantic/models/profit.aml").write_text(
        "Dataset profit { models: [orders] metric net_profit { type: 'number' } }"
    )
    path = catalog_project / "pages/overview.yml"
    document = yaml.safe_load(path.read_text())
    document["sections"] = [
        {"blocks": [{"table": {"rows": "orders.order", "columns": ["net_profit"]}}]}
    ]
    path.write_text(yaml.safe_dump(document))
    catalog = json.loads(page_catalog_json(catalog_project))
    table = catalog["pages"][1]["sections"][0]["blocks"][0]["table"]
    assert table["dataset"] == "profit"
    assert table["columns"] == [{"dataset": "profit", "metric": "net_profit"}]
    document["sections"][0]["blocks"][0]["table"]["columns"].append("number_of_orders")
    path.write_text(yaml.safe_dump(document))
    catalog = json.loads(page_catalog_json(catalog_project))
    table = catalog["pages"][1]["sections"][0]["blocks"][0]["table"]
    # The first metric column's dataset decides the rows; the other joins it.
    assert table["dataset"] == "profit"
    assert table["columns"] == [
        {"dataset": "profit", "metric": "net_profit"},
        {"dataset": "sales", "metric": "number_of_orders"},
    ]
    document["sections"][0]["blocks"][0]["table"]["dataset"] = "sales"
    path.write_text(yaml.safe_dump(document))
    catalog = json.loads(page_catalog_json(catalog_project))
    table = catalog["pages"][1]["sections"][0]["blocks"][0]["table"]
    assert table["dataset"] == "sales"
    assert table["columns"][0] == {"dataset": "profit", "metric": "net_profit"}


def test_table_total_over_segments_stops_the_build(catalog_project: Path) -> None:
    path = catalog_project / "pages/overview.yml"
    document = yaml.safe_load(path.read_text())
    table = {
        "rows": "orders.order",
        "columns": ["number_of_orders"],
        "segments": {"order": ["a"]},
        "totals": True,
    }
    document["sections"] = [{"blocks": [{"table": table}]}]
    path.write_text(yaml.safe_dump(document))
    with pytest.raises(RefusalError) as caught:
        page_catalog_json(catalog_project)
    assert caught.value.refusals[0].code == "pages.table_totals"


def test_shell_cache_sets_the_fresh_window(tmp_path: Path) -> None:
    (tmp_path / "shell.yml").write_text("cache:\n  fresh_seconds: 900\n")
    catalog = json.loads(page_catalog_json(tmp_path))
    assert catalog["shell"]["cache"] == {"fresh_seconds": 900}


def write_guide(root: Path, name: str, text: str = "word " * 40) -> None:
    path = root / "pages" / f"{name}.yml"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        yaml.safe_dump(
            {
                "page": name,
                "kind": "guide",
                "filters": [],
                "sections": [{"blocks": [{"prose": {"text": text}}]}],
            }
        )
    )


def guides_of(root: Path, guides: dict[str, object] | None) -> Any:
    shell = yaml.safe_load((root / "shell.yml").read_text())
    if guides is not None:
        shell["guides"] = guides
    (root / "shell.yml").write_text(yaml.safe_dump(shell))
    return json.loads(page_catalog_json(root))


def test_the_catalog_lists_the_core_guides_without_copying_them(
    catalog_project: Path,
) -> None:
    catalog = guides_of(catalog_project, None)
    tree = catalog["shell"]["guides"]
    assert [section["key"] for section in tree] == [
        "start",
        "book",
        "read",
        "plan",
        "follow",
    ]
    assert [page["path"] for page in tree[0]["pages"]] == [
        "help/find-your-way",
        "help/your-agent",
        "help/ask-your-agent",
    ]
    assert {"path": "help/goals", "core": True, "feature": "goals"} in tree[3]["pages"]
    core = {p["path"]: p for p in catalog["pages"] if p["path"].startswith("help/")}
    assert core["help/goals"]["kind"] == "guide"
    assert core["help/goals"]["audience"] == "everyone"
    assert core["help/goals"]["screens"] == ["/goals", "/goals/*"]
    assert core["help/goals"]["reading_minutes"] <= 3
    assert not (catalog_project / "pages/help").exists()
    assert "guides" not in catalog["shell"]["groups"][0]


def test_hide_replace_and_own_guides_shape_the_tree(catalog_project: Path) -> None:
    write_guide(catalog_project, "guides/access")
    write_guide(catalog_project, "guides/our-goals")
    write_guide(catalog_project, "guides/month-end")
    catalog = guides_of(
        catalog_project,
        {
            "hide": ["budgets", "notes"],
            "pages": [
                "guides/access",
                {"page": "guides/our-goals", "replaces": "goals"},
                {"page": "guides/month-end", "section": "plan"},
            ],
        },
    )
    tree = {section["key"]: section["pages"] for section in catalog["shell"]["guides"]}
    paths = {key: [page["path"] for page in pages] for key, pages in tree.items()}
    assert paths["start"][0] == "guides/access"
    assert paths["plan"] == ["guides/month-end", "guides/our-goals"]
    assert "help/notes" not in paths["read"]
    assert tree["plan"][1] == {
        "path": "guides/our-goals",
        "core": False,
        "feature": "goals",
    }
    listed = [p["path"] for p in catalog["pages"]]
    assert "help/goals" not in listed
    assert "help/budgets" not in listed
    ours = next(p for p in catalog["pages"] if p["path"] == "guides/our-goals")
    assert ours["screens"] == ["/goals", "/goals/*"]


def test_a_hidden_or_replaced_core_guide_drops_its_jobs(
    catalog_project: Path,
) -> None:
    write_guide(catalog_project, "guides/our-dashboards")
    kept = guides_of(catalog_project, None)["shell"]["guides"]
    jobbed = {
        page["path"]
        for section in kept
        for page in section["pages"]
        if page.get("jobs")
    }
    # The core ships jobs on these guides before anything is hidden.
    assert {"help/alerts", "help/dashboards", "help/metrics"} <= jobbed
    catalog = guides_of(
        catalog_project,
        {
            "hide": ["alerts"],
            "pages": [{"page": "guides/our-dashboards", "replaces": "dashboards"}],
        },
    )
    pages = {
        page["path"]: page
        for section in catalog["shell"]["guides"]
        for page in section["pages"]
    }
    assert "help/alerts" not in pages
    assert "help/dashboards" not in pages
    assert "jobs" not in pages["guides/our-dashboards"]
    assert pages["help/metrics"]["jobs"]


def test_a_project_guide_placed_in_the_book_section_carries_the_book_feature(
    catalog_project: Path,
) -> None:
    write_guide(catalog_project, "guides/how-we-work")
    catalog = guides_of(
        catalog_project,
        {"pages": [{"page": "guides/how-we-work", "section": "book"}]},
    )
    book = next(s for s in catalog["shell"]["guides"] if s["key"] == "book")
    assert book["pages"][0] == {
        "path": "guides/how-we-work",
        "core": False,
        "feature": "book",
    }


def test_a_replacement_moved_into_the_book_section_carries_the_book_feature(
    catalog_project: Path,
) -> None:
    write_guide(catalog_project, "guides/our-dashboards")
    catalog = guides_of(
        catalog_project,
        {
            "pages": [
                {
                    "page": "guides/our-dashboards",
                    "replaces": "dashboards",
                    "section": "book",
                }
            ]
        },
    )
    book = next(s for s in catalog["shell"]["guides"] if s["key"] == "book")
    mine = next(p for p in book["pages"] if p["path"] == "guides/our-dashboards")
    assert mine["feature"] == "book"


def test_a_page_at_the_guides_path_fails_the_build_with_the_named_refusal(
    catalog_project: Path,
) -> None:
    (catalog_project / "pages" / "guides.yml").write_text("page: Mine\nsections: []\n")
    with pytest.raises(RefusalError) as raised:
        page_catalog_json(catalog_project)
    [refusal] = raised.value.refusals
    assert refusal.code == "pages.reserved_path"
    assert refusal.value == "guides"


def test_a_section_with_no_guide_is_left_out(catalog_project: Path) -> None:
    catalog = guides_of(catalog_project, {"hide": ["goals", "budgets"]})
    assert "plan" not in [s["key"] for s in catalog["shell"]["guides"]]


def test_an_action_takes_the_label_of_its_rows(catalog_project: Path) -> None:
    def labels() -> list[Any]:
        catalog = json.loads(page_catalog_json(catalog_project))
        return [each.get("entity_label") for each in catalog["actions"]]

    table = {"rows": "orders.order", "columns": ["country"]}
    write_page(catalog_project, "overview", {"table": table})
    write_page(catalog_project, "[order]", {"table": table})
    assert set(map(str, labels())) == {"None"}
    named = {"table": {**table, "label": "orders.country"}}
    write_page(catalog_project, "[order]", named)
    label = {"dimension": "orders.country", "datasets": ["sales"]}
    assert labels()[0] == label
