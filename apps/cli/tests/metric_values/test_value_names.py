"""`value_names` in metric_values.yml: what a person reads for a stored value."""

from pathlib import Path

import pytest

from metrics_book.checks.metric_values import Finding, check_root
from metrics_book.page_catalog import named_fields
from metrics_book.semantic_rules.aml import read_repo

AML = """
Model products {
  type: 'table'
  data_source_name: 'serve'
  table_name: 'products'
  dimension category {
    label: 'Category' type: 'text' definition: @sql {{ #SOURCE.category }} ;;
  }
  dimension launched {
    label: 'Launched' type: 'date' definition: @sql {{ #SOURCE.launched }} ;;
  }
  dimension is_gift {
    label: 'Is gift' type: 'truefalse' definition: @sql {{ #SOURCE.is_gift }} ;;
  }
}
"""


def found(root: Path, names: str) -> list[Finding]:
    (root / "products.model.aml").write_text(AML)
    (root / "metric_values.yml").write_text(f"value_names:\n  {names}\n")
    return check_root(root)


@pytest.mark.parametrize(
    "names",
    [
        "products.category: {gift_card: Gifts & Cards, tv: TV}",
        "products.category: {tv: 'Skærme <stort> \"4K\"'}",
        f"products.category: {{tv: {'n' * 40}}}",
        "products.is_gift: {true: Gifts, false: Own use}",
        "products.category: {meta_ads: {name: Meta Ads, also_called: [Facebook]}}",
    ],
)
def test_a_name_is_any_plain_text(tmp_path: Path, names: str) -> None:
    assert found(tmp_path, names) == []


@pytest.mark.parametrize(
    ("names", "code", "field", "said"),
    [
        (
            "products.categori: {tv: TV}",
            "unknown_field",
            "value_names.products.categori",
            "products.category",
        ),
        (
            "products.launched: {soon: Soon}",
            "value_names_not_text",
            "value_names.products.launched",
            "Remove value_names.products.launched",
        ),
        (
            "products.is_gift: {true: Gifts, maybe: Unsure}",
            "value_names_not_text",
            "value_names.products.is_gift.maybe",
            "Name true and false",
        ),
        (
            "products.category: {gift_card: Gifts, present: ' gifts'}",
            "schema",
            "value_names.products.category.present",
            "schema",
        ),
        (
            "products.category: {tv: {name: TV}}",
            "schema",
            "value_names.products.category.tv",
            "schema",
        ),
        (
            "products.category: {tv: {also_called: [Telly]}}",
            "schema",
            "value_names.products.category.tv",
            "schema",
        ),
        (
            "products.category: {tv: {name: TV, also_called: []}}",
            "schema",
            "value_names.products.category.tv",
            "schema",
        ),
        (
            "products.category: {gift_card: Gifts, present: {name: GIFTS, "
            "also_called: [Presents]}}",
            "value_name_shared",
            "value_names.products.category.present",
            "Give gift_card or present another name",
        ),
        (
            "products.category: {gift_card: Gifts, present: GIFTS}",
            "value_name_shared",
            "value_names.products.category.present",
            "Give gift_card or present another name",
        ),
        (
            f"products.category: {{tv: {'n' * 41}}}",
            "schema",
            "value_names.products.category.tv",
            "schema",
        ),
        (
            'products.category: {tv: "T\\nV"}',
            "schema",
            "value_names.products.category.tv",
            "schema",
        ),
    ],
)
def test_names_nobody_could_use_are_refused(
    tmp_path: Path, names: str, code: str, field: str, said: str
) -> None:
    (finding,) = found(tmp_path, names)

    assert finding.code == f"metric_values.{code}"
    assert finding.field == field
    assert said in finding.suggestion


def tones(root: Path, declared: str) -> list[Finding]:
    (root / "products.model.aml").write_text(AML)
    (root / "metric_values.yml").write_text(f"value_tones:\n  {declared}\n")
    return check_root(root)


def test_tones_are_for_the_states_of_text_and_true_or_false(tmp_path: Path) -> None:
    assert tones(tmp_path, "products.category: {tv: bad, gift_card: fine}") == []
    assert tones(tmp_path, "products.is_gift: {true: fine, false: watch}") == []


@pytest.mark.parametrize(
    ("declared", "code", "field"),
    [
        (
            "products.launched: {2026: bad}",
            "value_tones_not_text",
            "value_tones.products.launched",
        ),
        (
            "products.is_gift: {maybe: watch}",
            "value_tones_not_text",
            "value_tones.products.is_gift.maybe",
        ),
        (
            "products.category: {tv: red}",
            "schema",
            "value_tones.products.category.tv",
        ),
    ],
)
def test_a_tone_that_says_nothing_is_refused(
    tmp_path: Path, declared: str, code: str, field: str
) -> None:
    (finding,) = tones(tmp_path, declared)

    assert (finding.code, finding.field) == (f"metric_values.{code}", field)


def test_an_order_travels_with_its_field_whatever_the_type(tmp_path: Path) -> None:
    (tmp_path / "products.model.aml").write_text(AML)
    values = {
        "value_order": {"products.launched": ["2026"], "products.category": ["tv"]},
        "value_tones": {"products.category": {"tv": "bad"}},
    }

    fields = named_fields(values, read_repo(tmp_path))

    assert [(each["field"], each["order"]) for each in fields] == [
        ("products.category", ["tv"]),
        ("products.launched", ["2026"]),
    ]
    assert [each.get("tones") for each in fields] == [{"tv": "bad"}, None]


def test_other_words_travel_beside_the_names(tmp_path: Path) -> None:
    (tmp_path / "products.model.aml").write_text(AML)
    values = {
        "value_names": {
            "products.category": {
                "tv": "TV",
                "meta_ads": {"name": "Meta Ads", "also_called": ["Facebook"]},
            }
        }
    }

    (field,) = named_fields(values, read_repo(tmp_path))

    assert field["names"] == {"tv": "TV", "meta_ads": "Meta Ads"}
    assert field["also_called"] == {"meta_ads": ["Facebook"]}


def test_a_dimension_over_the_keys_column_is_a_key_too(tmp_path: Path) -> None:
    """An order number stays as it is stored under the dimension's other name."""
    (tmp_path / "orders.model.aml").write_text("""
Model orders {
  type: 'table'
  data_source_name: 'serve'
  table_name: 'orders'
  dimension order {
    label: 'Order' type: 'text' definition: @sql {{ #SOURCE.order_id }};;
  }
  dimension order_id {
    label: 'Order ID' type: 'text' primary_key: true
    definition: @sql {{ #SOURCE.order_id }};;
  }
  dimension channel {
    label: 'Channel' type: 'text' definition: @sql {{ #SOURCE.channel }};;
  }
}
""")

    fields = named_fields({}, read_repo(tmp_path))

    assert [(each["field"], each["key"]) for each in fields] == [("orders.order", True)]
