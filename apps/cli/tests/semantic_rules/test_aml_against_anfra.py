"""The reader and anfra 0.13.3 agree on a small repo, as `anfra show` gives it.

Needs docker and the pinned image; the test fails, never skips, without them.
"""

from pathlib import Path
from typing import Any

from metrics_book.anfra_check.check import CORE_ANFRA_SETTINGS
from metrics_book.semantic_rules.aml import AmlBlock, AmlField, read_repo

from .semantic_rules_support import (
    DATA_SOURCES,
    anfra_answer,
    anfra_show,
    write_files,
)

ORDERS = r"""// Placed orders; a { here and a 'quote there are comments.
@tag('template:ecommerce@1')
Model orders {
  type: 'table'
  label: 'Orders'
  description: '''
    One row per order.{TRAILING_SPACES}

      Placed orders only.
  '''
  data_source_name: 'serve'
  table_name: '"marts"."orders"'

  @tag('term')
  dimension order_id {
    label: "The order's id"
    type: 'text'
    primary_key: true
    description: 'The id of the order, \'O-\' and a number.'
    definition: @sql {{ #SOURCE.order_id }};;
  }
  dimension customer_id {
    label: 'Customer id'
    type: 'text'
    hidden: true /* the join key */
    definition: @sql {{ #SOURCE.customer_id }};;
  }
  @tag('unit:money')
  measure total_net_sales {
    label: 'Total net sales'
    type: 'number'
    hidden: true
    definition: @sql sum({{ #SOURCE.net_sales }});;
    aggregation_type: 'custom'
  }
}
"""
# anfra keeps a line's trailing spaces; a token here keeps them out of the source.
ORDERS = ORDERS.replace("{TRAILING_SPACES}", "  ")
CUSTOMERS = """\
Model customers {
  type: 'table'
  data_source_name: 'serve'
  table_name: '"marts"."customers"'

  dimension customer_id {
    label: 'Customer id'
    type: 'text'
    primary_key: true
    definition: @sql {{ #SOURCE.customer_id }};;
  }
  measure number_of_customers {
    label: 'Number of customers'
    type: 'number'
    description: "Customers who ordered."
    definition: @sql count(distinct {{ #SOURCE.customer_id }});;
    aggregation_type: 'custom'
  }
}
"""
SALES = """\
@tag('template:ecommerce@1')
Dataset sales {
  label: 'Sales'
  description: '''
    Orders and the customers who placed them.
  '''
  data_source_name: 'serve'
  models: [orders, customers]
  relationships: [relationship(orders.customer_id > customers.customer_id, true)]

  @tag('domain:sales')
  metric total_net_sales {
    label: 'Total net sales'
    type: 'number'
    description: '''
      **Definition:** Net sales. Also called Revenue.
      **When to use:** Compare sales.
      **Formula:** Sum net amounts.
    '''
    definition: @aql orders.total_net_sales ;;
  }
}
"""
CUSTOMER_COUNT = """\
Dataset customer_count {
  data_source_name: 'serve'
  models: [customers]
  relationships: []

  metric number_of_customers {
    label: 'Number of customers'
    type: 'number'
    definition: @aql customers.number_of_customers ;;
  }
}
"""


def reader_field(field: AmlField) -> tuple[Any, ...]:
    return (field.name, field.label, field.description, field.kind, field.hidden)


def anfra_field(field: dict[str, Any]) -> tuple[Any, ...]:
    description = field.get("description")
    return (field["name"], field["label"], description, field["role"], field["hidden"])


def as_reader(dataset: AmlBlock, models: dict[str, AmlBlock]) -> dict[str, Any]:
    return {
        "label": dataset.label,
        "description": dataset.description,
        "metrics": [reader_field(f) for f in dataset.fields if f.kind == "metric"],
        "models": {
            name: (
                models[name].label,
                models[name].description,
                [reader_field(f) for f in models[name].fields],
            )
            for name in dataset.models
        },
    }


def as_anfra(shown: dict[str, Any]) -> dict[str, Any]:
    return {
        "label": shown.get("label"),
        "description": shown.get("description"),
        "metrics": [anfra_field(f) for f in shown["metrics"]],
        "models": {
            m["name"]: (
                m.get("label"),
                m.get("description"),
                [anfra_field(f) for f in m["fields"]],
            )
            for m in shown["models"]
        },
    }


def test_the_reader_and_anfra_agree_on_every_dataset(
    tmp_path: Path, anfra_tool: str
) -> None:
    repo = write_files(
        tmp_path / "repo",
        {
            ".anfra/config.yml": CORE_ANFRA_SETTINGS,
            ".anfra/data_sources.yml": DATA_SOURCES,
            "models/orders.model.aml": ORDERS,
            "models/customers.model.aml": CUSTOMERS,
            "datasets/sales.dataset.aml": SALES,
            "datasets/customer_count.dataset.aml": CUSTOMER_COUNT,
        },
    )
    blocks = read_repo(repo)
    models = {block.name: block for block in blocks if block.kind == "model"}
    datasets = [block for block in blocks if block.kind == "dataset"]
    assert [dataset.name for dataset in datasets] == ["customer_count", "sales"]
    for dataset in datasets:
        shown = anfra_show(repo, dataset.name, anfra_tool)
        assert as_reader(dataset, models) == as_anfra(shown), dataset.name


