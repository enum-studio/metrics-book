"""Policy tags fail closed (docs/specs/2026-11-28-column-policy-tags-and-masking.md,
decision 1). At runtime a column publishes only the tags it declares, so every
path whose lineage reaches a tag the column does not declare is refused by
`mb check` (metrics_book.project.column_tags), failing closed where it cannot
trace; a semantic field whose references the sync cannot name takes every
tag that may reach it, never none. Over-masking is the safe failure.

Each case is a small graph and manifest built here, so the cases name only
fixture tags and hold whatever the template's own tags become.
"""

from dataclasses import replace
from pathlib import Path

import pytest

from metrics_book.project.column_tags import trace_lineage
from metrics_book.project.policy_tags import PolicyTag, mask_fits
from metrics_book.semantic_rules.aml import AmlBlock, AmlField, FieldKind
from metrics_book_runner.catalog import policy_tags
from metrics_book_runner.catalog.graph import (
    Edge,
    Graph,
    Node,
    raw_column_id,
    raw_table_id,
)
from metrics_book_runner.catalog.policy_tags import apply_policy_tags

Artifact = dict[str, object]
SECRET = "secret"
OTHER = "other"
EMAIL = raw_column_id("raw", "customers", "email")
SOURCE_ID = "source.p.raw.customers"


def declared(name: str, mask: str | None = "sha256") -> PolicyTag:
    return PolicyTag(
        name=name,
        description=f"The {name} tag.",
        applies_when="On the column where the value enters.",
        examples=(name,),
        mask=mask,
        aggregates="allowed",
    )


POLICIES = {SECRET: declared(SECRET), OTHER: declared(OTHER)}


def raw_graph() -> Graph:
    graph = Graph()
    table = raw_table_id("raw", "customers")
    graph.add_node(Node(table, "raw_table", "raw", "customers"))
    for name in ("email", "id"):
        column = raw_column_id("raw", "customers", name)
        graph.add_node(
            Node(column, "raw_column", "raw", name, attrs={"dlt_type": "text"})
        )
        graph.add_edge(Edge(column, table, "column", "contains"))
    return graph


def dbt_model(graph: Graph, name: str, *columns: str, kind: str = "VARCHAR") -> None:
    graph.add_node(Node(f"dbt_model:{name}", "dbt_model", "mart", name))
    for column in columns:
        id = f"dbt_column:{name}.{column}"
        graph.add_node(
            Node(id, "dbt_column", "mart", column, attrs={"data_type": kind})
        )
        graph.add_edge(Edge(id, f"dbt_model:{name}", "column", "contains"))


def source(tags: dict[str, list[str]] | None = None) -> dict[str, Artifact]:
    named = {"email": [SECRET]} if tags is None else tags
    return {
        SOURCE_ID: {
            "resource_type": "source",
            "source_name": "raw",
            "name": "customers",
            "schema": "raw",
            "identifier": "customers",
            "relation_name": '"db"."raw"."customers"',
            "columns": {
                name: {"name": name, "meta": {"policy_tags": found}}
                for name, found in named.items()
            },
        }
    }


def node(
    resource_type: str,
    name: str,
    depends_on: list[str],
    *,
    package: str = "p",
    relation: bool = True,
    columns: dict[str, Artifact] | None = None,
    schema: str = "marts",
) -> Artifact:
    return {
        "resource_type": resource_type,
        "package_name": package,
        "name": name,
        "depends_on": {"nodes": depends_on},
        "relation_name": f'"db"."{schema}"."{name}"' if relation else None,
        "columns": columns or {},
    }


def manifest(
    nodes: dict[str, Artifact], sources: dict[str, Artifact] | None = None
) -> Artifact:
    return {
        "metadata": {"project_name": "p"},
        "sources": source() if sources is None else sources,
        "nodes": nodes,
    }


def tags_of(graph: Graph, id: str) -> object:
    return graph.nodes[id].attrs.get("policy_tags")


def attr(graph: Graph, id: str, key: str) -> object:
    return graph.nodes[id].attrs.get(key)


def refused(found: Artifact) -> set[tuple[str, str]]:
    """The (column, tag) pairs `mb check` refuses as lineage_untagged."""
    lineage = trace_lineage(found, POLICIES, "duckdb")
    return {(gap.column.address, gap.tag) for gap in lineage.gaps}


EMAIL_COLUMN: dict[str, Artifact] = {"email": {"name": "email", "meta": {}}}


# S-H1, now explicit: a model reading through a node that is not a project
# model publishes only what it declares, and mb check refuses it every tag at
# or above that node until it declares them.


def test_a_column_reading_through_a_snapshot_is_refused_the_sources_tags() -> None:
    graph = raw_graph()
    dbt_model(graph, "mart", "email")
    found = manifest(
        {
            "snapshot.p.snap": node("snapshot", "snap", [SOURCE_ID]),
            "model.p.mart": node(
                "model", "mart", ["snapshot.p.snap"], columns=EMAIL_COLUMN
            ),
        }
    )

    apply_policy_tags(graph, found, POLICIES, ())

    assert ("mart.email", SECRET) in refused(found)
    assert tags_of(graph, "dbt_column:mart.email") is None
    assert attr(graph, "dbt_column:mart.email", "policy_tags_fallback") is None


def test_a_column_reading_through_a_package_model_is_refused_its_tags() -> None:
    found = manifest(
        {
            "model.pkg.stg": node("model", "stg", [SOURCE_ID], package="pkg"),
            "model.p.mart": node(
                "model", "mart", ["model.pkg.stg"], columns=EMAIL_COLUMN
            ),
        }
    )

    assert ("mart.email", SECRET) in refused(found)


def test_a_column_reading_an_ephemeral_model_without_columns_is_refused() -> None:
    found = manifest(
        {
            "model.p.eph": node("model", "eph", [SOURCE_ID], relation=False),
            "model.p.mart": node(
                "model", "mart", ["model.p.eph"], columns=EMAIL_COLUMN
            ),
        }
    )

    gaps = refused(found)
    assert ("mart.email", SECRET) in gaps
    # The ephemeral model's own columns cannot be named either.
    assert ("eph.*", SECRET) in gaps


@pytest.mark.parametrize("resource_type", ["seed", "snapshot"])
def test_seed_and_snapshot_column_meta_are_tags(resource_type: str) -> None:
    people = node(
        resource_type,
        "people",
        [],
        columns={"Email": {"name": "Email", "meta": {"policy_tags": [OTHER]}}},
    )
    # A snapshot whose SQL mb check cannot read gives every tag (wave 4b M1).
    people["compiled_code"] = 'select 1 as "Email"'
    found = manifest(
        {
            f"{resource_type}.p.people": people,
            "model.p.mart": node(
                "model", "mart", [f"{resource_type}.p.people"], columns=EMAIL_COLUMN
            ),
        },
        sources={},
    )

    # The mart's SQL is unknown, so its other columns are refused too.
    assert refused(found) == {("mart.email", OTHER), ("mart.*", OTHER)}


