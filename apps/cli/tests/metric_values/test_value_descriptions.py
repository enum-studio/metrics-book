"""`value_descriptions`: what a stored value means, from a dbt column or
metric_values.yml, as the page catalog carries it."""

import json
from pathlib import Path

import pytest

from metrics_book.checks.value_descriptions import findings
from metrics_book.page_catalog import named_fields, value_descriptions
from metrics_book.project.metric_values import read_metric_values
from metrics_book.project.value_descriptions import (
    as_stored,
    passes_through,
    problems,
    text_problem,
    usable,
)
from metrics_book.semantic_rules.aml import read_repo

AML = """
Model orders {
  type: 'table'
  data_source_name: 'serve'
  table_name: 'orders'
  dimension status {
    label: 'Status' type: 'text' definition: @sql {{ #SOURCE.status }} ;;
  }
  dimension shown_status {
    label: 'Shown' type: 'text' definition: @sql lower(trim({{ #SOURCE.status }})) ;;
  }
  dimension size_band {
    label: 'Size' type: 'text'
    definition: @sql {{ case when #SOURCE.total > 100 then 'big' else 'small' end }} ;;
  }
  dimension secret {
    label: 'Secret' type: 'text' definition: @sql {{ #SOURCE.secret }} ;;
  }
  dimension launched {
    label: 'Launched' type: 'date' definition: @sql {{ #SOURCE.launched }} ;;
  }
}
"""
DBT = """
models:
  - name: orders
    columns:
      - name: status
        data_type: text
        meta:
          value_descriptions:
            Shipped: Every line has left the warehouse.
            Open: Nothing has shipped yet.
      - name: secret
        data_type: text
        meta:
          policy_tags: [pii]
          value_descriptions: {A: hidden}
"""


def project(root: Path, values: str = "") -> Path:
    (root / "semantic").mkdir()
    (root / "semantic" / "orders.model.aml").write_text(AML)
    (root / "transform" / "models").mkdir(parents=True)
    (root / "transform" / "models" / "orders.yml").write_text(DBT)
    (root / "stack.yml").write_text("")
    if values:
        (root / "semantic" / "metric_values.yml").write_text(values)
    return root


@pytest.mark.parametrize(
    ("definition", "column", "changes"),
    [
        ("{{ #SOURCE.status }}", "status", []),
        ('{{ #SOURCE."status" }}', "status", []),
        (None, "status", []),
        ("lower(trim({{ #SOURCE.status }}))", "status", ["lower", "trim"]),
        ("{{ cast(#SOURCE.status as varchar) }}", "status", []),
        ("{{ coalesce(#SOURCE.status, 'none') }}", "status", []),
        ("{{ #SOURCE.status }}::text", "status", []),
    ],
)
def test_a_column_passed_through_gives_its_values(
    definition: str | None, column: str, changes: list[str]
) -> None:
    assert passes_through(definition, "status") == (column, changes)


@pytest.mark.parametrize(
    "definition",
    [
        "{{ case when #SOURCE.a then 'x' end }}",
        "{{ #SOURCE.a || #SOURCE.b }}",
        "{{ coalesce(#SOURCE.a, #SOURCE.b) }}",
        "{{ substr(#SOURCE.a, 1, 2) }}",
        "lower({{ #SOURCE.a }}) || upper({{ #SOURCE.b }})",
        "{{ #SOURCE.a }}::text || {{ #SOURCE.b }}",
        "{{ #SOURCE.a }}::timestamp with time zone",
        "cast({{ #SOURCE.a }} as varchar(10)) || cast({{ #SOURCE.b }} as varchar(10))",
    ],
)
def test_a_worked_out_dimension_has_no_column(definition: str) -> None:
    assert passes_through(definition, "x") is None


def test_keys_follow_the_case_a_dimension_stores() -> None:
    assert as_stored({"Shipped": "Out."}, ["lower", "trim"]) == {"shipped": "Out."}


@pytest.mark.parametrize(
    ("declared", "said"),
    [
        ("text", "map"),
        ({"": "x"}, "key"),
        ({1: "x"}, "key"),
        ({"a": ""}, "not empty"),
        ({"a": 4}, "is text"),
        ({"a": "x" * 301}, "300"),
        ({"a": "two\nlines"}, "line breaks"),
        ({"a": " padded"}, "space around"),
    ],
)
def test_a_description_nobody_could_read_is_refused(
    declared: object, said: str
) -> None:
    (_, _, reason), *_ = problems(declared)
    assert said in reason


