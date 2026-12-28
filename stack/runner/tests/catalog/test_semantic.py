import json
from pathlib import Path

import pytest

from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_source import read_semantic_source
from metrics_book_runner.catalog.graph import (
    Edge,
    Graph,
    GraphError,
    Node,
    downstream_datasets,
)
from metrics_book_runner.catalog.search_text import search_text
from metrics_book_runner.catalog.semantic import description_attrs, read_semantic

EXAMPLE = Path(__file__).resolve().parents[4] / "examples/ecommerce"


def test_model_fields_keep_explicit_primary_keys(tmp_path: Path) -> None:
    (tmp_path / "semantic").mkdir()
    (tmp_path / "semantic/orders.model.aml").write_text("""Model orders {
      dimension order_id { primary_key: true type: 'number' }
      dimension customer_id { type: 'number' }
    }""")
    graph = read_semantic(tmp_path)
    assert graph.nodes["dimension:orders.order_id"].attrs["primary_key"] is True
    assert graph.nodes["dimension:orders.customer_id"].attrs["primary_key"] is False


def test_example_has_every_metric_and_dataset() -> None:
    graph = downstream_datasets(read_semantic(EXAMPLE))
    datasets = [b for b in read_repo(EXAMPLE / "semantic") if b.kind == "dataset"]
    assert {dataset.name for dataset in datasets} == {
        "ecommerce_customers",
        "ecommerce_exchange_rates",
        "ecommerce_inventory",
        "ecommerce_marketing",
        "ecommerce_operations",
        "ecommerce_profit",
        "ecommerce_returns",
        "ecommerce_sales",
        "ecommerce_site",
    }
    source, _ = read_semantic_source(EXAMPLE / "semantic")
    for dataset in datasets:
        published = graph.nodes[f"dataset:{dataset.name}"].attrs
        assert published["semantic_source_digest"] == source
        assert published["row_scoped"] is bool(dataset.row_rules)
    assert {n.id for n in graph.nodes.values() if n.kind == "metric"} == {
        f"metric:{b.name}.{f.name}"
        for b in datasets
        for f in b.fields
        if f.kind == "metric"
    }
    metric = graph.nodes["metric:ecommerce_sales.total_net_sales_excl_vat"]
    assert metric.attrs["aql"]
    assert "definition" not in metric.attrs
    assert metric.attrs["question"]
    assert "](/catalog/metrics/" in str(metric.attrs["use_instead"])
    assert not any(
        n.kind == "dimension" and n.name.startswith("total_")
        for n in graph.nodes.values()
    )
    hidden = [n for n in graph.nodes.values() if n.attrs.get("hidden")]
    assert hidden and all(n.attrs["searchable"] is False for n in hidden)
    assert any(n.attrs.get("term") for n in graph.nodes.values())


def test_gross_margin_has_two_governed_metric_operands() -> None:
    graph = read_semantic(EXAMPLE)
    profit = "metric:ecommerce_profit."
    sales = f"{profit}total_net_sales_on_order_lines_excl_vat"
    gross_profit = f"{profit}total_gross_profit_excl_vat"

    def operands(metric: str) -> set[str]:
        return {
            edge.parent_id
            for edge in graph.edges
            if edge.child_id == metric and edge.edge_type == "built_from"
        }

    assert operands(f"{profit}gross_margin_rate") == {sales, gross_profit}
    assert operands(gross_profit) == {
        sales,
        f"{profit}total_cost_of_goods_sold_excl_vat",
    }
    assert operands(sales) == set()
    assert {
        edge.parent_id
        for edge in graph.edges
        if edge.child_id == sales and edge.edge_type == "uses"
    } == {
        "dimension:fct_orders_base__order_lines.is_sold_item",
        "dimension:fct_orders_base__order_lines.net_sales_excl_vat_eur",
        "dimension:fct_orders_base__order_lines.refunds_excl_vat_eur",
    }