def test_an_upstream_node_the_manifest_does_not_hold_is_refused_every_tag() -> None:
    found = manifest(
        {
            "model.p.mart": node(
                "model", "mart", ["metric.p.unknown"], columns=EMAIL_COLUMN
            )
        },
        sources={},
    )

    assert {("mart.email", OTHER), ("mart.email", SECRET)} <= refused(found)


def test_a_traced_column_is_refused_exactly_its_lineage() -> None:
    columns: dict[str, Artifact] = {
        "email": {"name": "email", "meta": {}},
        "id": {"name": "id", "meta": {}},
    }
    mart = node("model", "mart", [SOURCE_ID], columns=columns)
    mart["raw_code"] = "select email, id from {{ source('raw', 'customers') }}"

    assert refused(manifest({"model.p.mart": mart})) == {("mart.email", SECRET)}
    columns["email"]["meta"] = {"policy_tags": [SECRET]}
    graph = raw_graph()
    dbt_model(graph, "mart", "email", "id")

    apply_policy_tags(graph, manifest({"model.p.mart": mart}), POLICIES, ())

    assert refused(manifest({"model.p.mart": mart})) == set()
    assert tags_of(graph, "dbt_column:mart.email") == [SECRET]
    assert tags_of(graph, "dbt_column:mart.id") is None
    assert attr(graph, "dbt_column:mart.email", "policy_tags_fallback") is None


def test_a_hardcoded_relation_is_refused_every_tag() -> None:
    """S-L-A: a model reading a table outside its depends_on reaches every tag."""
    mart = node("model", "mart", [], columns=EMAIL_COLUMN)
    mart["raw_code"] = "select email from raw.customers"

    assert refused(manifest({"model.p.mart": mart})) == {
        ("mart.email", OTHER),
        ("mart.email", SECRET),
    }


# S-L3: a model column's meta is found whatever its case.


def test_model_column_meta_is_matched_without_case() -> None:
    graph = raw_graph()
    dbt_model(graph, "mart", "email")
    graph.add_edge(Edge("dbt_column:mart.email", EMAIL, "column", "pass_through"))
    mart = node(
        "model",
        "mart",
        [SOURCE_ID],
        columns={"EMAIL": {"name": "EMAIL", "meta": {"policy_tags": [OTHER]}}},
    )

    apply_policy_tags(graph, manifest({"model.p.mart": mart}), POLICIES, ())

    # Only its own tag: the source's SECRET is never inherited at runtime, and
    # mb check refuses the column until it declares it.
    assert tags_of(graph, "dbt_column:mart.email") == [OTHER]
    assert ("mart.EMAIL", SECRET) in refused(manifest({"model.p.mart": mart}))


# S-L2: a source column tag that names no raw column is a sync warning.


def test_a_source_tag_on_a_column_dlt_did_not_load_is_a_sync_warning() -> None:
    graph = raw_graph()
    warnings: dict[str, int] = {}
    found = manifest({}, sources=source({"email": [SECRET], "phone": [SECRET]}))

    missing: list[str] = []

    apply_policy_tags(graph, found, POLICIES, (), warnings=warnings, missing=missing)

    assert warnings == {"policy_tags": 1}
    # It is named, so a person can see which column the load renamed.
    assert missing == ["raw.customers.phone"]
    assert tags_of(graph, EMAIL) == [SECRET]


# S-H2 and G1-M1: semantic fields.


def field(
    kind: FieldKind,
    name: str,
    definition: str | None,
    *,
    owner: str = "customers",
    model: str | None = None,
    type: str | None = None,
    bare: bool = False,
    aql: bool = False,
) -> AmlField:
    path = Path("semantic/x.aml")
    return AmlField(
        kind, name, owner, None, type, None, False, False, (), definition, None,
        path, 1, 1, model, bare, aql,
    )  # fmt: skip


def block(
    kind: str,
    name: str,
    fields: tuple[AmlField, ...],
    *,
    table: str | None = None,
    models: tuple[str, ...] = (),
) -> AmlBlock:
    return AmlBlock(
        "model" if kind == "model" else "dataset",
        name,
        None,
        None,
        (),
        models,
        table,
        None,
        (),
        fields,
        Path("semantic/x.aml"),
        1,
        1,
        0,
    )


def semantic_nodes(graph: Graph, blocks: tuple[AmlBlock, ...]) -> None:
    for item in blocks:
        if item.kind == "model":
            graph.add_node(Node(f"model:{item.name}", "model", "semantic", item.name))
    for item in blocks:
        for one in item.fields:
            owner = item.name if one.kind == "metric" else one.model or item.name
            id = f"{one.kind}:{owner}.{one.name}"
            if one.kind != "measure" and id not in graph.nodes:
                attrs = {"type": one.type}
                graph.add_node(Node(id, one.kind, "semantic", one.name, attrs=attrs))


def linked_mart() -> tuple[Graph, Artifact]:
    """A mart whose email passes the source's tagged email through and declares
    its tag, as mb tags apply --downstream writes it, and whose id is untagged,
    read by the semantic model `customers`."""
    graph = raw_graph()
    dbt_model(graph, "mart", "email", "id")
    graph.add_edge(Edge("dbt_column:mart.email", EMAIL, "column", "pass_through"))
    graph.add_edge(
        Edge(
            "dbt_column:mart.id",
            raw_column_id("raw", "customers", "id"),
            "column",
            "pass_through",
        )
    )
    columns: dict[str, Artifact] = {
        "email": {"name": "email", "meta": {"policy_tags": [SECRET]}}
    }
    mart = node("model", "mart", [SOURCE_ID], columns=columns)
    return graph, manifest({"model.p.mart": mart})


def linked(graph: Graph) -> None:
    graph.add_edge(Edge("model:customers", "dbt_model:mart", "table", "reads"))