def test_only_what_passes_is_used() -> None:
    assert usable({"a": "ok", "b": "", 1: "x"}) == {"a": "ok"}


def test_a_yaml_boolean_key_is_refused_never_read_as_text() -> None:
    assert usable({True: "Yes it is."}) == {}
    assert [kind for _, kind, _ in problems({False: "No."})] == ["unquoted"]
    assert problems({"false": "No."}) == []


def test_a_column_describes_at_most_200_values() -> None:
    many = {f"v{each}": "x" for each in range(201)}
    assert problems(many) != []
    assert usable(many) == {}


def test_a_dimension_reads_the_column_it_passes_through(tmp_path: Path) -> None:
    root = project(tmp_path)
    blocks = read_repo(root / "semantic")

    got = value_descriptions(root, {}, blocks)

    assert got["orders.status"] == {
        "Shipped": "Every line has left the warehouse.",
        "Open": "Nothing has shipped yet.",
    }
    assert got["orders.shown_status"] == {
        "shipped": "Every line has left the warehouse.",
        "open": "Nothing has shipped yet.",
    }
    assert "orders.size_band" not in got
    assert "orders.launched" not in got


def test_a_tagged_column_gives_no_description_to_a_page(tmp_path: Path) -> None:
    (tmp_path / "access").mkdir()
    (tmp_path / "access" / "policy_tags.yml").write_text(
        "tags:\n  pii:\n    description: d\n    applies_when: a\n"
        "    examples: [e]\n    mask: sha256\n    aggregates: count_only\n"
    )
    root = project(tmp_path)

    got = value_descriptions(root, {}, read_repo(root / "semantic"))

    assert "orders.secret" not in got
    assert "orders.status" in got


def test_a_worked_out_dimension_takes_the_declaration(tmp_path: Path) -> None:
    root = project(
        tmp_path, "value_descriptions:\n  orders.size_band: {big: Over 100.}\n"
    )
    blocks = read_repo(root / "semantic")
    values = read_metric_values(root / "semantic")

    got = value_descriptions(root, values, blocks)
    entry = next(
        each
        for each in named_fields(values, blocks, got)
        if each["field"] == "orders.size_band"
    )

    assert entry["descriptions"] == {"big": "Over 100."}
    assert json.dumps(entry)


def test_a_catalog_field_without_descriptions_stays_as_it_was(tmp_path: Path) -> None:
    root = project(tmp_path)
    blocks = read_repo(root / "semantic")

    assert named_fields({}, blocks, {}) == []


def codes_of(root: Path) -> list[tuple[str, object]]:
    return [(str(f["code"]), f["value"]) for f in findings(root)]


def test_a_clean_project_has_no_finding(tmp_path: Path) -> None:
    assert (
        codes_of(
            project(
                tmp_path, "value_descriptions:\n  orders.size_band: {big: Over 100.}\n"
            )
        )
        == []
    )


def test_a_policy_tag_refuses_the_description_of_its_values(tmp_path: Path) -> None:
    from metrics_book.checks.policy_tags import findings as tag_findings

    (tmp_path / "access").mkdir()
    (tmp_path / "access" / "policy_tags.yml").write_text(
        "tags:\n  pii:\n    description: d\n    applies_when: a\n"
        "    examples: [e]\n    mask: sha256\n    aggregates: count_only\n"
    )
    root = project(tmp_path, "value_descriptions:\n  orders.secret: {A: Hidden.}\n")

    refused = [
        f for f in tag_findings(root) if "value_descriptions_tagged" in str(f["code"])
    ]

    assert [str(f["value"]) for f in refused] == ["orders.secret", "orders.secret"]


def test_two_sources_are_refused(tmp_path: Path) -> None:
    root = project(tmp_path, "value_descriptions:\n  orders.status: {Open: Again.}\n")
    (finding,) = findings(root)

    assert finding["code"] == "value_descriptions.two_sources"
    assert "orders.status" in str(finding["suggestion"])


def test_an_unknown_field_and_a_date_are_refused(tmp_path: Path) -> None:
    root = project(
        tmp_path,
        "value_descriptions:\n  orders.statuz: {a: b}\n  orders.launched: {a: b}\n",
    )

    assert [c for c, _ in codes_of(root)] == [
        "value_descriptions.not_text",
        "value_descriptions.unknown_field",
    ]


def test_bad_text_on_a_column_and_in_the_file_is_refused(tmp_path: Path) -> None:
    root = project(tmp_path, "value_descriptions:\n  orders.size_band: {big: ''}\n")
    yml = root / "transform" / "models" / "orders.yml"
    yml.write_text(
        yml.read_text().replace("Open: Nothing", f"Open: {'x' * 301} Nothing")
    )

    assert {c for c, _ in codes_of(root)} == {"value_descriptions.text"}


