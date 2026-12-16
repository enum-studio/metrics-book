"""The AML reader: what it takes from AML text, and what it refuses."""

from collections.abc import Callable
from pathlib import Path

import pytest

from metrics_book.semantic_rules.aml import (
    AmlBlock,
    AmlReadError,
    metric_references,
    read_repo,
    tokenize,
)

from .semantic_rules_support import write_files

Read = Callable[[str], tuple[AmlBlock, ...]]


def test_metric_references_skip_aliases_functions_strings_and_comments() -> None:
    assert metric_references(
        """total: order_count(net_sales)
        + 'quoted_metric' + \"another_quoted_metric\"
        // commented_metric
        /* also_commented_metric */
        """,
        {
            "total",
            "order_count",
            "net_sales",
            "quoted_metric",
            "another_quoted_metric",
            "commented_metric",
            "also_commented_metric",
        },
    ) == {"net_sales"}


MODEL = r"""// A comment with a { brace and a 'quote.
@tag('domain:sales')
@tag('template:ecommerce@1')
Model orders {
  type: 'table'
  label: "Orders" /* a } brace, a " and a ' in a block comment */
  description: '''
    One row per order.

      Placed orders only.
  '''
  table_name: '"marts"."orders"'
  data_source_name: 'warehouse'

  @tag('term')
  dimension order_id {
    label: 'The order id'
    type: 'text'
    primary_key: true
    definition: @sql {{ #SOURCE.order_id }};;
  }
  @tag('unit:money')
  @tag('currency')
  measure total_net {
    label: 'Total net'
    type: 'number'
    hidden: true
    definition: @sql
      sum(case when a = ';' then 1 else 0 end) -- } and ; inside
    ;;
  }
}
"""


def test_a_model_and_its_fields_carry_the_tags_before_them(read: Read) -> None:
    (model,) = read(MODEL)
    assert (model.kind, model.name, model.label, model.models) == (
        "model",
        "orders",
        "Orders",
        (),
    )
    assert model.tags == ("domain:sales", "template:ecommerce@1")
    assert (model.table_name, model.data_source_name) == (
        '"marts"."orders"',
        "warehouse",
    )
    order_id, total = model.fields
    assert (order_id.kind, order_id.owner, order_id.type) == (
        "dimension",
        "orders",
        "text",
    )
    assert (order_id.tags, order_id.primary_key, order_id.hidden) == (
        ("term",),
        True,
        False,
    )
    assert (total.kind, total.tags, total.hidden) == (
        "measure",
        ("unit:money", "currency"),
        True,
    )


def test_a_block_runs_from_its_first_tag_to_its_closing_brace(read: Read) -> None:
    (model,) = read(MODEL)
    order_id, total = model.fields
    assert (model.start_line, model.end_line) == (2, 32)
    assert (order_id.start_line, order_id.end_line) == (15, 21)
    assert (total.start_line, total.end_line) == (22, 31)


def test_a_heredoc_runs_to_the_double_semicolon_past_semicolons_and_braces(
    read: Read,
) -> None:
    order_id, total = read(MODEL)[0].fields
    assert order_id.definition == "{{ #SOURCE.order_id }}"
    assert total.definition == (
        "sum(case when a = ';' then 1 else 0 end) -- } and ; inside"
    )
    assert not (order_id.aql or total.aql)


def test_strings_come_in_three_forms_with_escapes(read: Read) -> None:
    (model,) = read(
        r"""Model m {
  label: 'it\'s'
  description: "say \"hi\"\tthen \\ go"
  dimension d {
    label: '''It's "quoted"'''
  }
}
"""
    )
    assert model.label == "it's"
    assert model.description == 'say "hi"\tthen \\ go'
    assert model.fields[0].label == 'It\'s "quoted"'


def test_a_description_loses_its_common_indent_and_its_outer_blank_lines(
    read: Read,
) -> None:
    (model,) = read(MODEL)
    assert model.description == "One row per order.\n\n  Placed orders only."


def test_text_on_the_opening_line_leaves_the_indent_of_the_rest(read: Read) -> None:
    (model,) = read("Model m {\n  description: '''Here.\n    Indented.\n  Less.'''}\n")
    assert model.description == "Here.\n    Indented.\n  Less."


