"""Standalone `Relationship` blocks, and the datasets that name them.

AML writes an interval-overlap join (`many_to_many` with `match:`) and a
composite-key join (`on { from: to: }` pairs) as a block of its own, which a
dataset lists as `relationship(<name>, true)`. anfra 0.24.0 compiles both
(test_aml_against_anfra.py), so the reader accepts them.
"""

from pathlib import Path

import pytest
from cli_support import read_aml

from metrics_book.semantic_rules.aml import AmlBlock, AmlReadError, read_repo

from .semantic_rules_support import write_files

OVERLAP = """\
Relationship order_rate {
  type: 'many_to_many'
  from: r(orders.order_id)
  to: r(rates.rate_id)
  match: @aql
    orders.order_date >= rates.valid_from and orders.order_date < rates.valid_to
  ;;
}
"""
COMPOSITE = """\
Relationship order_shipment {
  type: 'many_to_one'
  from: r(orders.order_id)
  to: r(shipments.order_id)
  on { from: r(orders.warehouse_id) to: r(shipments.warehouse_id) }
}
"""


def dataset(*uses: str) -> str:
    return (
        "Dataset sales { models: [orders, rates, shipments] relationships: ["
        + ", ".join(uses)
        + "] }\n"
    )


def read_one(tmp_path: Path, files: dict[str, str]) -> tuple[AmlBlock, ...]:
    return read_repo(write_files(tmp_path, files))


def test_an_interval_overlap_relationship_reads_as_many_to_many(
    tmp_path: Path,
) -> None:
    (sales,) = read_one(
        tmp_path,
        {
            "order_rate.relationship.aml": OVERLAP,
            "sales.dataset.aml": dataset("relationship(order_rate, true)"),
        },
    )
    assert sales.relationships == (
        (
            "orders",
            "order_id",
            "rates",
            "rate_id",
            True,
            "two_way",
            "many_to_many",
        ),
    )
    (detail,) = sales.join_details
    assert detail.name == "order_rate"
    assert detail.match == (
        "orders.order_date >= rates.valid_from and orders.order_date < rates.valid_to"
    )
    assert detail.pairs == ()


def test_a_composite_key_relationship_keeps_its_extra_pairs(tmp_path: Path) -> None:
    (sales,) = read_one(
        tmp_path,
        {
            "joins.relationship.aml": COMPOSITE,
            "sales.dataset.aml": dataset(
                "relationship(order_shipment, false, 'one_way')"
            ),
        },
    )
    assert sales.relationships == (
        ("orders", "order_id", "shipments", "order_id", False, "one_way", ">"),
    )
    (detail,) = sales.join_details
    assert detail.index == 0
    assert detail.pairs == (("orders", "warehouse_id", "shipments", "warehouse_id"),)
    assert detail.match is None


def test_a_relationship_may_sit_in_the_datasets_own_file(tmp_path: Path) -> None:
    (sales,) = read_one(
        tmp_path,
        {
            "sales.dataset.aml": COMPOSITE
            + dataset("relationship(order_shipment, true)")
        },
    )
    assert [row[:4] for row in sales.relationships] == [
        ("orders", "order_id", "shipments", "order_id")
    ]


def test_inline_and_named_joins_keep_the_datasets_declaration_order(
    tmp_path: Path,
) -> None:
    (sales,) = read_one(
        tmp_path,
        {
            "joins.relationship.aml": OVERLAP + COMPOSITE,
            "sales.dataset.aml": dataset(
                "relationship(orders.a > shipments.b, true)",
                "relationship(order_rate, true)",
                "relationship(order_shipment, true)",
            ),
        },
    )
    assert [row[6] for row in sales.relationships] == [
        ">",
        "many_to_many",
        ">",
    ]
    assert [d.index for d in sales.join_details] == [1, 2]


@pytest.mark.parametrize(
    ("block", "message"),
    [
        (OVERLAP.replace("many_to_many", "sideways"), "type must be one of"),
        (OVERLAP.replace("  type: 'many_to_many'\n", ""), "needs a type"),
        (OVERLAP.replace("  to: r(rates.rate_id)\n", ""), "needs from and to"),
        (OVERLAP.replace("from: r(orders.order_id)", "from: orders.order_id"), "r\\("),
        (OVERLAP.replace("  match:", "  mismatch:"), "unknown property mismatch"),
        (
            OVERLAP.split("  match:")[0] + "}\n",
            "many_to_many needs a match condition",
        ),
        (
            COMPOSITE.replace("many_to_one", "many_to_many"),
            "many_to_many needs a match condition",
        ),
        (
            COMPOSITE.replace("  on {", "  match: @aql 1 = 1 ;;\n  on {"),
            "match belongs to many_to_many",
        ),
        (
            OVERLAP.replace("  match:", "  on { from: r(a.b) to: r(c.d) }\n  match:"),
            "on pairs belong to many_to_one",
        ),
        (
            COMPOSITE.replace("on { from: r(orders.warehouse_id) to: ", "on { to: "),
            "on needs from and to",
        ),
        ("@tag('x')\n" + COMPOSITE, "tags go before"),
        (COMPOSITE + COMPOSITE, "declared twice"),
    ],
)
def test_a_relationship_block_it_cannot_read_is_refused(
    tmp_path: Path, block: str, message: str
) -> None:
    write_files(tmp_path, {"joins.relationship.aml": block})
    with pytest.raises(AmlReadError, match=message):
        read_repo(tmp_path)


def test_a_relationship_name_declared_in_two_files_is_refused(tmp_path: Path) -> None:
    write_files(tmp_path, {"a.aml": COMPOSITE, "b.aml": COMPOSITE})
    with pytest.raises(AmlReadError, match="order_shipment is declared twice"):
        read_repo(tmp_path)


def test_a_dataset_naming_a_relationship_nobody_declares_is_refused(
    tmp_path: Path,
) -> None:
    write_files(tmp_path, {"sales.dataset.aml": dataset("relationship(absent, true)")})
    with pytest.raises(
        AmlReadError, match=r"sales\.dataset\.aml:1: .*absent.*no Relationship block"
    ):
        read_repo(tmp_path)


def test_reading_one_file_does_not_see_a_relationship_in_another(
    tmp_path: Path,
) -> None:
    write_files(
        tmp_path,
        {
            "joins.aml": COMPOSITE,
            "sales.aml": dataset("relationship(order_shipment, true)"),
        },
    )
    with pytest.raises(AmlReadError, match="no Relationship block"):
        read_aml(tmp_path / "sales.aml")


def test_relationship_config_is_still_refused(tmp_path: Path) -> None:
    write_files(
        tmp_path,
        {"sales.aml": "Dataset sales { relationships: [RelationshipConfig {}] }"},
    )
    with pytest.raises(AmlReadError, match="RelationshipConfig"):
        read_repo(tmp_path)
