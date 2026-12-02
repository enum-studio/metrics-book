"""The layout rule of `mb check`: a project's own models live in
models/<package>/<layer>/, with the layer's prefix and the package in the name
(docs/standards/sql.md, Packages)."""

from pathlib import Path

import pytest
from dbt_rules_support import local_package, requires_local, write_project

from metrics_book.dbt_rules.modes import parse_failures
from metrics_book.dbt_rules.rules import Failure

SELECT = "select 1 as event_id\n"
RULE = "docs/standards/sql.md, Packages"
NO_PLACE = (
    "has a name that does not start with stg_, int_, fct_ or dim_, then its "
    "package and __, unless it is a mart in models/marts/, outside any package "
    f"({RULE})"
)


@pytest.mark.parametrize(
    "folders,layer",
    [
        (["staging", "marts"], "staging"),
        (["intermediate", "marts"], "intermediate"),
        (["orders_base", "marts"], "marts"),
        (["templates", "ecommerce", "orders_base", "marts"], "marts"),
        (["other"], None),
    ],
)
def test_first_layer(folders: list[str], layer: str | None) -> None:
    from metrics_book.dbt_rules.rules import model_layer

    assert model_layer(["proj", *folders, "model"]) == layer


def test_layer_names_cannot_name_packages(tmp_path: Path) -> None:
    packages = ("staging", "intermediate", "marts")
    failures = layout_failures(
        write_project(
            tmp_path / "acme",
            {
                f"models/{package}/marts/fct_{package}__orders.sql": SELECT
                for package in packages
            },
        )
    )
    for package in packages:
        assert "orders_base" in failures[f"fct_{package}__orders"]


IN_PLACE = {
    "models/orders_base/staging/stg_orders_base__events.sql": SELECT,
    "models/orders_base/intermediate/int_orders_base__clean_events.sql": SELECT,
    "models/orders_base/marts/fct_orders_base__events.sql": SELECT,
    "models/orders_base/marts/dim_orders_base__customers.sql": SELECT,
    "models/orders_base/intermediate/2_merge/int_orders_base__merge_events.sql": SELECT,
    # A mart outside any package drops <package>__.
    "models/marts/fct_orders.sql": SELECT,
    "models/marts/dim_regions.sql": SELECT,
    # A template's models sit in the same folders, one level down in templates/<id>/.
    "models/templates/ecommerce/orders_base/staging/stg_orders_base__sales.sql": SELECT,
    "models/templates/ecommerce/orders_base/marts/fct_orders_base__sales.sql": SELECT,
}

MISPLACED = {
    "models/orders_base/staging/int_orders_base__find_first_events.sql": SELECT,
    "models/products_base/staging/stg_orders_base__variants.sql": SELECT,
    "models/orders_base/staging/legacy/stg_orders_base__refunds.sql": SELECT,
    "models/orders_base/marts/shared/fct_orders_base__refunds.sql": SELECT,
    "models/orders_base/intermediate/shared/int_orders_base__merge_refunds.sql": SELECT,
    "models/fct_orders_base__orders.sql": SELECT,
    "models/orders_base/staging/events.sql": SELECT,
    "models/marts/stg_x.sql": SELECT,
    "models/marts/fct_orders_base__daily_orders.sql": SELECT,
    "models/marts/by_region/fct_regions.sql": SELECT,
    "models/orders_base/marts/fct_totals.sql": SELECT,
    "models/templates/ecommerce/orders_base/staging/int_orders_base__find_sales.sql": (
        SELECT
    ),
    "models/templates/ecommerce/fct_orders_base__daily_sales.sql": SELECT,
}


def layout_failures(project: Path) -> dict[str, str]:
    """The layout rule's failures of a project, by the model they name."""
    failures: list[Failure] = parse_failures(project)
    return {f.subject: f.message for f in failures if RULE in f.message}


@pytest.fixture(scope="module")
def layout(tmp_path_factory: pytest.TempPathFactory) -> dict[str, str]:
    files = {**IN_PLACE, **MISPLACED}
    return layout_failures(
        write_project(tmp_path_factory.mktemp("layout") / "acme", files)
    )


