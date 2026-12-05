"""The cross-dataset row guard sees every join anfra 0.24.0 accepts.

A row permission on one table reaches every table a join ties to it, and a
dataset that exposes such a table without the same permission is refused
(validate_row_policy_sources). A join the AML reader skipped would leave that
second dataset publishing every row. So the reader reads each inline form the
pinned anfra accepts, and refuses any relationship(...) it cannot read.

What anfra 0.24.0 accepts, from `anfra validate` and `anfra show` on the pinned
image: the operators >, -, <, =, ==, >=, <= and !=, with spaces around the dots
of a field, and active and direction as positional or named arguments. It shows
> as many_to_one and every other one as one_to_one.
"""

from pathlib import Path

import pytest

from metrics_book.dataset_catalog import catalog_json
from metrics_book.semantic_rules.__main__ import run_rules
from metrics_book.semantic_rules.aml import (
    AmlJoinUnreadError,
    AmlReadError,
    read_repo,
)

MODELS = """Model orders {
  table_name: 'marts.orders'
  dimension country { type: 'text' }
  dimension order_id { type: 'text' primary_key: true }
}
Model countries {
  table_name: 'marts.countries'
  dimension country { type: 'text' primary_key: true }
}
"""
MANY_TO_MANY = """Model promos {
  table_name: 'marts.promos'
  dimension promo_id { type: 'text' primary_key: true }
  dimension country { type: 'text' }
}
Relationship order_promo {
  type: 'many_to_many'
  from: r(orders.order_id)
  to: r(promos.promo_id)
  match: @aql orders.order_id == promos.promo_id ;;
}
"""
OPERATORS = (">", "-", "<", "=", "==", ">=", "<=", "!=")


def project(tmp_path: Path, models: list[str], join: str, rule: str, leak: str) -> Path:
    semantic = tmp_path / "semantic"
    semantic.mkdir()
    (semantic / "models.aml").write_text(MODELS + MANY_TO_MANY)
    (semantic / "sales.dataset.aml").write_text(
        f"""Dataset sales {{
  models: [{", ".join(models)}]
  relationships: [
    {join},
  ]
  permission markets {{
    field: r({rule})
    operator: 'matches_user_attribute'
    value: 'markets'
  }}
}}
"""
    )
    (semantic / "leak.dataset.aml").write_text(f"Dataset leak {{ models: [{leak}] }}")
    return tmp_path


# (the join, the table whose row rule it carries, the table it must reach)
LEAKS = [
    # A rule on the one side of > reaches the many side.
    ("orders.country > countries.country", "countries", "orders"),
    ("orders . country > countries . country", "countries", "orders"),
    ("orders. country > countries .country", "countries", "orders"),
    ("orders.country /* the key */ > countries.country", "countries", "orders"),
    # Every other operator is one_to_one on anfra: either side reaches the other.
    *(
        (f"{left}.country {operator} {right}.country", rule, leak)
        for operator in OPERATORS[1:]
        for left, right in (("orders", "countries"), ("countries", "orders"))
        for rule, leak in (("countries", "orders"), ("orders", "countries"))
    ),
    ("countries . country = orders . country", "countries", "orders"),
    ("orders . country = countries . country", "orders", "countries"),
]
ARGUMENTS = [
    "true",
    "false",
    "active: true",
    "active : false",
    "true, 'one_way'",
    "true, direction: 'one_way'",
    "direction: 'one_way', active: true",
    "true,",
]


@pytest.mark.parametrize(("join", "rule", "leak"), LEAKS)
def test_a_dataset_beside_a_row_rule_across_any_join_is_refused(
    tmp_path: Path, join: str, rule: str, leak: str
) -> None:
    root = project(
        tmp_path,
        ["orders", "countries"],
        f"relationship({join}, true)",
        f"{rule}.country",
        leak,
    )
    # The catalog the api serves from, and the rules mb check runs.
    with pytest.raises(AmlReadError, match=rf"exposes marts\.{leak}"):
        catalog_json(root)
    with pytest.raises(AmlReadError, match=rf"exposes marts\.{leak}"):
        run_rules(root / "semantic")


