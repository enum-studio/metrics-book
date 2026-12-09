"""Policy tags on the example project's real manifest: a source tag that
`mb tags apply --downstream` writes onto every derived column reaches the marts
and the semantic fields above them, the runtime publishes declared tags only,
a column whose lineage is unknown is refused by `mb check` until it declares
the tag, and measures carry what they aggregate.

The example's own tags are cleared and a fixture tag goes on a few source
columns, so these cases hold whatever the template tags."""

import copy
import json
import shutil
from pathlib import Path

import pytest

from metrics_book.project import ProjectError
from metrics_book.project.column_tags import downstream, trace_lineage
from metrics_book.project.package_hooks import locked_revisions
from metrics_book.project.policy_tags import PolicyTag, load_policy_tags
from metrics_book.semantic_source import read_semantic_source
from metrics_book_runner.artifacts import read_file
from metrics_book_runner.catalog.dbt import Artifact, mart_relations, read_dbt
from metrics_book_runner.catalog.graph import (
    Edge,
    Graph,
    Node,
    raw_column_id,
    raw_table_id,
)
from metrics_book_runner.catalog.policy_tags import (
    apply_policy_tags,
    column_tags,
    published_attrs,
)
from metrics_book_runner.catalog.semantic import read_semantic
from metrics_book_runner.jobs.policy_tag_lineage import column_rows

CHECKOUT = Path(__file__).parents[4]
EXAMPLE = CHECKOUT / "examples/ecommerce"
# The example's locked package revisions, as mb check and the lineage step
# trace with them: without them every package hook is unlisted, and every
# project model is untraced.
PINS = locked_revisions(EXAMPLE)
COUNTRY = "dbt_column:dim_customers_base__customers.customer_country_code"
COUNTRY_DIMENSION = "dimension:dim_customers_base__customers.customer_country_code"
ORDER_ID = "dbt_column:fct_orders_base__orders.order_id"
CONSENT = "dimension:dim_customers_base__customers.has_marketing_consent"
CONTACT = "contact"
# The source columns the fixture tag goes on, by source table.
CONTACT_COLUMNS = {
    "customers": ("country_code", "customer_id", "accepts_marketing"),
    "orders": ("customer_id",),
}


def declared(name: str, mask: str | None = "sha256") -> PolicyTag:
    return PolicyTag(
        name=name,
        description=f"The {name} fixture tag.",
        applies_when="On the source column where the value enters.",
        examples=(name,),
        mask=mask,
        aggregates="count_only",
    )


FIXTURE = {CONTACT: declared(CONTACT)}


def cleared(column: dict[str, object]) -> None:
    """Drops every tag and declassification the example's column declares."""
    for owner in (column, column.get("config")):
        meta = owner.get("meta") if isinstance(owner, dict) else None
        if isinstance(meta, dict):
            for key in ("pii", "policy_tags", "declassify"):
                meta.pop(key, None)


@pytest.fixture
def manifest(template_semantic_state: Path) -> Artifact:
    """The example's manifest with its tags cleared and `contact` on
    CONTACT_COLUMNS."""
    loaded: Artifact = json.loads(
        (template_semantic_state / "build/manifest.json").read_text()
    )
    for owner in (*loaded["sources"].values(), *loaded["nodes"].values()):
        for column in (owner.get("columns") or {}).values():
            cleared(column)
    for source in loaded["sources"].values():
        for name in CONTACT_COLUMNS.get(source["identifier"], ()):
            source["columns"][name]["meta"]["policy_tags"] = [CONTACT]
    return loaded


def written_downstream(manifest: Artifact, policies: dict[str, PolicyTag]) -> Artifact:
    """The manifest after `mb tags apply <tag> <source column> --downstream`
    for every tag a source column carries: each column derived from it, and
    not declassifying the tag, carries the tag in its own meta."""
    changed = copy.deepcopy(manifest)
    lineage = trace_lineage(changed, policies, "duckdb", PINS)
    for column in list(lineage.columns.values()):
        if not column.owner.startswith("source."):
            continue
        for tag in sorted(column.own):
            for target in downstream(lineage, column, tag).targets:
                written = changed["nodes"][target.owner]["columns"]
                entry = next(
                    each
                    for key, each in written.items()
                    if str(each.get("name") or key) == target.name
                )
                meta = entry.setdefault("meta", {})
                meta["policy_tags"] = sorted({*meta.get("policy_tags", []), tag})
    return changed