def test_a_semantic_field_falls_back_whenever_a_reference_stays_unnamed() -> None:
    graph, found = linked_mart()
    model = block(
        "model",
        "customers",
        (
            field("dimension", "email", "{{ #SOURCE.email }}"),
            field("dimension", "id", "{{ #SOURCE.id }}"),
            field("dimension", "loud", "{{ #SOURCE.EMAIL }}"),
            field("dimension", "label_bare", "{{ #SOURCE.id }} || email"),
            field("dimension", "label_ref", "{{ #SOURCE.id }} || {{ email }}"),
            field("dimension", "label_gone", "{{ #SOURCE.id }} || {{ #SOURCE.nope }}"),
            field("dimension", "label_word", "{{ #SOURCE.id }} || mystery"),
            field("dimension", "nodef", None),
            field("dimension", "blank", "   "),
            field("measure", "people", "count_distinct(customers.id)"),
            field("measure", "reach", "count_distinct(customers.label_bare)"),
        ),
        table="marts.mart",
    )
    dataset = block(
        "dataset",
        "shop",
        (
            field(
                "dimension", "ds_bare", "email || ''", owner="shop", model="customers"
            ),
            field("metric", "people_count", "customers.people", owner="shop"),
            field("metric", "reach_count", "customers.reach", owner="shop"),
            field("metric", "share", "safe_divide(reach_count, 2)", owner="shop"),
            field("metric", "lost", "count(customers.nowhere)", owner="shop"),
        ),
        models=("customers",),
    )
    semantic_nodes(graph, (model, dataset))
    linked(graph)

    apply_policy_tags(graph, found, POLICIES, (model, dataset))

    for name in ("email", "loud", "label_bare", "label_ref"):
        assert tags_of(graph, f"dimension:customers.{name}") == [SECRET], name
        assert (
            attr(graph, f"dimension:customers.{name}", "policy_tags_fallback") is None
        )
    for name in ("label_gone", "label_word", "nodef", "blank"):
        assert tags_of(graph, f"dimension:customers.{name}") == [SECRET], name
        assert (
            attr(graph, f"dimension:customers.{name}", "policy_tags_fallback") is True
        )
    assert tags_of(graph, "dimension:customers.id") is None
    assert tags_of(graph, "dimension:customers.ds_bare") == [SECRET]
    assert tags_of(graph, "metric:shop.people_count") is None
    assert tags_of(graph, "metric:shop.reach_count") == [SECRET]
    assert tags_of(graph, "metric:shop.share") == [SECRET]
    assert tags_of(graph, "metric:shop.lost") == [SECRET]
    # Every measure is listed, an untagged one with no tags (R3a-H1).
    assert attr(graph, "model:customers", "measure_policy_tags") == {
        "people": [],
        "reach": [SECRET],
    }


def test_a_semantic_model_not_reading_a_mart_falls_back_to_what_it_reads() -> None:
    graph, found = linked_mart()
    nodes = found["nodes"]
    assert isinstance(nodes, dict)
    nodes["model.p.stg"] = node("model", "stg", [SOURCE_ID], schema="staging")
    # mb check refuses stg until its columns are named and tagged.
    assert ("stg.*", SECRET) in refused(found)
    columns: dict[str, Artifact] = {
        "email": {"name": "email", "meta": {"policy_tags": [SECRET]}}
    }
    nodes["model.p.stg"]["columns"] = columns
    model = block(
        "model",
        "customers",
        (field("dimension", "id", "{{ #SOURCE.id }}"),),
        table="staging.stg",
    )
    semantic_nodes(graph, (model,))

    apply_policy_tags(graph, found, POLICIES, (model,))

    assert tags_of(graph, "dimension:customers.id") == [SECRET]
    assert attr(graph, "dimension:customers.id", "policy_tags_fallback") is True


@pytest.mark.parametrize("table", ["elsewhere.things", None])
def test_a_semantic_model_reading_what_nobody_knows_takes_every_tag(
    table: str | None,
) -> None:
    graph, found = linked_mart()
    model = block(
        "model",
        "customers",
        (field("dimension", "id", "{{ #SOURCE.id }}"),),
        table=table,
    )
    semantic_nodes(graph, (model,))

    apply_policy_tags(graph, found, POLICIES, (model,))

    assert tags_of(graph, "dimension:customers.id") == [OTHER, SECRET]


def test_a_semantic_model_without_a_dbt_layer_takes_every_tag() -> None:
    graph = Graph()
    model = block(
        "model",
        "customers",
        (field("dimension", "id", "{{ #SOURCE.id }}"),),
        table="marts.mart",
    )
    semantic_nodes(graph, (model,))

    apply_policy_tags(graph, None, POLICIES, (model,))

    assert tags_of(graph, "dimension:customers.id") == [OTHER, SECRET]


# G1-M2: a tag whose mask cannot apply to the node's type is recorded.


def test_a_mask_that_does_not_fit_a_nodes_type_is_recorded() -> None:
    graph = Graph()
    columns = {
        "words": "VARCHAR",
        "amount": "DECIMAL(18,2)",
        "day": "DATE",
        "odd": "",
    }
    graph.add_node(Node("dbt_model:mart", "dbt_model", "mart", "mart"))
    for name, kind in columns.items():
        id = f"dbt_column:mart.{name}"
        graph.add_node(
            Node(id, "dbt_column", "mart", name, attrs={"data_type": kind or None})
        )
        graph.add_edge(Edge(id, "dbt_model:mart", "column", "contains"))
    every = ["last4", "rounded", "scrambled", "yearly", "hashed"]
    mart = node(
        "model",
        "mart",
        [],
        columns={
            name: {"name": name, "meta": {"policy_tags": every}} for name in columns
        },
    )
    policies = {
        "last4": declared("last4", "last4"),
        "rounded": declared("rounded", "round"),
        "scrambled": declared("scrambled", "sha256_number"),
        "yearly": declared("yearly", "year"),
        "hashed": declared("hashed", "sha256"),
    }
    model = block(
        "model",
        "customers",
        (
            field("dimension", "amount", "{{ #SOURCE.amount }}", type="number"),
            field("dimension", "words", "{{ #SOURCE.words }}", type="text"),
        ),
        table="marts.mart",
    )
    semantic_nodes(graph, (model,))
    graph.add_edge(Edge("model:customers", "dbt_model:mart", "table", "reads"))

    apply_policy_tags(graph, manifest({"model.p.mart": mart}, {}), policies, (model,))

    def unfit(id: str) -> object:
        return attr(graph, id, "policy_tags_unfit")

    assert unfit("dbt_column:mart.words") == ["rounded", "scrambled", "yearly"]
    assert unfit("dbt_column:mart.amount") == ["last4", "yearly"]
    assert unfit("dbt_column:mart.day") == ["last4", "rounded", "scrambled"]
    # A type nobody recorded proves no fit, so every typed mask is unfit.
    assert unfit("dbt_column:mart.odd") == ["last4", "rounded", "scrambled", "yearly"]
    assert unfit("dimension:customers.amount") == ["last4", "yearly"]
    assert unfit("dimension:customers.words") == ["rounded", "scrambled", "yearly"]


