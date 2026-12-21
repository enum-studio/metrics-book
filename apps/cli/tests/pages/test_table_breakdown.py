"""A table whose rows fold out into a finer dimension: the key, how the finer
dimension relates to the rows, and what `mb check` refuses."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

FIELD = "dimension {0} {{ type: '{1}' definition: @sql {{{{ #SOURCE.{0} }}}};; }}"


def model(name: str, fields: dict[str, str], measures: str = "") -> str:
    key, *_ = fields
    written = " ".join(
        FIELD.format(field, kind).replace(
            "{ type", "{ primary_key: true type" if field == key else "{ type", 1
        )
        for field, kind in fields.items()
    )
    return (
        f"Model {name} {{ type: 'table' table_name: 'marts.{name}' "
        f"data_source_name: 'serve' {written} {measures} }}\n"
    )


def semantic(direction: str = "", extra: str = "") -> str:
    """Sales of products; a product has one sub category and many collections."""
    return (
        model(
            "products",
            {"product_id": "number", "category": "text", "sub_category": "text"},
        )
        + model(
            "collections",
            {
                "id": "number",
                "product_id": "number",
                "old_product_id": "number",
                "season_id": "number",
                "collection": "text",
                "added": "date",
            },
        )
        + model("seasons", {"season_id": "number", "season": "text"})
        + model("dates", {"day": "date", "month": "text"})
        + model("stores", {"store_id": "number", "store": "text"})
        + model(
            "sales",
            {
                "sale_id": "number",
                "product_id": "number",
                "sale_date": "date",
                "ordered_date": "date",
                "channel": "text",
            },
            "measure n { type: 'number' definition: @aql count(sales.sale_id) ;; }",
        )
        + "Dataset product_sales { data_source_name: 'serve' "
        "models: [sales, products, collections, seasons, dates, stores] "
        "relationships: [ "
        "relationship(sales.product_id > products.product_id, true, 'one_way'), "
        f"relationship(collections.product_id > products.product_id, true{direction}), "
        "relationship(collections.old_product_id > products.product_id, false), "
        "relationship(collections.season_id > seasons.season_id, true), "
        "relationship(sales.sale_date > dates.day, true), "
        "relationship(sales.ordered_date > dates.day, false)"
        f"{extra} ] "
        "metric number_of_sales { type: 'number' definition: @aql sales.n ;; } "
        "metric sales_per_product { type: 'number' definition: @aql "
        "safe_divide(sales.n, count_distinct(sales.product_id)) ;; } "
        "metric number_of_sales_by_order { type: 'number' definition: @aql coalesce("
        "sales.n | with_relationships("
        "relationship(sales.ordered_date > dates.day, true)), 0) ;; } "
        "metric latest_number_of_sales { type: 'number' definition: @aql "
        "sales.n | where(sales.sale_date == max(sales.sale_date)) ;; } "
        "metric ordered_share { type: 'number' definition: @aql safe_divide("
        "sales.n, sales.n | with_relationships("
        "relationship(sales.sale_date > dates.day, false), "
        "relationship(sales.ordered_date > dates.day, true))) ;; } "
        "metric sales_of_no_season { type: 'number' definition: @aql coalesce("
        "sales.n | with_relationships("
        "relationship(collections.season_id > seasons.season_id, false)), 0) ;; } "
        "metric sales_of_old_products { type: 'number' definition: @aql coalesce("
        "sales.n | with_relationships("
        "relationship(collections.old_product_id > products.product_id, true)), 0) "
        ";; } }"
    )


TABLE = {
    "rows": "products.category",
    "breakdown": "products.sub_category",
    "columns": ["number_of_sales"],
}


def write(root: Path, table: dict[str, Any], text: str | None = None) -> None:
    (root / "semantic/models/products.aml").write_text(text or semantic())
    (root / "pages/partners/overview.yml").write_text(
        yaml.safe_dump(
            {
                "page": "Products",
                "filters": ["period"],
                "sections": [{"blocks": [{"table": table}]}],
            }
        )
    )


def check(root: Path, table: dict[str, Any], text: str | None = None) -> list[Problem]:
    write(root, table, text)
    return [
        problem
        for problem in check_pages(root / "semantic", read_repo(root / "semantic"))
        if ".table" in problem.field
    ]


def built(root: Path) -> dict[str, Any]:
    catalog = json.loads(page_catalog_json(root))
    page = next(p for p in catalog["pages"] if p["path"] == "partners/overview")
    table: dict[str, Any] = page["sections"][0]["blocks"][0]["table"]
    return table


@pytest.mark.parametrize(
    ("part", "kind"),
    [
        ("products.sub_category", "one"),
        ("collections.collection", "several"),
        ("seasons.season", "several"),
    ],
)
def test_the_build_says_whether_a_row_has_one_value_or_several(
    page_project: Path, part: str, kind: str
) -> None:
    table = TABLE | {
        "breakdown": part,
        "columns": ["number_of_sales", "sales_per_product"],
    }
    assert check(page_project, table) == []
    assert built(page_project)["breakdown"] == {"by": part, "kind": kind}


def test_each_split_folds_out_into_its_own_dimension(page_project: Path) -> None:
    table = {
        "rows": [
            {"dimension": "products.category", "breakdown": "products.sub_category"},
            "products.sub_category",
        ],
        "columns": ["number_of_sales"],
    }
    assert check(page_project, table) == []
    found = built(page_project)
    assert found["breakdown"] == {"by": "products.sub_category", "kind": "one"}
    assert ["breakdown" in split for split in found["splits"]] == [True, False]


def test_a_drawn_table_keeps_its_splits_and_open_rows(page_project: Path) -> None:
    """A script draws only the marks: the table's switches and parts reach it."""
    (page_project / "blocks").mkdir(exist_ok=True)
    (page_project / "blocks/own.js").write_text("Anfra.block;\n")
    table = {
        "rows": [
            {"dimension": "products.category", "breakdown": "products.sub_category"},
            "products.sub_category",
        ],
        "columns": ["number_of_sales"],
        "draw": "own",
    }
    assert check(page_project, table) == []
    assert check(page_project, TABLE | {"draw": "own"}) == []