def test_a_dataset_lists_its_models_relationships_and_row_rules(
    read: Read,
) -> None:
    (dataset,) = read(
        """\
Dataset sales {
  label: 'Sales'
  models: [orders, customers,]
  relationships: [
    relationship(orders.customer_id > customers.id, true, 'one_way'), // a comment
  ]
  permission only_mine {
    field: r(orders.channel)
    operator: 'matches_user_attribute'
    value: 'channels'
  }
  @tag('domain:sales')
  metric total_orders {
    label: 'Total orders'
    format: "#,##0"
    definition: @aql count(orders.id) ;;
  }
  view {
    group volume {
      metric total_orders
    }
  }
}
"""
    )
    assert (dataset.kind, dataset.models) == ("dataset", ("orders", "customers"))
    assert dataset.row_rules == (("orders.channel", "channels"),)
    (metric,) = dataset.fields
    assert (metric.kind, metric.owner, metric.tags) == (
        "metric",
        "sales",
        ("domain:sales",),
    )
    assert metric.definition == "count(orders.id)"
    assert metric.aql
    assert metric.format == "#,##0"
    assert dataset.relationships == (
        ("orders", "customer_id", "customers", "id", True, "one_way", ">"),
    )


RULE = "field: r(orders.id) operator: 'matches_user_attribute' value: 'markets'"


@pytest.mark.parametrize(
    ("permission", "message"),
    [
        ("field: r(orders.id) value: ['a', 'b']", "matches_user_attribute"),
        ("field: r(orders.id) operator: 'equals' value: 'a'", "matches_user_attribute"),
        (
            "field: orders.id operator: 'matches_user_attribute' value: 'a'",
            "matches_user_attribute",
        ),
        (
            "field: r(orders.id) operator: 'matches_user_attribute' value: ''",
            "named principal attribute",
        ),
        (
            "field: r(orders.id) operator: 'matches_user_attribute' value: 'A-b'",
            "named principal attribute",
        ),
        (
            "field: x(orders.id) operator: 'matches_user_attribute' value: 'a'",
            "matches_user_attribute",
        ),
        (
            "field: r(Orders.id) operator: 'matches_user_attribute' value: 'a'",
            "matches_user_attribute",
        ),
        (f"{RULE} value: 'regions'", "duplicate row permission property"),
    ],
)
def test_a_row_permission_outside_the_one_supported_shape_is_refused(
    read: Read, permission: str, message: str
) -> None:
    with pytest.raises(AmlReadError, match=message):
        read(f"Dataset sales {{ models: [orders] permission p {{ {permission} }} }}")


def test_a_tagged_row_permission_is_refused(read: Read) -> None:
    with pytest.raises(
        AmlReadError, match="row permissions belong directly to datasets"
    ):
        read(
            f"Dataset sales {{ models: [orders] @tag('x') permission p {{ {RULE} }} }}"
        )


def test_a_row_permission_inside_a_metric_is_refused(read: Read) -> None:
    with pytest.raises(
        AmlReadError, match="row permissions belong directly to datasets"
    ):
        read(
            "Dataset sales { models: [orders] metric total_orders {"
            f" permission p {{ {RULE} }} definition: @aql count(orders.id) ;; }} }}"
        )


@pytest.mark.parametrize("operator", [">", "-"])
@pytest.mark.parametrize("active", ["true", "false"])
@pytest.mark.parametrize("direction", ["", ", 'one_way'"])
def test_relationship_preserves_cardinality_activity_and_direction(
    read: Read, operator: str, active: str, direction: str
) -> None:
    (dataset,) = read(
        "Dataset sales { models: [orders, customers] relationships: ["
        f"relationship(orders.customer_id {operator} customers.id, {active}{direction})"
        "] }"
    )
    assert dataset.relationships == (
        (
            "orders",
            "customer_id",
            "customers",
            "id",
            active == "true",
            "one_way" if direction else "two_way",
            operator,
        ),
    )


@pytest.mark.parametrize(
    ("text", "line"),
    [
        ("\nPartialDataset sales {\n}\n", 2),
        ("Model a {\n}\nDataset b = a.extend({})\n", 3),
        ("const detail = [r(a.id)]\n", 1),
        ("@tag('x')\nFunc f() {}\n", 2),
        ("Model a {\n  label: 'open\n}\n", 2),
        ("Model a {\n  label: 'a' /* open\n}\n", 2),
        ("Model a {\n  label: 12\n}\n", 2),
        ("Model a {\n  dimension b {\n  }\n", 3),
    ],
)
def test_what_it_cannot_read_is_refused_with_its_line(
    read: Read, text: str, line: int
) -> None:
    with pytest.raises(AmlReadError, match=rf"file\.model\.aml:{line}: "):
        read(text)