def test_measures_metric_references_and_mart_aliases(tmp_path: Path) -> None:
    semantic = tmp_path / "semantic"
    semantic.mkdir()
    (semantic / "sales.model.aml").write_text("""Model orders {
      table_name: '\"marts\".\"sold_orders\"'
      dimension amount { definition: @sql {{ #SOURCE.amount }} ;; }
      dimension key { hidden: true definition: @sql {{ #SOURCE.id }} ;; }
      measure subtotal { hidden: true definition: @aql sum(orders.amount) ;; }
      measure total { hidden: true definition: @aql orders.subtotal ;; }
    }""")
    (semantic / "sales.dataset.aml").write_text("""Dataset sales {
      models: [orders]
      metric total { definition: @aql orders.total ;; }
      metric doubled { definition: @aql total * 2 // orders.key
         + 0 * count('orders.key') ;; }
    }""")
    upstream = Graph(
        [
            Node("dbt_model:fact", "dbt_model", "mart", "fact"),
            Node("dbt_column:fact.amount", "dbt_column", "mart", "amount"),
            Node("dbt_column:fact.id", "dbt_column", "mart", "id"),
        ]
    )
    graph = read_semantic(tmp_path, upstream, mart_aliases={"sold_orders": "fact"})
    assert Edge("model:orders", "dbt_model:fact", "table", "reads") in graph.edges
    assert (
        Edge("dimension:orders.amount", "dbt_column:fact.amount", "column", "reads")
        in graph.edges
    )
    assert (
        Edge("metric:sales.total", "dimension:orders.amount", "column", "uses")
        in graph.edges
    )
    assert [
        e.parent_id
        for e in graph.edges
        if e.child_id == "metric:sales.doubled" and e.edge_type == "uses"
    ] == ["metric:sales.total"]
    assert set(upstream.nodes) < set(graph.nodes)
    assert len(upstream.edges) == 0


def test_a_dimension_without_a_definition_reads_the_column_of_its_name(
    tmp_path: Path,
) -> None:
    semantic = tmp_path / "semantic"
    semantic.mkdir()
    (semantic / "sales.model.aml").write_text("""Model orders {
      type: 'table' table_name: 'marts.fact'
      dimension amount { type: 'number' }
      dimension Id { type: 'text' }
      dimension gone { type: 'text' }
      dimension id { definition: @sql ;; }
      measure total { type: 'number' }
    }""")
    upstream = Graph(
        [
            Node("dbt_model:fact", "dbt_model", "mart", "fact"),
            Node("dbt_column:fact.amount", "dbt_column", "mart", "amount"),
            Node("dbt_column:fact.id", "dbt_column", "mart", "id"),
            Node("dbt_column:fact.total", "dbt_column", "mart", "total"),
        ]
    )

    def reads(graph: Graph) -> set[tuple[str, str]]:
        return {
            (edge.child_id, edge.parent_id)
            for edge in graph.edges
            if edge.parent_id.startswith("dbt_column:")
        }

    # Only the one whose name is a column, written the same way. An empty
    # definition is not a missing one.
    assert reads(read_semantic(tmp_path, upstream)) == {
        ("dimension:orders.amount", "dbt_column:fact.amount")
    }
    assert reads(read_semantic(tmp_path)) == set()
    fields = {f.name: f for b in read_repo(semantic) for f in b.fields}
    assert {name for name, each in fields.items() if each.bare} == {
        "amount", "Id", "gone",
    }  # fmt: skip