def test_a_table_without_the_key_is_built_as_before(page_project: Path) -> None:
    table = {k: v for k, v in TABLE.items() if k != "breakdown"}
    assert check(page_project, table) == []
    assert "breakdown" not in built(page_project)


SEVERAL = {"breakdown": "collections.collection"}


@pytest.mark.parametrize(
    ("table", "name", "code"),
    [
        # What a column is limited by is proved with the metric, for both levels.
        ({}, "category", None),
        (SEVERAL, "sub_category", None),
        (SEVERAL, "month", None),
        # The sales reach a season through the products' collections alone, as a
        # metric with this filter in its definition is refused.
        ({}, "season", "pages.table_breakdown_dataset"),
        (SEVERAL, "season", "pages.table_breakdown_dataset"),
        # Every other part would be empty, under a row that is not.
        ({}, "sub_category", "pages.where_is_breakdown"),
    ],
)
def test_what_a_column_is_limited_by_is_part_of_the_proof(
    page_project: Path, table: dict[str, Any], name: str, code: str | None
) -> None:
    fields = {
        "category": "products.category",
        "sub_category": "products.sub_category",
        "season": "seasons.season",
        "month": "dates.month",
    }
    (page_project / "semantic/metric_values.yml").write_text(
        yaml.safe_dump(
            {
                "datasets": {
                    "product_sales": {"date": "dates.day", "breakdowns": fields}
                },
                "metrics": {
                    "product_sales.number_of_sales": {"breakdowns": list(fields)}
                },
            }
        )
    )
    limited = {"metric": "number_of_sales", "where": {name: "x"}, "label": "Some"}
    found = check(page_project, TABLE | table | {"columns": [limited]})
    if code is None:
        assert found == []
        assert built(page_project)["breakdown"]["by"] == (TABLE | table)["breakdown"]
        return
    # The refusal names the filter, as the metric alone does split by both.
    [problem] = found
    assert (problem.code, problem.value) == (code, name)
    assert problem.field.endswith(f".columns.0.where.{name}")
    # A build refuses it too, so no page with a wrong part is served.
    with pytest.raises((ProjectError, RefusalError)):
        built(page_project)