def tagged(
    manifest: Artifact,
    policies: dict[str, PolicyTag] | None = None,
    root: Path = EXAMPLE,
    *,
    apply: bool = True,
) -> Graph:
    """The example's graph with tags applied, over raw tables as dlt would
    record them for the manifest's sources. With `apply`, the source tags are
    first written downstream as `mb tags apply --downstream` writes them."""
    policies = FIXTURE if policies is None else policies
    if apply:
        manifest = written_downstream(manifest, policies)
    raw = Graph()
    for source in manifest["sources"].values():
        table = raw_table_id(source["schema"], source["identifier"])
        raw.add_node(Node(table, "raw_table", "raw", source["identifier"]))
        for name, column in source["columns"].items():
            id = raw_column_id(source["schema"], source["identifier"], name)
            raw.add_node(
                Node(
                    id,
                    "raw_column",
                    "raw",
                    name,
                    attrs={"dlt_type": column["data_type"] or "text"},
                )
            )
            raw.add_edge(Edge(id, table, "column", "contains"))
    read = read_dbt(manifest, {"nodes": {}}, raw, "duckdb")
    # As the catalog sync links an AML model's table_name to its mart.
    aliases = {relation: name for name, relation in mart_relations(manifest).items()}
    graph = read_semantic(root, read.graph, mart_aliases=aliases)
    _, blocks = read_semantic_source(root / "semantic", read_file)
    apply_policy_tags(graph, manifest, policies, blocks)
    return graph


def tags_of(graph: Graph, id: str) -> object:
    return graph.nodes[id].attrs.get("policy_tags")


def model_named(manifest: Artifact, name: str) -> dict[str, object]:
    return next(
        node
        for node in manifest["nodes"].values()
        if node["resource_type"] == "model" and node["name"] == name
    )


def test_a_source_tag_written_downstream_reaches_a_mart_column_and_its_dimension(
    manifest: Artifact,
) -> None:
    graph = tagged(manifest)

    assert tags_of(graph, "raw_column:raw_sample_ecommerce.customers.country_code") == [
        CONTACT
    ]
    assert tags_of(graph, COUNTRY) == [CONTACT]
    assert tags_of(graph, COUNTRY_DIMENSION) == [CONTACT]
    assert tags_of(graph, ORDER_ID) is None
    policy = graph.nodes["policy_tag:contact"]
    assert policy.kind == "policy_tag"
    assert policy.attrs == published_attrs(FIXTURE[CONTACT].published())
    assert policy.attrs["mask"] == "sha256"
    assert policy.attrs["aggregates"] == "count_only"


def test_the_run_records_every_column_with_its_declared_tags(
    manifest: Artifact,
) -> None:
    """The lineage step writes these before publish: a tagged column with its
    tags, and an untagged one with none, so a reader can tell it apart from a
    column the run never saw."""
    graph = tagged(manifest)
    columns = column_tags(graph)

    assert columns[COUNTRY] == (["contact"], [])
    assert columns[ORDER_ID] == ([], [])
    assert columns["raw_column:raw_sample_ecommerce.customers.country_code"] == (
        ["contact"],
        [],
    )
    assert set(columns) == {
        id
        for id, node in graph.nodes.items()
        if node.kind in ("dbt_column", "raw_column")
    }


def test_a_mart_with_an_alias_is_recorded_under_its_model_and_served_relation(
    manifest: Artifact,
) -> None:
    """A model whose name is over a relation-name limit sets an alias, and
    publish serves it under the alias that AML's table_name and a compiled
    plan read. The catalog and the lineage record name its columns by the
    model, as `mb check` does, and the record keeps the relation beside each
    mart column, so the API finds the record of the relation a plan reads."""
    long = "fct_orders_base__orders_by_customer_and_order_line_model"
    model_named(manifest, "fct_orders_base__orders")["name"] = long
    graph = tagged(manifest)

    assert mart_relations(manifest)[long] == "fct_orders_base__orders"
    # The AML model on the alias reads the model's mart and its columns.
    assert (
        "model:fct_orders_base__orders",
        f"dbt_model:{long}",
    ) in {(edge.child_id, edge.parent_id) for edge in graph.edges}
    rows = {
        str(row["node_id"]): row
        for row in column_rows(column_tags(graph), mart_relations(manifest))
    }
    assert rows[f"dbt_column:{long}.order_id"]["relation"] == "fct_orders_base__orders"
    assert ORDER_ID not in rows
    # A mart served under its own name keeps that name as its relation.
    assert rows[COUNTRY]["relation"] == "dim_customers_base__customers"
    # A raw column and a column of a model publish does not serve have none.
    assert (
        "relation" not in rows["raw_column:raw_sample_ecommerce.customers.country_code"]
    )
    staged = [id for id in rows if id.startswith("dbt_column:stg_")]
    assert staged
    assert all("relation" not in rows[id] for id in staged)