@pytest.mark.parametrize(
    ("data_type", "mask"),
    [
        ("UINT32", "sha256_number"),
        ("BIGDECIMAL", "round"),
        ("bpchar", "last4"),
        ("TIMESTAMP_NS", "year"),
        ("INTEGER[]", "round"),
        ("GEOMETRY", "last4"),
        (None, "sha256_number"),
    ],
)
def test_the_sync_and_the_cli_decide_a_masks_fit_alike(
    data_type: str | None, mask: str
) -> None:
    # General M2: the sync calls the CLI's mask_fits, so a type fits a mask
    # in both or neither. A type nobody recorded is unfit in the sync.
    graph = Graph()
    graph.add_node(Node("dbt_model:mart", "dbt_model", "mart", "mart"))
    graph.add_node(
        Node(
            "dbt_column:mart.c",
            "dbt_column",
            "mart",
            "c",
            attrs={"data_type": data_type},
        )
    )
    graph.add_edge(Edge("dbt_column:mart.c", "dbt_model:mart", "column", "contains"))
    mart = node("model", "mart", [], columns={"c": {"meta": {"policy_tags": ["t"]}}})

    apply_policy_tags(
        graph, manifest({"model.p.mart": mart}, {}), {"t": declared("t", mask)}, ()
    )

    fits = mask_fits(mask, data_type)
    unfit = attr(graph, "dbt_column:mart.c", "policy_tags_unfit")
    assert (unfit is None) == (fits is True)
    expected = data_type in ("UINT32", "BIGDECIMAL", "bpchar", "TIMESTAMP_NS")
    assert (fits is True) == expected


# K1: the published policy_tag node.


def test_a_policy_tag_node_publishes_the_mask_by_name() -> None:
    graph = Graph()
    policies = {SECRET: declared(SECRET), "gone": declared("gone", None)}

    apply_policy_tags(graph, None, policies, ())

    assert graph.nodes["policy_tag:secret"].attrs["mask"] == "sha256"
    assert "round_step" not in graph.nodes["policy_tag:secret"].attrs
    assert graph.nodes["policy_tag:gone"].attrs["mask"] == "null"


def test_a_round_mask_publishes_its_step() -> None:
    published = {**declared(SECRET).published(), "mask": {"round": {"step": 10000}}}

    attrs = policy_tags.published_attrs(published)

    assert attrs["mask"] == "round"
    assert attrs["round_step"] == 10000


# R1-S-H1, R1-S-M1, R1-S-L1: references the reader must not lose.


def customers(*fields: AmlField) -> tuple[Graph, Artifact, AmlBlock]:
    graph, found = linked_mart()
    model = block("model", "customers", fields, table="marts.mart")
    semantic_nodes(graph, (model,))
    linked(graph)
    return graph, found, model


def test_a_double_quoted_identifier_keeps_the_tags_of_what_it_names() -> None:
    graph, found, model = customers(
        field("dimension", "quoted", 'lower("email")'),
        field("dimension", "loud", '"EMAIL"'),
        field("dimension", "joined", '{{ #SOURCE.id }} || "email"'),
        field("dimension", "dotted", '"customers"."email"'),
        field("dimension", "inside", '"customers.email"'),
        field("dimension", "plain", '"id"'),
        field("dimension", "spaced", '"e mail"'),
        field("dimension", "unknown", '"nowhere"'),
        field("dimension", "glued", '"em""ail"'),
        field("dimension", "worded", 'x"email"'),
        field("dimension", "literal", "'email'"),
    )

    apply_policy_tags(graph, found, POLICIES, (model,))

    def fallback(name: str) -> object:
        return attr(graph, f"dimension:customers.{name}", "policy_tags_fallback")

    for name in ("quoted", "loud", "joined", "dotted", "inside"):
        assert tags_of(graph, f"dimension:customers.{name}") == [SECRET], name
        assert fallback(name) is None, name
    assert tags_of(graph, "dimension:customers.plain") is None
    # A quoted name the reader cannot name, or one glued to another token,
    # falls back to every tag of the mart.
    for name in ("spaced", "unknown", "glued", "worded"):
        assert tags_of(graph, f"dimension:customers.{name}") == [SECRET], name
        assert fallback(name) is True, name
    # A single-quoted string is a value, not a name.
    assert tags_of(graph, "dimension:customers.literal") is None


@pytest.mark.parametrize(
    "definition", ["email (1)", "email(1)", "lower(email (1))", "mystery(id)"]
)
def test_a_call_of_an_unknown_function_falls_back(definition: str) -> None:
    # P-L2: a bare name before `(` may be a column, which then loses its tags.
    graph, found, model = customers(field("dimension", "called", definition))

    apply_policy_tags(graph, found, POLICIES, (model,))

    assert tags_of(graph, "dimension:customers.called") == [SECRET]
    assert attr(graph, "dimension:customers.called", "policy_tags_fallback") is True


def test_a_call_of_a_known_function_keeps_exactly_what_it_reads() -> None:
    graph, found, model = customers(
        field("dimension", "plain", "lower(id)"),
        field("measure", "people", "count_distinct(id)"),
    )

    apply_policy_tags(graph, found, POLICIES, (model,))

    assert tags_of(graph, "dimension:customers.plain") is None
    assert attr(graph, "dimension:customers.plain", "policy_tags_fallback") is None
    assert attr(graph, "model:customers", "measure_policy_tags") == {"people": []}


def test_a_metric_names_what_its_selects_group_and_relationships_read() -> None:
    # A metric that reads a name its own `select` gives, a date literal, or
    # `filter`, `group`, `keep_grains` and `relationship` names every column.
    graph, found = linked_mart()
    model = block(
        "model",
        "customers",
        (field("measure", "people", "count_distinct(customers.id)"),),
        table="marts.mart",
    )
    people = "customers.people"
    ids = "unique(customers.id)"
    metrics = {
        "daily": f"{ids} | select(n: count(customers.id)) | sum(n)",
        "mailed": f"{ids} | select(e: count_distinct(customers.email)) | sum(e)",
        "latest": (
            f"{people} | where(customers.id == (max(customers"
            " | filter(customers.id > 0), customers.id) | keep_grains(customers)))"
        ),
        "levels": (
            "customers | group(customers.id) | select(level: customers.people)"
            " | select(c: case(when: level == 0, then: 1, else: 0)) | average(c)"
        ),
        "dated": (
            f"{people} | where(coalesce(customers.id, @2026-01-01)"
            " > @2026-06-01 10:00:00)"
        ),
        "joined": f"{people} | with_relationships(relationship('opened_on', true))",
        "mailers": "count_distinct(customers.email)",
        # A name a select gives that a field also has still adds its tags.
        "shadow": f"{ids} | select(mailers: 1) | sum(mailers)",
        # A name no select of this metric gives stays unnamed.
        "unselected": f"{ids} | select(n: 1) | sum(m)",
        "labelled": f"{people} | where(m: 1) | sum(m)",
        # A select's name reads nothing in its own expression, before the
        # select, or outside the parenthesis that holds it.
        "itself": f"{ids} | select(m: m) | sum(m)",
        "early": f"sum(m) + ({ids} | select(m: 1) | sum(m))",
        "outside": f"({ids} | select(m: 1) | sum(m)) + sum(m)",
        "after_operator": f"{ids} | select(m: 1) | sum(m) + m",
        "after_word": f"{ids} | select(m: 1) | sum(m) or m",
        "after_comma": f"coalesce({ids} | select(m: 1) | sum(m), m)",
        "after_concat": f"{ids} | select(m: 1) | sum(m) || lower(m)",
        "after_call": f"{ids} | select(m: 1) | sum(m) (m)",
        "sibling": f"{ids} | select(a: customers.id | select(m: 1), b: m) | sum(b)",
        # A cast is no label: what it casts is read.
        "cast": f"{ids} | select(mailers::text)",
        "cast_unknown": f"{ids} | select(m::text)",
        # A name that is also a column of the dataset's models takes its tags.
        "column": f"{ids} | select(email: 1) | sum(email)",
    }
    dataset = block(
        "dataset",
        "shop",
        tuple(
            field("metric", name, text, owner="shop") for name, text in metrics.items()
        ),
        models=("customers",),
    )
    semantic_nodes(graph, (model, dataset))
    linked(graph)

    apply_policy_tags(graph, found, POLICIES, (model, dataset))

    def fallback(name: str) -> object:
        return attr(graph, f"metric:shop.{name}", "policy_tags_fallback")

    for name in ("daily", "latest", "levels", "dated", "joined"):
        assert tags_of(graph, f"metric:shop.{name}") is None, name
        assert fallback(name) is None, name
    for name in ("mailed", "mailers", "shadow", "column", "cast"):
        assert tags_of(graph, f"metric:shop.{name}") == [SECRET], name
        assert fallback(name) is None, name
    for name in (
        "unselected", "labelled", "itself", "early", "outside", "after_operator",
        "after_word", "after_comma", "after_concat", "after_call", "sibling",
        "cast_unknown",
    ):  # fmt: skip
        assert tags_of(graph, f"metric:shop.{name}") == [SECRET], name
        assert fallback(name) is True, name