@pytest.mark.parametrize(
    ("model", "body"),
    [
        # A query model reads its query, also where it names a table beside it.
        ("type: 'query' query: @sql select email as id from marts.fact ;;", ""),
        ("query: @sql select email as id from marts.fact ;;", ""),
        ("type: 'query'", ""),
        # A model that does not say it reads its table, or says so some other way.
        ("label: 'Orders'", ""),
        ("type: table", ""),
        ("query { sql: @sql select 1 ;; }", ""),
        # Anything the parser does not know may be what the field reads.
        ("type: 'table'", "definition { x: @sql {{ #SOURCE.email }} ;; }"),
        ("type: 'table'", "extra { definition: @sql {{ #SOURCE.email }} ;; }"),
        ("type: 'table'", "Definition: @sql {{ #SOURCE.email }} ;;"),
        ("type: 'table'", "sql: @sql {{ #SOURCE.email }} ;;"),
        ("type: 'table'", "dimension other { type: 'text' }"),
        ("type: 'table'", "definition: @sql ;;"),
        # Which of two values anfra reads is unknown.
        ("type: 'query' type: 'table'", ""),
        ("type: 'table' table_name: 'marts.other'", ""),
        ("type: 'table'", "label: 'A' label: 'B'"),
    ],
)
def test_a_dimension_is_bare_only_where_nothing_else_says_what_it_reads(
    tmp_path: Path, model: str, body: str
) -> None:
    semantic = tmp_path / "semantic"
    semantic.mkdir()
    upstream = Graph(
        [
            Node("dbt_model:fact", "dbt_model", "mart", "fact"),
            Node("dbt_column:fact.id", "dbt_column", "mart", "id"),
            Node("dbt_column:fact.email", "dbt_column", "mart", "email"),
        ]
    )

    def reads(model: str, body: str) -> bool:
        text = f"""Model orders {{
          {model} table_name: 'marts.fact'
          dimension id {{ type: 'text' {body} }}
        }}"""
        (semantic / "sales.model.aml").write_bytes(text.encode())
        edge = Edge("dimension:orders.id", "dbt_column:fact.id", "column", "reads")
        _, blocks = read_semantic_source(semantic)
        (field,) = (f for b in blocks for f in b.fields)
        linked = edge in read_semantic(tmp_path, upstream).edges
        assert linked is field.bare
        return linked

    assert reads("type: 'table'", "label: 'Id' hidden: true primary_key: true")
    assert not reads(model, body)


def test_dimension_description_sections_keep_their_shape() -> None:
    assert description_attrs("""Where the order was placed. Includes stores.
**Aliases:** Sales channel, Order channel
**Not the same as:** Marketing channel.
""") == {
        "summary": "Where the order was placed.",
        "aliases": ["Sales channel", "Order channel"],
        "not_the_same_as": "Marketing channel.",
    }


@pytest.mark.parametrize(
    ("line", "aliases"), [(" Tier, Level", ["Tier", "Level"]), ("", []), (" none", [])]
)
@pytest.mark.parametrize("gap", ["\n", "\n\n"])
def test_prose_below_the_aliases_line_is_no_alias(
    line: str, aliases: list[str], gap: str
) -> None:
    assert (
        description_attrs(f"A band.\n\n**Aliases:**{line}{gap}Cut at 12 percent.")[
            "aliases"
        ]
        == aliases
    )


def test_metric_description_and_aql_have_separate_catalog_fields(
    tmp_path: Path,
) -> None:
    folder = tmp_path / "semantic"
    folder.mkdir()
    definition = "Net sales after refunds."
    question = "How much did we sell?"
    formula = "Sum sold item amounts less refunds. VAT excluded."
    instead = (
        "- [gross sales](/catalog/metrics/sales/total_gross_sales_excl_vat): "
        "sales with refunds left in"
    )
    (folder / "sales.dataset.aml").write_text(f"""Dataset sales {{
      metric total_gross_sales_excl_vat {{ definition: @aql sum(2) ;; }}
      metric total_net_sales_excl_vat {{
        description: '''
          **Definition:** {definition}
          **Question:** {question}
          **Formula:** {formula}

          **Use instead:**
          {instead}
          **Also called:** Revenue, Turnover
        '''
        definition: @aql sum(1) ;;
      }}
    }}""")
    graph = read_semantic(tmp_path)
    metric = graph.nodes["metric:sales.total_net_sales_excl_vat"]
    assert {key: value for key, value in metric.attrs.items() if key != "values"} == {
        "summary": definition,
        "aliases": ["Revenue", "Turnover"],
        "short_name": None,
        "definition_text": definition,
        "question": question,
        "formula": formula,
        "use_instead": instead,
        "aql": "sum(1)",
        "type": None,
        "format": None,
        "tags": [],
        "labels": [],
        "hidden": False,
        "primary_key": False,
        "term": False,
        "searchable": True,
    }
    text = search_text(graph, metric)
    assert definition in text and question in text
    assert "Revenue" in text
    assert description_attrs(
        "**Definition:** A mean. Also called AOV.\n"
        "**Question:** How big?\n**Formula:** Divide.\n\n"
        "**Also called:** Basket value, basket size",
        metric=True,
    )["aliases"] == ["Basket value", "basket size"]