def test_a_model_in_the_folder_of_its_package_and_layer_is_not_named(
    layout: dict[str, str],
) -> None:
    assert layout.keys() == {
        "int_orders_base__find_first_events",
        "stg_orders_base__variants",
        "stg_orders_base__refunds",
        "fct_orders_base__refunds",
        "int_orders_base__merge_refunds",
        "fct_orders_base__orders",
        "events",
        "stg_x",
        "fct_orders_base__daily_orders",
        "fct_regions",
        "fct_totals",
        "int_orders_base__find_sales",
        "fct_orders_base__daily_sales",
    }


def test_a_model_in_another_layer_than_its_prefix_says_where_it_belongs(
    layout: dict[str, str],
) -> None:
    assert layout["int_orders_base__find_first_events"] == (
        "is in models/orders_base/staging/, but belongs in "
        "models/orders_base/intermediate/, or in a numbered subfolder of it "
        f"({RULE}); move the file, or rename the model for the folder it is in"
    )


def test_a_templates_model_belongs_in_the_package_and_layer_below_its_folder(
    layout: dict[str, str],
) -> None:
    assert layout["int_orders_base__find_sales"] == (
        "is in models/templates/ecommerce/orders_base/staging/, but belongs in "
        "models/templates/ecommerce/orders_base/intermediate/, or in a numbered "
        f"subfolder of it ({RULE}); move the file, or rename the model for the "
        "folder it is in"
    )
    assert layout["fct_orders_base__daily_sales"] == (
        "is in models/templates/ecommerce/, but belongs in "
        f"models/templates/ecommerce/orders_base/marts/ ({RULE}); move the file, "
        "or rename the model for the folder it is in"
    )


def test_a_model_in_another_package_than_its_name_says_where_it_belongs(
    layout: dict[str, str],
) -> None:
    assert layout["stg_orders_base__variants"] == (
        "is in models/products_base/staging/, but belongs in "
        f"models/orders_base/staging/ ({RULE}); move the file, or rename the "
        "model for the folder it is in"
    )


def test_a_model_outside_any_package_belongs_in_the_folder_its_name_gives(
    layout: dict[str, str],
) -> None:
    assert layout["fct_orders_base__orders"].startswith(
        "is in models/, but belongs in models/orders_base/marts/ "
    )


def test_only_intermediate_has_subfolders_and_only_numbered_ones(
    layout: dict[str, str],
) -> None:
    assert layout["stg_orders_base__refunds"].startswith(
        "is in models/orders_base/staging/legacy/, but belongs in "
        "models/orders_base/staging/ "
    )
    assert layout["fct_orders_base__refunds"].startswith(
        "is in models/orders_base/marts/shared/, but belongs in "
        "models/orders_base/marts/ "
    )
    assert layout["int_orders_base__merge_refunds"].startswith(
        "is in models/orders_base/intermediate/shared/, but belongs in "
        "models/orders_base/intermediate/, or in a numbered subfolder of it "
    )


def test_a_name_without_a_prefix_and_a_package_has_no_place_to_name(
    layout: dict[str, str],
) -> None:
    assert layout["events"] == NO_PLACE


def test_a_mart_outside_any_package_is_only_fct_or_dim_in_models_marts(
    layout: dict[str, str],
) -> None:
    # models/marts/fct_orders.sql and dim_regions.sql are in place.
    assert layout["stg_x"] == NO_PLACE
    assert layout["fct_regions"] == NO_PLACE
    assert layout["fct_totals"] == NO_PLACE


def test_a_mart_in_models_marts_whose_name_gives_a_package_belongs_in_it(
    layout: dict[str, str],
) -> None:
    assert layout["fct_orders_base__daily_orders"].startswith(
        "is in models/marts/, but belongs in models/orders_base/marts/ "
    )


def test_models_of_other_packages_are_not_held_to_the_layout(tmp_path: Path) -> None:
    vendor = local_package(
        tmp_path / "vendor", "vendor", {"models/stg_vendor__flat.sql": SELECT}
    )
    project = write_project(
        tmp_path / "acme",
        {
            "packages.yml": requires_local(vendor),
            "models/orders_base/staging/stg_orders_base__events.sql": SELECT,
        },
    )

    assert layout_failures(project) == {}