def joinable_model(name: str, *columns: str) -> str:
    dimensions = "".join(
        f"  dimension {column} {{ label: '{column}' type: 'text'"
        f" definition: @sql {{{{ #SOURCE.{column} }}}};; }}\n"
        for column in columns
    )
    return (
        f"Model {name} {{\n  type: 'table'\n  data_source_name: 'serve'\n"
        f'  table_name: \'"marts"."{name}"\'\n{dimensions}}}\n'
    )


JOINS = """\
Relationship order_rate {
  type: 'many_to_many'
  from: r(orders.order_id)
  to: r(rates.rate_id)
  match: @aql
    orders.order_date >= rates.valid_from and orders.order_date < rates.valid_to
  ;;
}
Relationship order_shipment {
  type: 'many_to_one'
  from: r(orders.order_id)
  to: r(shipments.order_id)
  on { from: r(orders.warehouse_id) to: r(shipments.warehouse_id) }
}
"""
JOINED = """\
Dataset joined {
  data_source_name: 'serve'
  models: [orders, rates, shipments]
  relationships: [relationship(order_rate, true), relationship(order_shipment, true)]
}
"""


def test_anfra_compiles_an_interval_overlap_and_a_composite_key_join(
    tmp_path: Path, anfra_tool: str
) -> None:
    """The pinned anfra reads both standalone forms, so the reader may too."""
    repo = write_files(
        tmp_path / "repo",
        {
            ".anfra/config.yml": CORE_ANFRA_SETTINGS,
            ".anfra/data_sources.yml": DATA_SOURCES,
            "models/orders.model.aml": joinable_model(
                "orders", "order_id", "warehouse_id", "order_date"
            ),
            "models/rates.model.aml": joinable_model(
                "rates", "rate_id", "valid_from", "valid_to", "rate"
            ),
            "models/shipments.model.aml": joinable_model(
                "shipments", "order_id", "warehouse_id", "carrier"
            ),
            "datasets/joins.relationship.aml": JOINS,
            "datasets/joined.dataset.aml": JOINED,
        },
    )
    assert anfra_answer(repo, anfra_tool, "validate")["valid"] is True
    (joined,) = [b for b in read_repo(repo) if b.name == "joined"]
    assert [row[6] for row in joined.relationships] == ["many_to_many", ">"]

    def compiled(query: str) -> str:
        answer = anfra_answer(
            repo, anfra_tool, "query", "compile", "--dataset", "joined", query
        )
        return " ".join(str(answer["sql"]).split())

    overlap = compiled(
        "explore { dimensions { rates.rate } measures { n: count(orders.order_id) } }"
    )
    assert (
        '"orders"."order_date" >= "rates"."valid_from") AND '
        '("orders"."order_date" < "rates"."valid_to"' in overlap
    )
    composite = compiled(
        "explore { dimensions { shipments.carrier } "
        "measures { n: count(orders.order_id) } }"
    )
    assert (
        '"orders"."order_id" = "shipments"."order_id") AND '
        '("orders"."warehouse_id" = "shipments"."warehouse_id"' in composite
    )


# Every inline form the reader reads (row_policy_sources_security_test.py), and
# the cardinality the row guard gives it: only > names a many side.
INLINE = [
    ("orders.order_id > shipments.order_id, true", "many_to_one"),
    ("orders . order_id > shipments . order_id, active: false", "many_to_one"),
    ("orders. order_id > shipments .order_id, true, 'one_way'", "many_to_one"),
    *(
        (f"shipments.order_id {operator} orders.order_id, true", "one_to_one")
        for operator in ("-", "<", "=", "==", ">=", "<=", "!=")
    ),
    (
        "orders.order_id = shipments.order_id, direction: 'one_way', active: true,",
        "one_to_one",
    ),
]


def test_anfra_reads_each_inline_join_as_the_reader_does(
    tmp_path: Path, anfra_tool: str
) -> None:
    """The pinned anfra accepts every inline form the reader reads, with the
    same ends, active and direction, and shows only > as many_to_one."""
    datasets = {
        f"datasets/j{index}.dataset.aml": (
            f"Dataset j{index} {{\n  data_source_name: 'serve'\n"
            f"  models: [orders, shipments]\n"
            f"  relationships: [relationship({join})]\n}}\n"
        )
        for index, (join, _) in enumerate(INLINE)
    }
    repo = write_files(
        tmp_path / "repo",
        {
            ".anfra/config.yml": CORE_ANFRA_SETTINGS,
            ".anfra/data_sources.yml": DATA_SOURCES,
            "models/orders.model.aml": joinable_model("orders", "order_id"),
            "models/shipments.model.aml": joinable_model("shipments", "order_id"),
            **datasets,
        },
    )
    assert anfra_answer(repo, anfra_tool, "validate")["valid"] is True
    read = {b.name: b.relationships for b in read_repo(repo) if b.kind == "dataset"}
    for index, (_, cardinality) in enumerate(INLINE):
        ((source, source_field, target, target_field, active, direction, op),) = read[
            f"j{index}"
        ]
        (shown,) = anfra_show(repo, f"j{index}", anfra_tool)["relationships"]
        assert shown == {
            "from": f"{source}.{source_field}",
            "to": f"{target}.{target_field}",
            "type": cardinality,
            "active": active,
            "direction": direction,
        }, INLINE[index]
        assert (op == ">") == (cardinality == "many_to_one")