def test_every_template_semantic_field_names_what_it_reads(
    manifest: Artifact,
) -> None:
    graph = tagged(manifest)

    # Every semantic field names its references precisely, so none falls back.
    fallbacks = [
        id for id, node in graph.nodes.items() if "policy_tags_fallback" in node.attrs
    ]
    assert fallbacks == [], "\n".join(fallbacks)


def test_meta_pii_is_a_tag_only_where_the_project_declares_pii(
    manifest: Artifact,
) -> None:
    changed = copy.deepcopy(manifest)
    for source in changed["sources"].values():
        for column in source["columns"].values():
            column["meta"] = {"pii": True}

    graph = tagged(changed, policies={})
    declaring = tagged(changed, policies={"pii": declared("pii")})

    assert not any("policy_tags" in node.attrs for node in graph.nodes.values())
    assert not any(node.kind == "policy_tag" for node in graph.nodes.values())
    assert tags_of(declaring, COUNTRY) == ["pii"]


def test_a_measure_carries_the_tags_of_the_column_it_aggregates(
    manifest: Artifact,
) -> None:
    graph = tagged(manifest)

    measures = graph.nodes["model:fct_orders_base__orders"].attrs["measure_policy_tags"]
    assert isinstance(measures, dict)
    # count(distinct fct_orders_base__orders.customer_id)
    assert measures["number_of_ordering_customers"] == [CONTACT]
    metric = "metric:ecommerce_customers.number_of_ordering_customers"
    assert tags_of(graph, metric) == [CONTACT]


def test_every_measure_is_listed_and_an_untagged_one_with_no_tags(
    manifest: Artifact,
) -> None:
    # The api gives a measure its model's map leaves out every tag of the
    # model, so the map names every measure (R3a-H1).
    graph = tagged(manifest)

    for node in graph.nodes.values():
        if node.kind != "model":
            continue
        measures = node.attrs["measure_policy_tags"]
        assert isinstance(measures, dict)
        assert all(isinstance(tags, list) for tags in measures.values())
    orders = graph.nodes["model:fct_orders_base__orders"].attrs["measure_policy_tags"]
    assert isinstance(orders, dict)
    assert [] in orders.values()


def test_a_reasoned_declassify_is_never_written_and_is_published(
    manifest: Artifact,
) -> None:
    changed = copy.deepcopy(manifest)
    column = model_named(changed, "dim_customers_base__customers")["columns"]
    assert isinstance(column, dict)
    column["customer_country_code"]["meta"] = {
        "declassify": {CONTACT: "A country is shared by many people"}
    }

    graph = tagged(changed)

    assert tags_of(graph, COUNTRY) is None
    assert graph.nodes[COUNTRY].attrs["declassified"] == {
        CONTACT: "A country is shared by many people"
    }
    assert tags_of(graph, COUNTRY_DIMENSION) is None


@pytest.mark.parametrize(
    "meta",
    [
        {"declassify": {CONTACT: ""}},
        {"declassify": {CONTACT: None}},
        {"declassify": [CONTACT]},
        {"declassify": {CONTACT: "declared here too"}, "policy_tags": [CONTACT]},
    ],
)
def test_a_declassify_without_a_reason_or_of_an_own_tag_keeps_it(
    manifest: Artifact, meta: dict[str, object]
) -> None:
    changed = copy.deepcopy(manifest)
    columns = model_named(changed, "dim_customers_base__customers")["columns"]
    assert isinstance(columns, dict)
    columns["customer_country_code"]["meta"] = meta

    graph = tagged(changed)

    assert tags_of(graph, COUNTRY) == [CONTACT]
    assert "declassified" not in graph.nodes[COUNTRY].attrs


def test_a_column_with_unknown_lineage_is_refused_until_it_declares_the_tag(
    manifest: Artifact,
) -> None:
    changed = written_downstream(manifest, FIXTURE)
    model_named(changed, "fct_orders_base__orders")["compiled_code"] = "select from ("

    graph = tagged(changed, apply=False)
    gaps = {
        (gap.column.address, gap.tag)
        for gap in trace_lineage(changed, FIXTURE, "duckdb", PINS).gaps
    }

    # order_id traces to orders.order_id alone; unresolved, mb check refuses it
    # every tag of every column the model reads, customer_id's among them. The
    # runtime publishes what it declares, nothing more.
    assert ("fct_orders_base__orders.order_id", CONTACT) in gaps
    assert tags_of(graph, ORDER_ID) is None
    assert "policy_tags_fallback" not in graph.nodes[ORDER_ID].attrs
    model_named(changed, "fct_orders_base__orders")["columns"]["order_id"]["meta"][
        "policy_tags"
    ] = [CONTACT]
    assert tags_of(tagged(changed, apply=False), ORDER_ID) == [CONTACT]