def teams_and_people() -> tuple[Graph, Artifact, tuple[AmlBlock, AmlBlock]]:
    """The semantic model `customers` over a mart with a tagged email, and
    `teams` over a mart with no tagged column."""
    graph, found = linked_mart()
    dbt_model(graph, "teams_mart", "team_id")
    nodes = found["nodes"]
    assert isinstance(nodes, dict)
    nodes["model.p.teams_mart"] = node("model", "teams_mart", [])
    people = block(
        "model",
        "customers",
        (
            field("dimension", "email", "{{ #SOURCE.email }}"),
            field("dimension", "id", "{{ #SOURCE.id }}"),
        ),
        table="marts.mart",
    )
    teams = block(
        "model",
        "teams",
        (field("dimension", "team_id", "{{ #SOURCE.team_id }}", owner="teams"),),
        table="marts.teams_mart",
    )
    return graph, found, (people, teams)


def over_teams(
    name: str, definition: str, owner: str = "shop", aql: bool = True
) -> AmlField:
    return field("dimension", name, definition, owner=owner, model="teams", aql=aql)


def apply_to_teams(graph: Graph, found: Artifact, blocks: tuple[AmlBlock, ...]) -> None:
    semantic_nodes(graph, blocks)
    linked(graph)
    graph.add_edge(Edge("model:teams", "dbt_model:teams_mart", "table", "reads"))
    apply_policy_tags(graph, found, POLICIES, blocks)


def test_a_dataset_dimension_takes_the_tags_of_a_metric_it_names_bare() -> None:
    """A total over another model's tagged column, held per row of `teams`."""
    graph, found, models = teams_and_people()
    per_team = "| dimensionalize(teams.team_id)"
    dataset = block(
        "dataset",
        "shop",
        (
            field("metric", "top", "max(customers.email)", owner="shop"),
            field("metric", "heads", "count(customers.id)", owner="shop"),
            over_teams("team_top", f"top {per_team}"),
            over_teams("team_top_quoted", f'"TOP" {per_team}'),
            over_teams("team_heads", f"heads {per_team}"),
            over_teams("team_lost", f"nowhere {per_team}"),
            over_teams("team_unknown_call", f"mystery(heads) {per_team}"),
            # A metric that reads the dimension carries its tags on.
            field("metric", "best", "max(teams.team_top)", owner="shop"),
        ),
        models=("customers", "teams"),
    )

    apply_to_teams(graph, found, (*models, dataset))

    def fallback(name: str) -> object:
        return attr(graph, f"dimension:teams.{name}", "policy_tags_fallback")

    for name in ("team_top", "team_top_quoted"):
        assert tags_of(graph, f"dimension:teams.{name}") == [SECRET], name
        assert fallback(name) is None, name
    # A name nobody knows may be any model's of the dataset, not only its own.
    for name in ("team_lost", "team_unknown_call"):
        assert tags_of(graph, f"dimension:teams.{name}") == [SECRET], name
        assert fallback(name) is True, name
    assert tags_of(graph, "metric:shop.best") == [SECRET]
    # One that names only untagged columns still carries no tag.
    assert tags_of(graph, "dimension:teams.team_heads") is None
    assert tags_of(graph, "dimension:teams.team_id") is None


def test_a_dataset_dimension_takes_the_tags_of_one_it_names() -> None:
    graph, found, models = teams_and_people()
    dataset = block(
        "dataset",
        "shop",
        (
            replace(
                over_teams("team_key", "lower(teams.team_id)"),
                tags=("policy:other",),
            ),
            over_teams("team_through", "teams.team_key"),
        ),
        models=("teams",),
    )

    apply_to_teams(graph, found, (*models, dataset))

    assert tags_of(graph, "dimension:teams.team_key") == [OTHER]
    assert tags_of(graph, "dimension:teams.team_through") == [OTHER]


@pytest.mark.parametrize("tagged_first", [True, False])
@pytest.mark.parametrize("known", [True, False])
def test_a_dimension_two_datasets_declare_takes_the_tags_of_both(
    tagged_first: bool, known: bool
) -> None:
    """The catalog holds one node for a dimension two datasets declare alike,
    while a bare name in it is each dataset's own metric."""
    graph, found, models = teams_and_people()
    text = "total | dimensionalize(teams.team_id)"
    secret = "max(customers.email)" if known else "max(customers.nowhere)"
    tagged = block(
        "dataset",
        "people",
        (
            field("metric", "total", secret, owner="people"),
            over_teams("team_total", text, "people"),
        ),
        models=("customers", "teams"),
    )
    plain = block(
        "dataset",
        "shop",
        (
            field("metric", "total", "count(teams.team_id)", owner="shop"),
            over_teams("team_total", text),
        ),
        models=("teams",),
    )
    datasets = (tagged, plain) if tagged_first else (plain, tagged)

    apply_to_teams(graph, found, (*models, *datasets))

    assert tags_of(graph, "dimension:teams.team_total") == [SECRET]
    assert tags_of(graph, "metric:shop.total") is None