def test_duplicate_metric_is_refused(tmp_path: Path) -> None:
    (tmp_path / "semantic").mkdir()
    (tmp_path / "semantic/sales.dataset.aml").write_text(
        "Dataset sales { metric count { definition: @aql 1 ;; } "
        "metric count { definition: @aql 1 ;; } }"
    )
    with pytest.raises(GraphError, match="added twice"):
        read_semantic(tmp_path)


def test_catalog_identifies_dataset_dimensions_without_interpreting_sql(
    tmp_path: Path,
) -> None:
    folder = tmp_path / "semantic"
    folder.mkdir()
    (folder / "orders.model.aml").write_text(
        "Model orders { dimension day { definition: @sql {{ #SOURCE.day }} ;; } }"
    )
    (folder / "sales.dataset.aml").write_text(
        "Dataset sales { models: [orders] dimension month { model: orders "
        "hidden: true definition: @aql orders.day | month() ;; } }"
    )
    graph = read_semantic(tmp_path)
    assert graph.nodes["dimension:orders.day"].attrs["defined_in_dataset"] is False
    assert graph.nodes["dimension:orders.month"].attrs["defined_in_dataset"] is True
    assert graph.nodes["dimension:orders.month"].attrs["declared_in"] == ["sales"]
    assert "declared_in" not in graph.nodes["dimension:orders.day"].attrs


def test_names_what_a_definition_reads_or_says_it_is_not_certain(
    tmp_path: Path,
) -> None:
    """The api plans the rows behind a number by these (metric-rows-layout.ts)."""
    folder = tmp_path / "semantic"
    folder.mkdir()
    (folder / "orders.model.aml").write_text("""Model orders {
      dimension day { definition: @sql {{ #SOURCE.day }} ;; }
      dimension bare { type: 'text' }
      dimension late { definition: @sql {{ day }} > now() ;; }
      dimension home { definition: @aql buyers.city ;; }
      dimension other { definition: @aql buyers.city
        | with_relationships(orders.id > buyers.id) ;; }
      measure spent { definition: @aql sum(orders.amount) ;; }
      measure unread { definition: @aql unheard_of(orders.amount) ;; }
    }""")
    nodes = read_semantic(tmp_path).nodes
    assert {
        name: nodes[f"dimension:orders.{name}"].attrs["reads"]
        for name in ("day", "bare", "late", "home", "other")
    } == {
        "day": [],
        "bare": [],
        "late": ["orders.day"],
        "home": ["buyers.city"],
        "other": None,
    }
    assert nodes["model:orders"].attrs["measure_reads"] == {
        "spent": ["orders.amount"],
        "unread": None,
    }


def test_all_model_dimensions_get_membership_without_metric_references(
    tmp_path: Path,
) -> None:
    folder = tmp_path / "semantic"
    folder.mkdir()
    (folder / "orders.model.aml").write_text("""Model orders {
      dimension country { definition: @sql {{ #SOURCE.country }} ;; }
    }""")
    for dataset in ("sales", "ops"):
        (folder / f"{dataset}.dataset.aml").write_text(
            f"Dataset {dataset} {{ models: [orders] }}"
        )
    graph = downstream_datasets(read_semantic(tmp_path))
    assert graph.nodes["dimension:orders.country"].datasets == ("ops", "sales")
    assert (
        graph.nodes["dimension:orders.country"].attrs["aql"] == "{{ #SOURCE.country }}"
    )
    assert "definition" not in graph.nodes["dimension:orders.country"].attrs
    example = downstream_datasets(read_semantic(EXAMPLE))
    for block in read_repo(EXAMPLE / "semantic"):
        if block.kind == "dataset":
            for model in block.models:
                dimensions = [
                    e.child_id
                    for e in example.edges
                    if e.parent_id == f"model:{model}"
                    and e.edge_type == "contains"
                    and example.nodes[e.child_id].kind == "dimension"
                ]
                assert dimensions
                assert all(
                    block.name in example.nodes[id].datasets for id in dimensions
                )