def test_read_repo_reads_in_path_order_and_skips_generated_folders(
    tmp_path: Path,
) -> None:
    unreadable = "const detail = [r(a.id)]\n"
    root = write_files(
        tmp_path / "repo",
        {
            "models/b.model.aml": "Model b {\n}\n",
            "datasets/a.dataset.aml": "Dataset a {\n}\n",
            "models/deep/c.model.aml": "Model c {\n}\n",
            "models/notes.txt": unreadable,
            ".claude/skills/aml/example.model.aml": unreadable,
            ".agents/skills/aml/example.dataset.aml": unreadable,
            "node_modules/pkg/other.dataset.aml": unreadable,
        },
    )
    assert [block.name for block in read_repo(root)] == ["a", "b", "c"]


def test_read_repo_refuses_a_root_that_is_not_a_folder(tmp_path: Path) -> None:
    (tmp_path / "file.model.aml").write_text("Model a {\n}\n")
    for root in (tmp_path / "missing", tmp_path / "file.model.aml"):
        with pytest.raises(AmlReadError, match=rf"{root.name}: "):
            read_repo(root)


def test_read_repo_fails_on_a_folder_it_cannot_list(tmp_path: Path) -> None:
    root = write_files(
        tmp_path / "repo", {"models/locked/a.model.aml": "Model a {\n}\n"}
    )
    locked = root / "models" / "locked"
    locked.chmod(0)
    try:
        with pytest.raises(AmlReadError, match=r"locked: "):
            read_repo(root)
    finally:
        locked.chmod(0o755)


@pytest.mark.parametrize(
    "written", [r"\s", r"\x73", r"\u{73}", "\\" + "u0073", r"\S", r"\0", "\\ "]
)
def test_an_escape_anfra_may_read_differently_is_refused(
    read: Read, written: str
) -> None:
    """`@tag('sensitivity:restricted')` is restricted to anfra, and reading `\\s`
    as `s` would make it open to every viewer through the access catalog."""
    for quote in ("'", '"'):
        with pytest.raises(AmlReadError, match=r":1: the escape .* is not one of"):
            read(
                f"@tag({quote}{written}ensitivity:restricted{quote})\n"
                "Dataset d {\n  models: []\n}\n"
            )
    with pytest.raises(AmlReadError, match=r":3: the escape"):
        read(f"Dataset d {{\n  models: []\n  label: '''\n  a{written}\n  '''\n}}\n")


@pytest.mark.parametrize("end", ["\r", "\u2028", "\u2029"])
def test_a_line_end_anfra_may_not_end_a_comment_at_is_refused(end: str) -> None:
    """Whichever way anfra reads the line after it, guessing the other hides a
    definition, a policy tag or a row permission from the catalog."""
    for hidden in ("@tag('policy:pii')", "/*"):
        with pytest.raises(AmlReadError, match=r":2: a // comment is followed by"):
            tokenize(f"Model m {{\n  // note{end}{hidden}\n}}\n", Path("m.aml"))
    for plain in ("\n", "\r\n", ""):
        assert [t.kind for t in tokenize(f"a // note{plain}", Path("m.aml"))] == [
            "word", "eof",
        ]  # fmt: skip
    # Inside a string it ends nothing.
    assert tokenize(f"'// a{end}b'", Path("m.aml"))[0].text == f"// a{end}b"


def test_the_escapes_it_reads_are_the_six_it_names(read: Read) -> None:
    text = r"""@tag('a\\b\'c\"d\ne\tf\rg')
Dataset d {
  models: []
}
"""
    (dataset,) = read(text)

    assert dataset.tags == ("a\\b'c\"d\ne\tf\rg",)


def test_dataset_dimension_keeps_its_model(read: Read) -> None:
    (dataset,) = read("""Dataset sales {
      dimension month { model: dates definition: @aql dates.day | month() ;; }
    }""")
    (dimension,) = dataset.fields
    assert dimension.owner == "sales"
    assert dimension.model == "dates"