@pytest.mark.parametrize("arguments", ARGUMENTS)
@pytest.mark.parametrize("operator", ["=", "<", "-"])
def test_every_argument_form_keeps_the_join_in_the_guard(
    tmp_path: Path, operator: str, arguments: str
) -> None:
    root = project(
        tmp_path,
        ["orders", "countries"],
        f"relationship(orders.country {operator} countries.country, {arguments})",
        "orders.country",
        "countries",
    )
    with pytest.raises(AmlReadError, match=r"exposes marts\.countries"):
        catalog_json(root)


@pytest.mark.parametrize(
    ("rule", "leak"), [("promos.country", "orders"), ("orders.country", "promos")]
)
@pytest.mark.parametrize("arguments", ["true", "active: true", "true, 'one_way'"])
def test_a_many_to_many_join_scopes_both_tables(
    tmp_path: Path, rule: str, leak: str, arguments: str
) -> None:
    root = project(
        tmp_path,
        ["orders", "promos"],
        f"relationship(order_promo, {arguments})",
        rule,
        leak,
    )
    with pytest.raises(AmlReadError, match=rf"exposes marts\.{leak}"):
        catalog_json(root)


@pytest.mark.parametrize(
    "join",
    [
        # Operators anfra refuses, or accepts but the reader does not model.
        "relationship(orders.country <> countries.country, true)",
        "relationship(orders.country -> countries.country, true)",
        "relationship(orders.country = = countries.country, true)",
        "relationship(orders.country > = countries.country, true)",
        "relationship(orders.country + countries.country, true)",
        # Fields the reader cannot name for certain.
        "relationship(orders country > countries.country, true)",
        "relationship(orders.country > countries, true)",
        "relationship(a.orders.country > countries.country, true)",
        "relationship((orders.country > countries.country), true)",
        "relationship(orders.country > 'countries.country', true)",
        # Arguments anfra refuses.
        "relationship(orders.country > countries.country)",
        "relationship(orders.country > countries.country, 'one_way')",
        "relationship(orders.country > countries.country, true, 'sideways')",
        "relationship(orders.country > countries.country, active: 1)",
        "relationship(orders.country > countries.country, true, 'one_way', true)",
        "relationship(orders.country > countries.country, active: true, true)",
        "relationship(orders.country > countries.country, other: true)",
        "relationship(orders.country > countries.country, true, active: true)",
        "relationship(orders.country > countries.country, true,,)",
        "relationship(order_promo)",
        "relationship(order_promo, direction: 'one_way')",
        # Not a relationship call at all.
        "relationship",
        "orders.country > countries.country",
    ],
)
def test_a_join_the_reader_cannot_read_is_refused_not_skipped(
    tmp_path: Path, join: str
) -> None:
    root = project(
        tmp_path, ["orders", "countries"], join, "countries.country", "countries"
    )
    with pytest.raises(AmlJoinUnreadError) as refused:
        read_repo(root / "semantic")
    assert refused.value.code == "aml_join_unread"
    assert refused.value.field == "relationships"
    assert "relationship(a.x > b.y, true)" in refused.value.suggestion
    assert str(refused.value).startswith(f"{root / 'semantic' / 'sales.dataset.aml'}:")
    with pytest.raises(AmlJoinUnreadError):
        catalog_json(root)
    with pytest.raises(AmlJoinUnreadError):
        run_rules(root / "semantic")


@pytest.mark.parametrize(
    ("join", "read"),
    [
        (
            "relationship(orders . country > countries . country, active: false)",
            ("orders", "country", "countries", "country", False, "two_way", ">"),
        ),
        (
            "relationship(countries.country == orders.country, true, 'one_way')",
            ("countries", "country", "orders", "country", True, "one_way", "=="),
        ),
        (
            "relationship(orders.country != countries.country, direction: "
            "'one_way', active: true,)",
            ("orders", "country", "countries", "country", True, "one_way", "!="),
        ),
    ],
)
def test_the_reader_reads_each_form_as_anfra_shows_it(
    tmp_path: Path, join: str, read: tuple[object, ...]
) -> None:
    root = project(
        tmp_path, ["orders", "countries"], join, "countries.country", "countries"
    )
    (sales,) = [b for b in read_repo(root / "semantic") if b.name == "sales"]
    assert sales.relationships == (read,)
