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

It also accepts the operators + * / && || and |, which the reader refuses
(UNREAD_OPERATORS), so none of them can carry a join past the guard. `anfra
validate` refuses every other symbol tried: % ^ & <> -> => ~ ! <=> ** >> << . :
? =~ !~ ++ and --. The next anfra pin bump re-probes this fixed list, and the
operators in it stay refused until the reader and the guard model them.

Two more inputs anfra accepts and the guard cannot see through: a Model in a
folder the reader skips, and a model name in another case (`COUNTRIES.country`
against `Model countries`). The guard refuses a join end or a dataset model that
names no Model the reader read (row_guard_model_unread). Production never loads
a skipped folder: the anfra image's dockerignore holds the same names, and anfra
0.24.0 does not load a `.AML` file. A plain anfra repo loads target, logs,
node_modules and .claude, so a checkout run with `anfra serve` could.

anfra's compiled SQL on the pinned image decides the direction: a join written
`>` with direction two_way (the default) restricts the one side by a filter on
the many side, and with one_way it drops that filter. So a rule on the many side
of a two_way `>` reaches the one side.
"""

import json
from pathlib import Path

import pytest

from metrics_book.dataset_catalog import catalog_json
from metrics_book.semantic_rules.__main__ import main, run_rules
from metrics_book.semantic_rules.aml import (
    AmlFormUnsupportedError,
    AmlJoinUnreadError,
    AmlReadError,
    read_repo,
)
from metrics_book.semantic_rules.row_permissions import (
    RowGuardModelUnreadError,
    validate_row_policy_sources,
)
from metrics_book.templates.generated import GENERATED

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
# Accepted by `anfra validate` on 0.24.0, refused by the reader.
UNREAD_OPERATORS = ("+", "*", "/", "&&", "||", "|")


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
        *(
            f"relationship(orders.country {operator} countries.country, true)"
            for operator in UNREAD_OPERATORS
        ),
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


def folder_project(
    tmp_path: Path, folder: str, join: str, sales_models: str, leak_models: str
) -> Path:
    """countries and a row-ruled sales dataset in semantic/, orders in a folder."""
    semantic = tmp_path / "semantic"
    (semantic / folder).mkdir(parents=True)
    (semantic / "countries.aml").write_text(MODELS[MODELS.index("Model countries") :])
    (semantic / folder / "orders.aml").write_text(
        MODELS[: MODELS.index("Model countries")]
    )
    relationships = f"relationships: [\n    {join},\n  ]" if join else ""
    (semantic / "sales.dataset.aml").write_text(
        f"""Dataset sales {{
  models: [{sales_models}]
  {relationships}
  permission markets {{
    field: r(countries.country)
    operator: 'matches_user_attribute'
    value: 'markets'
  }}
}}
"""
    )
    (semantic / "leak.dataset.aml").write_text(
        f"Dataset leak {{ models: [{leak_models}] }}"
    )
    return tmp_path


def refused(error: RowGuardModelUnreadError, field: str, value: str) -> None:
    assert error.code == "row_guard_model_unread"
    assert (error.field, error.form) == (field, value)
    assert error.rule and error.suggestion
    assert f"{error.code}: {field}: {value}" in str(error)


@pytest.mark.parametrize("folder", sorted(GENERATED))
def test_a_join_to_a_model_in_a_folder_the_reader_skips_is_refused(
    tmp_path: Path, folder: str
) -> None:
    root = folder_project(
        tmp_path,
        folder,
        "relationship(orders.country > countries.country, true)",
        "orders, countries",
        "countries",
    )
    for read in (
        lambda: catalog_json(root),
        lambda: run_rules(root / "semantic"),
        lambda: validate_row_policy_sources(read_repo(root / "semantic")),
    ):
        with pytest.raises(RowGuardModelUnreadError) as error:
            read()
        refused(error.value, "relationships", "orders")
        assert error.value.path == root / "semantic" / "sales.dataset.aml"
        assert folder in error.value.suggestion


@pytest.mark.parametrize("folder", ["target", "logs", ".claude", ".agents"])
def test_the_reported_leak_through_a_skipped_folder_is_refused(
    tmp_path: Path, folder: str
) -> None:
    # A row-ruled sales dataset joined to a model nobody read, and a second
    # dataset that lists that model: the pair that passed `mb check` before.
    root = folder_project(
        tmp_path,
        folder,
        "relationship(orders.country > countries.country, true)",
        "orders, countries",
        "orders",
    )
    with pytest.raises(RowGuardModelUnreadError) as error:
        catalog_json(root)
    assert error.value.form == "orders"
    assert error.value.field in ("models", "relationships")


def test_a_dataset_model_no_file_declares_is_refused(tmp_path: Path) -> None:
    root = folder_project(
        tmp_path,
        "target",
        "",
        "countries",
        "orders",
    )
    with pytest.raises(RowGuardModelUnreadError) as error:
        catalog_json(root)
    refused(error.value, "models", "orders")
    assert error.value.path == root / "semantic" / "leak.dataset.aml"


@pytest.mark.parametrize(
    ("join", "value", "close"),
    [
        (
            "relationship(COUNTRIES.country = ORDERS.country, true)",
            "COUNTRIES",
            "countries",
        ),
        ("relationship(Orders.country > countries.country, true)", "Orders", "orders"),
        (
            "relationship(orders.country > Countries.country, true)",
            "Countries",
            "countries",
        ),
    ],
)
def test_a_join_end_in_another_case_is_refused_and_names_the_model(
    tmp_path: Path, join: str, value: str, close: str
) -> None:
    root = project(
        tmp_path, ["orders", "countries"], join, "countries.country", "countries"
    )
    for read in (
        lambda: catalog_json(root),
        lambda: run_rules(root / "semantic"),
    ):
        with pytest.raises(RowGuardModelUnreadError) as error:
            read()
        refused(error.value, "relationships", value)
        assert close in error.value.suggestion


def test_a_dataset_model_in_another_case_is_refused(tmp_path: Path) -> None:
    root = project(
        tmp_path,
        ["orders", "countries"],
        "relationship(orders.country > countries.country, true)",
        "countries.country",
        "ORDERS",
    )
    with pytest.raises(RowGuardModelUnreadError) as error:
        catalog_json(root)
    refused(error.value, "models", "ORDERS")
    assert "orders" in error.value.suggestion


def test_the_refusal_reaches_mb_check_with_code_field_value_and_suggestion(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (tmp_path / "stack.yml").write_text("format: 1")
    root = folder_project(
        tmp_path,
        "target",
        "relationship(orders.country > countries.country, true)",
        "orders, countries",
        "countries",
    )
    assert main([str(root / "semantic" / "sales.dataset.aml")]) == 1
    findings = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    (finding,) = findings
    assert (finding["code"], finding["field"], finding["value"]) == (
        "row_guard_model_unread",
        "relationships",
        "orders",
    )
    assert finding["rule"] and finding["suggestion"]


# A rule on the many side of a two_way > reaches the one side: anfra compiles a
# filter on orders.country into the countries query. With one_way it drops it.
TWO_WAY = [
    "true",
    "true, 'two_way'",
    "direction: 'two_way', active: true",
    "active: false",
]
BLOCK = """Relationship order_country {
  type: 'many_to_one'
  from: r(orders.country)
  to: r(countries.country)
}
"""


@pytest.mark.parametrize("arguments", TWO_WAY)
def test_a_rule_on_the_many_side_of_a_two_way_join_reaches_the_one_side(
    tmp_path: Path, arguments: str
) -> None:
    root = project(
        tmp_path,
        ["orders", "countries"],
        f"relationship(orders.country > countries.country, {arguments})",
        "orders.country",
        "countries",
    )
    with pytest.raises(AmlReadError, match=r"exposes marts\.countries"):
        catalog_json(root)
    with pytest.raises(AmlReadError, match=r"exposes marts\.countries"):
        run_rules(root / "semantic")


@pytest.mark.parametrize("direction", ["", ", 'two_way'", ", direction: 'two_way'"])
def test_a_relationship_block_defaults_to_two_way_and_scopes_both_ways(
    tmp_path: Path, direction: str
) -> None:
    root = project(
        tmp_path,
        ["orders", "countries"],
        f"relationship(order_country, true{direction})",
        "orders.country",
        "countries",
    )
    (root / "semantic" / "block.aml").write_text(BLOCK)
    with pytest.raises(AmlReadError, match=r"exposes marts\.countries"):
        catalog_json(root)


@pytest.mark.parametrize(
    "arguments",
    [
        "true, 'one_way'",
        "true, direction: 'one_way'",
        "direction: 'one_way', active: true",
    ],
)
def test_a_one_way_join_still_scopes_one_way_only(
    tmp_path: Path, arguments: str
) -> None:
    join = f"relationship(orders.country > countries.country, {arguments})"
    # The many side's rule stays off the one side: anfra drops the filter.
    root = project(
        tmp_path, ["orders", "countries"], join, "orders.country", "countries"
    )
    validate_row_policy_sources(read_repo(root / "semantic"))
    # The one side's rule still reaches the many side.
    other = tmp_path / "other"
    other.mkdir()
    root = project(other, ["orders", "countries"], join, "countries.country", "orders")
    with pytest.raises(AmlReadError, match=r"exposes marts\.orders"):
        catalog_json(root)


# What the Opus security review of the guard found beside the three gaps: the
# same table spelled another way, a model with no table to compare, a models
# list entry the reader dropped, a Model declared twice, and a composite key's
# extra pair naming a model nobody read.
SPELLINGS = ['"marts"."orders"', "MARTS.ORDERS", 'marts."Orders"', "db.marts.orders"]


@pytest.mark.parametrize("spelling", SPELLINGS)
def test_the_same_table_spelled_another_way_is_still_that_table(
    tmp_path: Path, spelling: str
) -> None:
    semantic = tmp_path / "semantic"
    semantic.mkdir()
    (semantic / "models.aml").write_text(
        MODELS
        + f"""Model o2 {{
  table_name: '{spelling}'
  dimension country {{ type: 'text' }}
}}
"""
    )
    (semantic / "sales.dataset.aml").write_text(
        """Dataset sales {
  models: [orders]
  permission markets {
    field: r(orders.country)
    operator: 'matches_user_attribute'
    value: 'markets'
  }
}
"""
    )
    (semantic / "leak.dataset.aml").write_text("Dataset leak { models: [o2] }")
    with pytest.raises(AmlReadError, match=r"exposes "):
        catalog_json(tmp_path)


def test_a_dataset_model_with_no_readable_table_is_refused(tmp_path: Path) -> None:
    semantic = tmp_path / "semantic"
    semantic.mkdir()
    (semantic / "models.aml").write_text(
        MODELS
        + """Model o2 {
  type: 'query'
  dimension country { type: 'text' }
}
"""
    )
    (semantic / "sales.dataset.aml").write_text(
        """Dataset sales {
  models: [orders]
  permission markets {
    field: r(orders.country)
    operator: 'matches_user_attribute'
    value: 'markets'
  }
}
"""
    )
    (semantic / "leak.dataset.aml").write_text("Dataset leak { models: [o2] }")
    with pytest.raises(RowGuardModelUnreadError) as error:
        catalog_json(tmp_path)
    refused(error.value, "models", "o2")
    assert "schema.name" in error.value.suggestion


@pytest.mark.parametrize("entry", ["'orders'", '"orders"', "orders as o"])
def test_a_models_list_entry_the_reader_cannot_name_is_refused(
    tmp_path: Path, entry: str
) -> None:
    root = project(
        tmp_path,
        ["orders", "countries"],
        "relationship(orders.country > countries.country, true)",
        "countries.country",
        f"countries, {entry}",
    )
    with pytest.raises(AmlFormUnsupportedError) as error:
        catalog_json(root)
    # Quotes are refused by the reader; `orders as o` reads as the names orders,
    # as and o, and the guard refuses the two it has no Model for.
    assert error.value.field == "models"
    assert error.value.code in ("aml_form_unsupported", "row_guard_model_unread")


def test_a_model_declared_twice_is_refused(tmp_path: Path) -> None:
    root = project(
        tmp_path,
        ["orders", "countries"],
        "relationship(orders.country > countries.country, true)",
        "countries.country",
        "countries",
    )
    (root / "semantic" / "again.aml").write_text(
        "Model orders {\n  table_name: 'marts.other'\n"
        "  dimension country { type: 'text' }\n}\n"
    )
    with pytest.raises(RowGuardModelUnreadError) as error:
        catalog_json(root)
    refused(error.value, "models", "orders")
    assert "once" in error.value.suggestion


def test_a_composite_keys_extra_pair_must_name_a_model_the_reader_read(
    tmp_path: Path,
) -> None:
    root = project(
        tmp_path,
        ["orders", "countries"],
        "relationship(order_country, true)",
        "countries.country",
        "countries",
    )
    (root / "semantic" / "block.aml").write_text(
        """Relationship order_country {
  type: 'many_to_one'
  from: r(orders.country)
  to: r(countries.country)
  on { from: r(ghosts.region) to: r(countries.country) }
}
"""
    )
    with pytest.raises(RowGuardModelUnreadError) as error:
        catalog_json(root)
    refused(error.value, "relationships", "ghosts")


def test_a_pair_naming_a_third_model_is_refused(tmp_path: Path) -> None:
    root = project(
        tmp_path,
        ["orders", "countries", "promos"],
        "relationship(order_country, true)",
        "countries.country",
        "countries",
    )
    (root / "semantic" / "block.aml").write_text(
        """Relationship order_country {
  type: 'many_to_one'
  from: r(orders.country)
  to: r(countries.country)
  on { from: r(promos.country) to: r(countries.country) }
}
"""
    )
    with pytest.raises(RowGuardModelUnreadError) as error:
        catalog_json(root)
    refused(error.value, "relationships", "promos")
    assert "own two models" in error.value.suggestion


def test_a_join_end_with_no_readable_table_is_refused(tmp_path: Path) -> None:
    root = project(
        tmp_path,
        ["countries"],
        "relationship(orders.country > countries.country, true)",
        "countries.country",
        "countries",
    )
    (root / "semantic" / "models.aml").write_text(
        MODELS.replace("table_name: 'marts.orders'", "type: 'query'") + MANY_TO_MANY
    )
    with pytest.raises(RowGuardModelUnreadError) as error:
        catalog_json(root)
    refused(error.value, "relationships", "orders")
    assert "schema.name" in error.value.suggestion