def test_a_semantic_field_adds_its_own_policy_tags_and_keeps_inherited_ones(
    manifest: Artifact, tmp_path: Path
) -> None:
    shutil.copytree(EXAMPLE / "semantic", tmp_path / "semantic")
    aml = next((tmp_path / "semantic").rglob("dim_customers_base__customers.model.aml"))
    text = aml.read_text()
    for name in ("has_marketing_consent", "customer_country_code"):
        text = text.replace(
            f"  dimension {name} {{", f"  @tag('policy:salary')\n  dimension {name} {{"
        )
    aml.write_text(text)

    graph = tagged(manifest, {**FIXTURE, "salary": declared("salary", None)}, tmp_path)

    assert tags_of(graph, CONSENT) == [CONTACT, "salary"]
    assert tags_of(graph, COUNTRY_DIMENSION) == [CONTACT, "salary"]
    assert tags_of(graph, COUNTRY) == [CONTACT]
    assert graph.nodes["policy_tag:salary"].attrs["mask"] == "null"


def test_a_measures_and_a_metrics_own_tags_are_published_apart(
    manifest: Artifact, tmp_path: Path
) -> None:
    # General M1: the api places an inherited tag on the column it came from,
    # and only an own tag marks every aggregate.
    shutil.copytree(EXAMPLE / "semantic", tmp_path / "semantic")
    for path in (tmp_path / "semantic").rglob("*.aml"):
        text = path.read_text()
        for kind, name in (
            ("measure", "number_of_orders"),
            ("metric", "number_of_ordering_customers"),
        ):
            text = text.replace(
                f"  {kind} {name} {{", f"  @tag('policy:salary')\n  {kind} {name} {{"
            )
        path.write_text(text)

    graph = tagged(manifest, {**FIXTURE, "salary": declared("salary", None)}, tmp_path)

    model = graph.nodes["model:fct_orders_base__orders"].attrs
    own = model["measure_policy_tags_own"]
    assert isinstance(own, dict)
    assert own.keys() == model["measure_policy_tags"].keys()
    assert own["number_of_orders"] == ["salary"]
    assert own["number_of_ordering_customers"] == []
    assert model["measure_policy_tags"]["number_of_ordering_customers"] == [CONTACT]
    metric = graph.nodes["metric:ecommerce_customers.number_of_ordering_customers"]
    assert metric.attrs["policy_tags"] == [CONTACT, "salary"]
    assert metric.attrs["policy_tags_own"] == ["salary"]


def write_tags(root: Path, mask_line: str) -> None:
    path = root / "access/policy_tags.yml"
    path.parent.mkdir(parents=True)
    path.write_text(
        "tags:\n"
        "  salary:\n"
        "    description: What a person earns.\n"
        "    applies_when: On the column where a pay figure enters.\n"
        "    examples: [monthly pay]\n"
        f"{mask_line}"
        "    aggregates: deny\n"
    )


def test_a_yaml_null_mask_reaches_the_catalog_as_the_null_mask(
    tmp_path: Path,
) -> None:
    write_tags(tmp_path, "    mask: null\n")

    graph = Graph()
    apply_policy_tags(graph, None, load_policy_tags(tmp_path), ())

    attrs = graph.nodes["policy_tag:salary"].attrs
    assert attrs["mask"] == "null"
    assert "round_step" not in attrs


def test_a_tag_without_a_mask_key_is_refused(tmp_path: Path) -> None:
    write_tags(tmp_path, "")

    with pytest.raises(ProjectError):
        load_policy_tags(tmp_path)


def test_a_catalog_run_on_its_own_traces_with_the_locked_package_revisions(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Without them every package hook counts as unlisted, which flags every
    # project column as locked (round 8 visual finding 7).
    from metrics_book_runner.catalog import policy_tags as module

    seen: list[object] = []

    def lineage_flags(*arguments: object) -> dict[str, object]:
        seen.append(arguments[5] if len(arguments) > 5 else None)
        return {}

    monkeypatch.setattr(module, "lineage_flags", lineage_flags)
    manifest: Artifact = {"metadata": {"project_name": "p"}, "sources": {}, "nodes": {}}
    pins = {"dbt_utils": "1.4.1"}
    apply_policy_tags(Graph(), manifest, {}, (), dialect="duckdb", packages=pins)
    assert seen == [pins]