@pytest.mark.parametrize(
    ("link", "shown"),
    [
        ("[purchases](/catalog/metrics/sales/orders)", "purchases"),
        # A build made before project format 7 still holds this one.
        ("[[orders]]", "Orders"),
    ],
)
def test_metric_links_build_edges_and_embed_words(
    tmp_path: Path, link: str, shown: str
) -> None:
    folder = tmp_path / "semantic"
    folder.mkdir()
    (folder / "sales.dataset.aml").write_text(
        """Dataset sales {
      metric orders { label: 'Orders' definition: @aql 1 ;; }
      metric average { label: 'Average'
        description: '''
          **Definition:** A mean.
          **Question:** How big?
          **Formula:** LINK divided by two.
          **Use instead:**
          - LINK: how many
        '''
        definition: @aql orders / 2 ;;
      }
    }""".replace("LINK", link)
    )
    graph = read_semantic(tmp_path)
    node = graph.nodes["metric:sales.average"]
    assert node.attrs["question"] == "How big?"
    assert node.attrs["use_instead"] == f"- {link}: how many"
    assert Edge(node.id, "metric:sales.orders", "column", "built_from") in graph.edges
    assert Edge(node.id, "metric:sales.orders", "column", "mentions") in graph.edges
    text = search_text(graph, node)
    assert f"{shown}: how many" in text and link not in text


def test_documentation_links_do_not_propagate_datasets() -> None:
    graph = Graph(
        [
            Node("metric:a.x", "metric", "semantic", "x", dataset="a"),
            Node("metric:b.y", "metric", "semantic", "y", dataset="b"),
        ],
        [Edge("metric:a.x", "metric:b.y", "column", "mentions")],
    )
    assert downstream_datasets(graph).nodes["metric:b.y"].datasets == ("b",)


def test_short_name_is_the_core_section_unless_a_compiled_template_says_not(
    tmp_path: Path,
) -> None:
    """Naming it in conventions.yml asks for the core's section, as for any other.
    A template compiled before format 6 can still call it the project's own."""
    semantic = tmp_path / "semantic"
    semantic.mkdir()
    (semantic / "sales.aml").write_text("""Dataset sales {
      metric orders {
        description: '''
          **Definition:** A count.
          **Also called:** Receipts
          **Short name:** Orders
        '''
        definition: @aql 1 ;;
      }
    }""")
    conventions = tmp_path / "conventions.yml"
    conventions.write_text(
        "format: 1\ndocumentation:\n  metric:\n    sections: [{name: Short name}]\n"
    )

    def names() -> tuple[object, object]:
        attrs = read_semantic(tmp_path).nodes["metric:sales.orders"].attrs
        return attrs["short_name"], attrs["aliases"]

    assert names() == ("Orders", ["Orders", "Receipts"])
    conventions.unlink()
    catalog = tmp_path / "catalog"
    catalog.mkdir()
    section = {"origin": "project", "name": "Short name"}
    (catalog / "quality.json").write_text(
        json.dumps(
            {
                "format": 1,
                "build_sha": "a" * 40,
                "resources": [],
                "templates": {"metric": {"sections": [section]}},
            }
        )
    )
    assert names() == (None, ["Receipts"])


def test_search_reads_also_called_section() -> None:
    attrs = description_attrs(
        "**Definition:** Orders.\n**Question:** How many?\n**Formula:** Count.\n"
        "**Short name:** Orders\n**Also called:** orders, Purchases, Checkouts\n"
        "**Watch out:** Completed only.",
        metric=True,
    )
    # The short name is one more name search finds it by, listed once.
    assert attrs["aliases"] == ["Orders", "Purchases", "Checkouts"]
    assert attrs["short_name"] == "Orders"
    node = Node(
        "metric:sales.orders", "metric", "semantic", "orders", "Orders", attrs=attrs
    )
    assert "Purchases" in search_text(Graph([node]), node)