@pytest.mark.parametrize("tagged_first", [True, False])
def test_a_name_one_of_two_datasets_does_not_hold_falls_back(
    tagged_first: bool,
) -> None:
    graph, found, models = teams_and_people()
    text = "total | dimensionalize(teams.team_id)"
    without = block(
        "dataset",
        "people",
        (over_teams("team_total", text, "people"),),
        models=("customers", "teams"),
    )
    plain = block(
        "dataset",
        "shop",
        (
            field("metric", "total", "count(teams.team_id)", owner="shop"),
            over_teams("team_total", text),
        ),
        models=("teams",),
    )
    datasets = (without, plain) if tagged_first else (plain, without)

    apply_to_teams(graph, found, (*models, *datasets))

    assert tags_of(graph, "dimension:teams.team_total") == [SECRET]
    assert attr(graph, "dimension:teams.team_total", "policy_tags_fallback") is True


@pytest.mark.parametrize(
    ("definition", "aql"),
    [("pay * 2", False), ("{{ pay }}", True), ("pay (1)", True)],
)
def test_a_metric_name_that_is_no_reference_adds_tags_and_still_falls_back(
    definition: str, aql: bool
) -> None:
    """In @sql a bare word is a column, which the catalog may not know, so a
    metric of the same name never takes the fallback away."""
    graph, found, models = teams_and_people()
    tagged = replace(
        field("metric", "pay", "count(customers.id)", owner="shop"),
        tags=("policy:other",),
    )
    dataset = block(
        "dataset",
        "shop",
        (tagged, over_teams("team_pay", definition, aql=aql)),
        models=("customers", "teams"),
    )

    apply_to_teams(graph, found, (*models, dataset))

    assert tags_of(graph, "dimension:teams.team_pay") == [OTHER, SECRET]
    assert attr(graph, "dimension:teams.team_pay", "policy_tags_fallback") is True


@pytest.mark.parametrize("sql_first", [True, False])
def test_a_dimension_one_dataset_writes_in_sql_keeps_its_fallback(
    sql_first: bool,
) -> None:
    graph, found, models = teams_and_people()
    blocks = [
        block(
            "dataset",
            name,
            (
                field("metric", "pay", "count(customers.id)", owner=name),
                over_teams("team_pay", "pay", name, aql=name == "shop"),
            ),
            models=("customers", "teams"),
        )
        for name in ("people", "shop")
    ]

    ordered = blocks if sql_first else blocks[::-1]
    apply_to_teams(graph, found, (*models, *ordered))

    assert tags_of(graph, "dimension:teams.team_pay") == [SECRET]
    assert attr(graph, "dimension:teams.team_pay", "policy_tags_fallback") is True


def bare_fields() -> tuple[AmlField, ...]:
    """Dimensions that write no definition, over a mart of `email`, which
    carries a tag, and `id`, which does not; and what reads each of them."""
    return (
        field("dimension", "email", None, bare=True),
        field("dimension", "id", None, bare=True),
        # No such column.
        field("dimension", "gone", None, bare=True),
        # An empty definition is not a missing one, and a measure has no column.
        field("dimension", "blank", None),
        field("measure", "total", None, bare=True),
        field("measure", "mailed", "count_distinct(customers.email)"),
        field("dimension", "label", "{{ #SOURCE.id }} || {{ email }}"),
    )


def test_a_dimension_without_a_definition_takes_the_tags_of_its_own_column() -> None:
    graph, found = linked_mart()
    model = block("model", "customers", bare_fields(), table="marts.mart")
    dataset = block(
        "dataset",
        "shop",
        (
            field("metric", "people", "count_distinct(customers.id)", owner="shop"),
            field("metric", "mails", "count_distinct(customers.email)", owner="shop"),
            field("metric", "lost", "count_distinct(customers.gone)", owner="shop"),
        ),
        models=("customers",),
    )
    semantic_nodes(graph, (model, dataset))
    linked(graph)

    apply_policy_tags(graph, found, POLICIES, (model, dataset))

    def fallback(id: str) -> object:
        return attr(graph, id, "policy_tags_fallback")

    # The tagged column's tag reaches the dimension and what reads it.
    for id in (
        "dimension:customers.email",
        "dimension:customers.label",
        "metric:shop.mails",
    ):
        assert tags_of(graph, id) == [SECRET], id
        assert fallback(id) is None, id
    # Its untagged sibling takes none.
    assert tags_of(graph, "metric:shop.people") is None
    assert fallback("metric:shop.people") is None
    for id in ("dimension:customers.gone", "dimension:customers.blank"):
        assert tags_of(graph, id) == [SECRET], id
        assert fallback(id) is True, id
    assert tags_of(graph, "metric:shop.lost") == [SECRET]
    assert attr(graph, "model:customers", "measure_policy_tags") == {
        "total": [SECRET],
        "mailed": [SECRET],
    }


@pytest.mark.parametrize(
    ("name", "table", "mart", "owner"),
    [
        # A name that differs from the column's only by case.
        ("ID", "marts.mart", True, "customers"),
        # A mart the catalog does not link, a table it does not know, a query.
        ("id", "marts.mart", False, "customers"),
        ("id", "elsewhere.things", False, "customers"),
        ("id", None, False, "customers"),
        # A dimension a dataset declares on the model is not the model's own.
        ("id", "marts.mart", True, "shop"),
    ],
)
def test_a_dimension_without_a_definition_falls_back_where_its_column_is_not_plain(
    name: str, table: str | None, mart: bool, owner: str
) -> None:
    graph, found = linked_mart()
    one = field("dimension", name, None, owner=owner, model="customers", bare=True)
    own = owner == "customers"
    model = block("model", "customers", (one,) if own else (), table=table)
    dataset = block("dataset", "shop", () if own else (one,), models=("customers",))
    semantic_nodes(graph, (model, dataset))
    if mart:
        linked(graph)

    apply_policy_tags(graph, found, POLICIES, (model, dataset))

    assert SECRET in (tags_of(graph, f"dimension:customers.{name}") or [])
    assert attr(graph, f"dimension:customers.{name}", "policy_tags_fallback") is True


def test_a_dimension_without_a_definition_falls_back_beside_a_column_like_it() -> None:
    # A warehouse that folds case could read either column.
    graph, found = linked_mart()
    dbt = Node("dbt_column:mart.Id", "dbt_column", "mart", "Id")
    graph.add_node(dbt)
    graph.add_edge(Edge(dbt.id, "dbt_model:mart", "column", "contains"))
    model = block(
        "model",
        "customers",
        (field("dimension", "id", None, bare=True),),
        table="marts.mart",
    )
    semantic_nodes(graph, (model,))
    linked(graph)

    apply_policy_tags(graph, found, POLICIES, (model,))

    assert tags_of(graph, "dimension:customers.id") == [SECRET]
    assert attr(graph, "dimension:customers.id", "policy_tags_fallback") is True


