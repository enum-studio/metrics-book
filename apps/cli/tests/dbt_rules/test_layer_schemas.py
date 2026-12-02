"""Where a model builds, as the project mb init writes decides it: the schema is
the name of the layer folder the model sits in, whoever wrote the model
(docs/decisions/templates.md, Layer rules)."""

import json

import pytest
import testkit

from metrics_book.dbt_rules.harness import dev_harness

SELECT = "select 1 as event_id\n"
MODELS = {
    "models/orders_base/staging/stg_orders_base__events.sql": "staging",
    "models/orders_base/intermediate/2_merge/int_orders_base__merge.sql": (
        "intermediate"
    ),
    "models/orders_base/marts/fct_orders_base__events.sql": "marts",
    "models/marts/fct_events.sql": "marts",
    # A template's models are in the same folders, below templates/<id>/.
    "models/templates/ecommerce/orders_base/staging/stg_orders_base__sales.sql": (
        "staging"
    ),
    "models/templates/ecommerce/orders_base/marts/fct_orders_base__sales.sql": "marts",
    # Not in a layer folder: dbt's own rule, the target's schema (main on duckdb).
    "models/scratch/loose.sql": "main",
}


@pytest.fixture(scope="module")
def schemas(tmp_path_factory: pytest.TempPathFactory) -> dict[str, str]:
    project = testkit.project(tmp_path_factory.mktemp("layers") / "acme", "acme")
    # No hub package is needed to parse, so nothing reads the network. The lock
    # goes with its packages: a lock with no packages is refused as unused.
    (project / "transform/packages.yml").unlink()
    (project / "transform/package-lock.yml").unlink()
    for relative in MODELS:
        path = project / "transform" / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(SELECT)
    with dev_harness(project / "transform") as harness:
        harness.dbt("parse")
        manifest = json.loads((harness.target / "manifest.json").read_text())
    return {
        node["original_file_path"].removeprefix("models/"): node["schema"]
        for node in manifest["nodes"].values()
        if node["resource_type"] == "model"
    }


def test_a_models_schema_is_the_layer_folder_it_sits_in(
    schemas: dict[str, str],
) -> None:
    assert schemas == {
        path.removeprefix("models/"): schema for path, schema in MODELS.items()
    }