@pytest.mark.parametrize(
    ("change", "text", "code", "field"),
    [
        (
            {"breakdown": "products.category"},
            None,
            "pages.table_breakdown_same",
            "breakdown",
        ),
        (
            {"breakdown": "products.sub_categry"},
            None,
            "pages.unknown_dimension",
            "breakdown",
        ),
        (
            {"breakdown": "stores.store"},
            None,
            "pages.table_breakdown_dataset",
            "columns.0",
        ),
        (
            {"rows": ["products.category", "products.sub_category"]},
            None,
            "pages.table_splits",
            "breakdown",
        ),
        (
            {"columns": ["number_of_sales", "product_id"]},
            None,
            "pages.table_breakdown_unsupported",
            "columns.1",
        ),
        (
            {"columns": ["number_of_sales", "number_of_partners"]},
            None,
            "pages.table_breakdown_unsupported",
            "columns.1",
        ),
        (
            {"segments": {"products.sub_category": ["Boots"]}},
            None,
            "pages.table_breakdown_unsupported",
            "segments",
        ),
        # A one-way join repeats the row's own number in every part.
        (
            SEVERAL,
            semantic(", 'one_way'"),
            "pages.table_breakdown_dataset",
            "columns.0",
        ),
        # A join without a direction is two-way, so sales filter products back.
        (
            SEVERAL,
            semantic().replace(
                "sales.product_id > products.product_id, true, 'one_way'",
                "sales.product_id > products.product_id, true",
            ),
            "pages.table_breakdown_dataset",
            "columns.0",
        ),
        (
            SEVERAL,
            semantic(
                extra=", relationship(collections.id > products.product_id, true)",
            ),
            "pages.table_breakdown_fan_out",
            "columns.0",
        ),
        # A filter on the dates would hide a collection added outside it.
        (
            SEVERAL,
            semantic(extra=", relationship(collections.added > dates.day, true)"),
            "pages.table_breakdown_dataset",
            "columns.0",
        ),
        # So does a metric that switches its own date join on.
        (
            SEVERAL | {"columns": ["number_of_sales_by_order"]},
            semantic(
                extra=", relationship(collections.added > dates.day, true)"
            ).replace(
                "relationship(sales.sale_date > dates.day, true), ",
                "relationship(sales.sale_date > dates.day, false), ",
            ),
            "pages.table_breakdown_dataset",
            "columns.0",
        ),
        # The sale's own channel is refused for the two joins the metric reads
        # sales on, never taken for a product with several channels.
        (
            {"breakdown": "sales.channel", "columns": ["ordered_share"]},
            None,
            "pages.table_breakdown_dataset",
            "columns.0",
        ),
        # The metric cuts, or adds to, the joins its parts are read through.
        (
            {"breakdown": "seasons.season", "columns": ["sales_of_no_season"]},
            None,
            "pages.table_breakdown_dataset",
            "columns.0",
        ),
        (
            SEVERAL | {"columns": ["sales_of_old_products"]},
            None,
            "pages.table_breakdown_dataset",
            "columns.0",
        ),
        ({"columns": []}, None, "pages.table_breakdown_unsupported", "breakdown"),
        (
            {"dataset": "partner_visits"},
            None,
            "pages.table_breakdown_unsupported",
            "columns.0",
        ),
        # Measured wrong: each part reads every date, not the latest.
        (
            SEVERAL | {"columns": ["latest_number_of_sales"]},
            None,
            "pages.table_breakdown_dataset",
            "columns.0",
        ),
    ],
)
def test_a_table_that_cannot_fold_out_is_refused_where_it_is_written(
    page_project: Path,
    change: dict[str, Any],
    text: str | None,
    code: str,
    field: str,
) -> None:
    found = check(page_project, TABLE | change, text)
    assert (code, field) in [(p.code, p.field.split(".table.")[-1]) for p in found]
    assert all(p.suggestion and p.rule for p in found)
    with pytest.raises((ProjectError, RefusalError)):
        built(page_project)


def test_a_refused_join_is_the_one_to_change(page_project: Path) -> None:
    """Each suggestion leads to a page that passes, never to the same refusal."""
    sales = "relationship(sales.product_id > products.product_id, true"
    two_way = semantic().replace(f"{sales}, 'one_way')", f"{sales})")
    [problem] = check(page_project, TABLE | SEVERAL, two_way)
    assert "sales.product_id > products.product_id as 'one_way'" in str(
        problem.suggestion
    )
    # The sales already filter one way, and the date is what both sides share.
    shared = semantic(
        extra=", relationship(collections.added > dates.day, true, 'one_way')"
    )
    [problem] = check(page_project, TABLE | SEVERAL, shared)
    assert "dates" in str(problem.suggestion)
    assert "sales.product_id" not in str(problem.suggestion)