@pytest.mark.parametrize("mart", [True, False])
@pytest.mark.parametrize(
    ("definition", "named"),
    [
        ("(select(email::text))", True),
        ('(select ("email"::text))', True),
        ("{{ #SOURCE.id }} || (select(id::text, email::text))", True),
        ("(select(nowhere::text))", False),
    ],
)
def test_a_cast_in_a_sql_select_keeps_the_tags_of_what_it_casts(
    definition: str, named: bool, mart: bool
) -> None:
    graph, found = linked_mart()
    model = block(
        "model",
        "customers",
        (
            field("dimension", "cast", definition),
            field("measure", "top", f"max({definition})"),
        ),
        table="marts.mart",
    )
    semantic_nodes(graph, (model,))
    if mart:
        linked(graph)

    apply_policy_tags(graph, found, POLICIES, (model,))

    assert tags_of(graph, "dimension:customers.cast") == [SECRET]
    fell_back = attr(graph, "dimension:customers.cast", "policy_tags_fallback")
    assert fell_back is (None if named and mart else True)
    assert attr(graph, "model:customers", "measure_policy_tags") == {"top": [SECRET]}


@pytest.mark.parametrize(
    "definition",
    ["{{ #SOURCE.id }} // email", "{{ #SOURCE.id }} //email", "{{ #SOURCE.id }}//2"],
)
def test_integer_division_is_never_read_as_a_comment(definition: str) -> None:
    graph, found, model = customers(field("dimension", "halved", definition))

    apply_policy_tags(graph, found, POLICIES, (model,))

    assert tags_of(graph, "dimension:customers.halved") == [SECRET]
    assert attr(graph, "dimension:customers.halved", "policy_tags_fallback") is True


def test_a_reference_cycle_gives_every_field_in_it_every_tag() -> None:
    graph, found, model = customers(
        field("dimension", "a", "{{ b }} || {{ #SOURCE.email }}"),
        field("dimension", "b", "{{ a }}"),
        field("dimension", "c", "{{ #SOURCE.id }} || {{ d }}"),
        field("dimension", "d", "{{ c }}"),
    )

    apply_policy_tags(graph, found, POLICIES, (model,))

    for name in ("a", "b", "c", "d"):
        id = f"dimension:customers.{name}"
        assert tags_of(graph, id) == [OTHER, SECRET], name
        assert attr(graph, id, "policy_tags_fallback") is True, name


# R1-S-L4: an unlinked semantic model matches a relation only exactly.


@pytest.mark.parametrize("table", ["elsewhere.mart", "mart", "other.db.mart"])
def test_an_unlinked_model_never_matches_a_relation_by_its_last_name(
    table: str,
) -> None:
    graph, found = linked_mart()
    model = block(
        "model", "customers", (field("dimension", "id", "{{ #SOURCE.id }}"),),
        table=table,
    )  # fmt: skip
    semantic_nodes(graph, (model,))

    apply_policy_tags(graph, found, POLICIES, (model,))

    assert tags_of(graph, "dimension:customers.id") == [OTHER, SECRET]
    assert attr(graph, "dimension:customers.id", "policy_tags_fallback") is True


@pytest.mark.parametrize("table", ["raw.customers", '"db"."raw"."customers"'])
def test_an_unlinked_model_matching_a_relation_exactly_takes_its_tags(
    table: str,
) -> None:
    graph, found = linked_mart()
    model = block(
        "model", "customers", (field("dimension", "id", "{{ #SOURCE.id }}"),),
        table=table,
    )  # fmt: skip
    semantic_nodes(graph, (model,))

    apply_policy_tags(graph, found, POLICIES, (model,))

    assert tags_of(graph, "dimension:customers.id") == [SECRET]


# R1-S-L3 and R1-S-L5: unfit masks on arrays and on measures.

MASKS = (
    "sha256",
    "sha256_number",
    "round",
    "null",
    "constant",
    "deny",
    "last4",
    "year",
)


@pytest.mark.parametrize("kind", ["INTEGER[]", "VARCHAR[]", "DATE[3]", "ARRAY<INT64>"])
def test_an_array_fits_only_masks_that_replace_the_whole_value(kind: str) -> None:
    graph = Graph()
    graph.add_node(Node("dbt_model:mart", "dbt_model", "mart", "mart"))
    column = "dbt_column:mart.list"
    graph.add_node(
        Node(column, "dbt_column", "mart", "list", attrs={"data_type": kind})
    )
    graph.add_edge(Edge(column, "dbt_model:mart", "column", "contains"))
    policies = {f"m_{mask}": declared(f"m_{mask}", mask) for mask in MASKS}
    mart = node(
        "model", "mart", [],
        columns={"list": {"name": "list", "meta": {"policy_tags": list(policies)}}},
    )  # fmt: skip

    apply_policy_tags(graph, manifest({"model.p.mart": mart}, {}), policies, ())

    assert attr(graph, column, "policy_tags_unfit") == [
        "m_last4", "m_round", "m_sha256_number", "m_year",
    ]  # fmt: skip


def test_a_measures_unfit_tags_are_recorded_on_its_model() -> None:
    graph = raw_graph()
    dbt_model(graph, "mart", "email", "amount")
    graph.add_edge(Edge("dbt_column:mart.email", EMAIL, "column", "pass_through"))
    graph.add_edge(
        Edge(
            "dbt_column:mart.amount",
            raw_column_id("raw", "customers", "id"),
            "column",
            "pass_through",
        )
    )
    policies = {SECRET: declared(SECRET), "rounded": declared("rounded", "round")}
    columns: dict[str, Artifact] = {
        "email": {"name": "email", "meta": {"policy_tags": [SECRET]}},
        "amount": {"name": "amount", "meta": {"policy_tags": ["rounded"]}},
    }
    found = manifest(
        {"model.p.mart": node("model", "mart", [SOURCE_ID], columns=columns)},
        source({"email": [SECRET], "id": ["rounded"]}),
    )
    model = block(
        "model",
        "customers",
        (
            field("measure", "total", "sum(amount)", type="number"),
            field("measure", "first_email", "min(email)", type="string"),
            field("measure", "rounded_text", "min(amount)", type="string"),
            field("measure", "people", "count_distinct(email)"),
        ),
        table="marts.mart",
    )
    semantic_nodes(graph, (model,))
    linked(graph)

    apply_policy_tags(graph, found, policies, (model,))

    assert attr(graph, "model:customers", "measure_policy_tags") == {
        "first_email": [SECRET],
        "people": [SECRET],
        "rounded_text": ["rounded"],
        "total": ["rounded"],
    }
    assert attr(graph, "model:customers", "measure_policy_tags_unfit") == {
        "rounded_text": ["rounded"],
    }


# General Medium of fix 3d: the api places each tag a measure or metric does
# not list as its own on a column the plan reads. A tag from the fallback, or
# one a referenced field holds on no column, sits on none, so it is listed as
# the field's own.