def test_two_keys_that_read_the_same_are_refused_with_both_named(
    tmp_path: Path,
) -> None:
    root = project(tmp_path)
    models = root / "transform" / "models" / "orders.yml"
    models.write_text(
        DBT.replace(
            "            Open: Nothing has shipped yet.\n",
            "            Open: Nothing has shipped yet.\n"
            "            open: Not shipped.\n",
        )
    )

    refused = [
        f for f in findings(root) if f["code"] == "value_descriptions.key_collision"
    ]

    assert [f["field"] for f in refused] == ["orders.shown_status"]
    assert "Open" in str(refused[0]["value"]) and "open" in str(refused[0]["value"])


def test_a_hidden_dimension_and_a_number_column_are_refused(tmp_path: Path) -> None:
    root = project(tmp_path, "value_descriptions:\n  orders.hidden_code: {A: x.}\n")
    (root / "semantic" / "orders.model.aml").write_text(
        AML.replace(
            "  dimension launched {",
            "  dimension hidden_code {\n    label: 'H' type: 'text' hidden: true\n"
            "    definition: @sql {{ #SOURCE.hidden_code }} ;;\n  }\n"
            "  dimension quantity {\n    label: 'Q' type: 'number'\n"
            "    definition: @sql {{ #SOURCE.quantity }} ;;\n  }\n"
            "  dimension launched {",
        )
    )
    (root / "transform" / "models" / "orders.yml").write_text(
        DBT + "      - name: quantity\n        meta:\n"
        "          value_descriptions: {'1': One.}\n"
    )

    codes = sorted(str(f["code"]) for f in findings(root))

    assert "value_descriptions.hidden" in codes
    assert "value_descriptions.not_text" in codes


def test_a_bad_key_in_a_column_is_refused_with_its_own_code(tmp_path: Path) -> None:
    root = project(tmp_path)
    models = root / "transform" / "models" / "orders.yml"
    models.write_text(
        DBT.replace(
            "            Open: Nothing has shipped yet.\n",
            "            Open: Nothing has shipped yet.\n            true: Said yes.\n",
        ).replace("value_descriptions: {A: hidden}", "value_descriptions: [A]")
    )

    refused = {str(f["code"]): f for f in findings(root)}

    assert "value_descriptions.unquoted_key" in refused
    assert "value_descriptions.shape" in refused
    assert "quotes" in str(refused["value_descriptions.unquoted_key"]["suggestion"])


def test_text_that_hides_or_reorders_is_refused() -> None:
    for mark in (
        "\u200b",
        "\u202e",
        "\u2066",
        "\x85",
        "\x9f",
        "\u2028",
        "\u2029",
        "\u061c",
        "\u2060",
        "\ufeff",
    ):
        assert text_problem(f"Open{mark}ed") is not None


def test_a_dimension_a_dataset_writes_lists_that_dataset_alone(tmp_path: Path) -> None:
    (tmp_path / "semantic").mkdir()
    (tmp_path / "semantic" / "shop.aml").write_text(
        """
Model shop {
  type: 'table'
  data_source_name: 'serve'
  table_name: 'shop'
}
Dataset shop {
  data_source_name: 'serve'
  models: [shop]
  dimension band {
    label: 'Band' type: 'text' definition: @sql {{ 'big' }} ;;
  }
}
Dataset other {
  data_source_name: 'serve'
  models: [shop]
}
"""
    )
    blocks = read_repo(tmp_path / "semantic")
    described = {"shop.band": {"big": "Over 100."}}

    entries = named_fields({}, blocks, described)

    held = [each for each in entries if each["field"] == "shop.band"]
    # One entry, for the dataset that wrote it; `other` reads nothing of it.
    assert [each["datasets"] for each in held] == [["shop"]]


def test_a_link_to_a_metric_is_warned_about(tmp_path: Path) -> None:
    root = project(
        tmp_path,
        "value_descriptions:\n  orders.size_band:\n"
        '    big: "See [sales](/catalog/metrics/sales/net_sales)."\n'
        '    small: "See [[net_sales]]."\n    none: "Plain [1]."\n',
    )
    found = [f for f in findings(root) if f["code"] == "value_descriptions.link"]
    assert [(f["value"], f["severity"]) for f in found] == [
        ("big", "warning"),
        ("small", "warning"),
    ]