def test_fallback_and_referenced_unplaced_tags_are_published_as_own() -> None:
    graph, found = linked_mart()
    tagged = replace(field("measure", "tagged", "count(id)"), tags=("policy:other",))
    model = block(
        "model",
        "customers",
        (
            field("measure", "mystery", "count_distinct(nowhere)"),
            field("measure", "known", "count_distinct({{ #SOURCE.email }})"),
            tagged,
            field("measure", "doubled", "{{ mystery }} * 2"),
            field("measure", "twice", "{{ tagged }} * 2"),
            # A reference cycle names no column it reads, so each field in
            # it, and each that reads one, takes every tag as its own.
            field("measure", "loop_a", "{{ loop_b }} + 1"),
            field("measure", "loop_b", "{{ loop_a }} * 2"),
            field("measure", "over_loop", "{{ loop_a }} * 3"),
        ),
        table="marts.mart",
    )
    dataset = block(
        "dataset",
        "ds",
        (
            field("metric", "over_mystery", "customers.mystery", owner="ds"),
            field("metric", "over_known", "customers.known", owner="ds"),
        ),
        models=("customers",),
    )
    semantic_nodes(graph, (model, dataset))
    linked(graph)

    apply_policy_tags(graph, found, POLICIES, (model, dataset))

    every = sorted([OTHER, SECRET])
    assert attr(graph, "model:customers", "measure_policy_tags") == {
        "doubled": [SECRET],
        "known": [SECRET],
        "loop_a": every,
        "loop_b": every,
        "mystery": [SECRET],
        "over_loop": every,
        "tagged": [OTHER],
        "twice": [OTHER],
    }
    assert attr(graph, "model:customers", "measure_policy_tags_own") == {
        "doubled": [SECRET],
        "known": [],
        "loop_a": every,
        "loop_b": every,
        "mystery": [SECRET],
        "over_loop": every,
        "tagged": [OTHER],
        "twice": [OTHER],
    }
    assert tags_of(graph, "metric:ds.over_mystery") == [SECRET]
    assert attr(graph, "metric:ds.over_mystery", "policy_tags_own") == [SECRET]
    assert tags_of(graph, "metric:ds.over_known") == [SECRET]
    assert attr(graph, "metric:ds.over_known", "policy_tags_own") == []


def _staged_graph(mart_email_edge: str) -> Graph:
    """raw.customers -> stg -> mart, whose email reads stg's through
    `mart_email_edge`, and a computed stg column beside it."""
    graph = raw_graph()
    dbt_model(graph, "stg", "email", "id", "domain")
    dbt_model(graph, "mart", "email", "id")
    raw_id = raw_column_id("raw", "customers", "id")
    graph.add_edge(Edge("dbt_column:stg.email", EMAIL, "column", "rename"))
    graph.add_edge(Edge("dbt_column:stg.id", raw_id, "column", "pass_through"))
    graph.add_edge(Edge("dbt_column:stg.domain", EMAIL, "column", "transformation"))
    graph.add_edge(
        Edge("dbt_column:mart.email", "dbt_column:stg.email", "column", mart_email_edge)
    )
    graph.add_edge(Edge("dbt_column:mart.id", "dbt_column:stg.id", "column", "rename"))
    return graph


# Wave 4, now explicit: a tag on a model column must also be on every column
# it passes through unchanged or renamed; mb check refuses the gap with
# upstream_untagged, and the runtime publishes declared tags only.

STAGED = (
    "select email, id, lower(email) as domain from {{ source('raw', 'customers') }}"
)


def _staged(mart_sql: str, **more: Artifact) -> Artifact:
    """raw.customers -> stg -> mart, whose email is tagged and reads stg's
    through `mart_sql`, and a computed stg column beside it."""
    stg = node(
        "model",
        "stg",
        [SOURCE_ID],
        schema="staging",
        columns={
            name: {"name": name, "meta": {}} for name in ("email", "id", "domain")
        },
    )
    stg["raw_code"] = STAGED
    mart = node(
        "model",
        "mart",
        ["model.p.stg"],
        columns={
            "email": {"name": "email", "meta": {"policy_tags": [OTHER]}},
            "id": {"name": "id", "meta": {}},
        },
    )
    mart["raw_code"] = mart_sql
    clear = source({"email": [], "id": []})
    return manifest({"model.p.stg": stg, "model.p.mart": mart, **more}, clear)


def upward(found: Artifact) -> set[tuple[str, str, str]]:
    lineage = trace_lineage(found, POLICIES, "duckdb")
    return {(each.column.address, each.tag, each.parent) for each in lineage.upward}


def test_a_model_column_tag_passing_untagged_columns_through_is_refused() -> None:
    found = _staged("select email, id from {{ ref('stg') }}")

    assert upward(found) == {
        ("mart.email", OTHER, "stg.email"),
        ("mart.email", OTHER, "raw.customers.email"),
    }
    graph = _staged_graph("pass_through")
    apply_policy_tags(graph, found, POLICIES, ())
    assert tags_of(graph, "dbt_column:mart.email") == [OTHER]
    for clear in ("dbt_column:stg.email", EMAIL, "dbt_column:mart.id"):
        assert tags_of(graph, clear) is None


def test_a_model_column_tag_never_goes_up_through_a_computed_column() -> None:
    found = _staged("select lower(email) as email, id from {{ ref('stg') }}")

    assert upward(found) == set()


def test_a_column_declassifies_a_tag_written_up_its_lineage() -> None:
    reason = "Only the domain is left."
    other = node(
        "model",
        "other",
        ["model.p.stg"],
        columns={"domain": {"name": "domain", "meta": {"declassify": {OTHER: reason}}}},
    )
    # Computed: a pass-through cannot declassify (wave 4b security L1).
    other["raw_code"] = (
        "select split_part(domain, '@', 2) as domain from {{ ref('stg') }}"
    )
    found = _staged(
        "select email, id from {{ ref('stg') }}", **{"model.p.other": other}
    )
    # What mb tags apply --upstream and --downstream write.
    found["sources"] = source({"email": [OTHER], "id": []})
    stg = found["nodes"]["model.p.stg"]["columns"]  # type: ignore[index]
    stg["email"]["meta"] = {"policy_tags": [OTHER]}
    stg["domain"]["meta"] = {"policy_tags": [OTHER]}

    lineage = trace_lineage(found, POLICIES, "duckdb")
    assert lineage.gaps == []
    assert lineage.upward == []
    graph = _staged_graph("pass_through")
    dbt_model(graph, "other", "domain")
    apply_policy_tags(graph, found, POLICIES, ())
    assert tags_of(graph, "dbt_column:stg.domain") == [OTHER]
    assert tags_of(graph, "dbt_column:other.domain") is None
    assert attr(graph, "dbt_column:other.domain", "declassified") == {OTHER: reason}
