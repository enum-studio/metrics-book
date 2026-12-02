"""The catalog's graph, built in memory before it replaces the stored one.

The graph refuses what the database cannot express: a node id added twice, an
edge to a node that is not there, an edge the edge table (the spec's lineage
layers) does not allow, and a relationship that does not join exactly two
fields. Everything the tables themselves enforce, from
a node's kind to the primary key of an edge, is left to them, and the store
reports the constraint that refused.
"""

import hashlib
from collections import deque
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field, replace
from typing import Literal

Kind = Literal[
    "source",
    "resource",
    "raw_table",
    "raw_column",
    "dbt_model",
    "dbt_column",
    "model",
    "dimension",
    "metric",
    "dataset",
    "relationship",
    "term",
    "report",
    "policy_tag",
]
Layer = Literal[
    "source", "raw", "staging", "intermediate", "mart", "semantic", "report"
]
Level = Literal["table", "column"]
EdgeType = Literal[
    "contains",
    "loads",
    "child_table",
    "depends_on",
    "pass_through",
    "rename",
    "transformation",
    "reads",
    "uses",
    "related",
    "joins",
    "built_from",
    "mentions",
]

# What each (child kind, parent kind) pair may be: its level and edge types.
# A model reads a mart only, and a relationship joins exactly two fields;
# Graph.add_edge and Graph.check hold those parts.
EDGE_RULES: Mapping[tuple[Kind, Kind], tuple[Level, frozenset[EdgeType]]] = {
    ("resource", "source"): ("table", frozenset({"contains"})),
    ("raw_table", "resource"): ("table", frozenset({"loads"})),
    ("raw_table", "raw_table"): ("table", frozenset({"child_table"})),
    ("raw_column", "raw_table"): ("column", frozenset({"contains"})),
    ("dbt_model", "dbt_model"): ("table", frozenset({"depends_on"})),
    ("dbt_model", "raw_table"): ("table", frozenset({"depends_on"})),
    ("dbt_column", "dbt_model"): ("column", frozenset({"contains"})),
    ("dbt_column", "dbt_column"): (
        "column",
        frozenset({"pass_through", "rename", "transformation"}),
    ),
    ("dbt_column", "raw_column"): (
        "column",
        frozenset({"pass_through", "rename", "transformation"}),
    ),
    ("model", "dbt_model"): ("table", frozenset({"reads"})),
    ("dataset", "model"): ("table", frozenset({"contains"})),
    ("dimension", "model"): ("column", frozenset({"contains"})),
    ("dimension", "dbt_column"): ("column", frozenset({"reads"})),
    ("metric", "dimension"): ("column", frozenset({"uses"})),
    ("metric", "metric"): ("column", frozenset({"uses", "built_from", "mentions"})),
    ("metric", "model"): ("table", frozenset({"uses"})),
    ("relationship", "dimension"): ("column", frozenset({"joins"})),
    ("report", "metric"): ("column", frozenset({"uses"})),
    ("report", "dimension"): ("column", frozenset({"uses"})),
    ("report", "dataset"): ("table", frozenset({"uses"})),
    ("term", "metric"): ("column", frozenset({"related"})),
    ("term", "dimension"): ("column", frozenset({"related"})),
}


# A relationship joins this many fields: the two ends of the join.
JOINED_FIELDS = 2


class GraphError(Exception):
    pass


def source_id(package: str) -> str:
    return f"source:{package}"


def resource_id(package: str, resource: str) -> str:
    return f"resource:{package}.{resource}"


def raw_table_id(dataset: str, table: str) -> str:
    return f"raw_table:{dataset}.{table}"


def raw_column_id(dataset: str, table: str, column: str) -> str:
    return f"raw_column:{dataset}.{table}.{column}"


def dbt_model_id(name: str) -> str:
    return f"dbt_model:{name}"


def dbt_column_id(model: str, column: str) -> str:
    return f"dbt_column:{model}.{column}"


def model_id(name: str) -> str:
    return f"model:{name}"


def dimension_id(model: str, field_name: str) -> str:
    return f"dimension:{model}.{field_name}"


def metric_id(dataset: str, metric: str) -> str:
    return f"metric:{dataset}.{metric}"


def dataset_id(name: str) -> str:
    return f"dataset:{name}"


def term_id(stem: str) -> str:
    return f"term:{stem}"


def report_id(path: str) -> str:
    return f"report:{path}"


def template_id(template: str, version: str, item_id: str) -> str:
    return f"template:{template}@{version}/{item_id}"


@dataclass(frozen=True)
class Node:
    id: str
    kind: Kind
    layer: Layer
    name: str
    label: str | None = None
    description: str | None = None
    attrs: Mapping[str, object] = field(default_factory=dict)
    # The dataset that owns the node, when exactly one does.
    dataset: str | None = None
    # Every dataset downstream of the node; downstream_datasets fills it.
    datasets: tuple[str, ...] = ()
    template: str | None = None


@dataclass(frozen=True)
class Edge:
    child_id: str
    parent_id: str
    level: Level
    edge_type: EdgeType


class Graph:
    """Nodes by id and edges, in the order they were added."""

    def __init__(self, nodes: Iterable[Node] = (), edges: Iterable[Edge] = ()) -> None:
        self.nodes: dict[str, Node] = {}
        self.edges: list[Edge] = []
        self.mentions: dict[str, list[str]] = {}
        self._joined: dict[str, int] = {}
        for item in nodes:
            self.add_node(item)
        for connection in edges:
            self.add_edge(connection)

    def add_node(self, node: Node) -> None:
        if node.id in self.nodes:
            raise GraphError(f"node {node.id} was added twice")
        self.nodes[node.id] = node

    def add_edge(self, edge: Edge) -> None:
        for end in (edge.child_id, edge.parent_id):
            if end not in self.nodes:
                raise GraphError(
                    f"edge {edge.child_id} to {edge.parent_id}: "
                    f"{end} is not in the graph; add the node first"
                )
        child = self.nodes[edge.child_id]
        parent = self.nodes[edge.parent_id]
        rule = EDGE_RULES.get((child.kind, parent.kind))
        where = f"edge {edge.child_id} to {edge.parent_id}"
        if rule is None:
            raise GraphError(
                f"{where}: no edge runs from a {child.kind} to a {parent.kind}"
            )
        level, edge_types = rule
        if edge.level != level:
            raise GraphError(f"{where}: level is {edge.level!r}; it must be {level!r}")
        if edge.edge_type not in edge_types:
            raise GraphError(
                f"{where}: type is {edge.edge_type!r}; it must be one of "
                f"{sorted(edge_types)}"
            )
        if child.kind == "model" and parent.layer != "mart":
            raise GraphError(
                f"{where}: a model reads a dbt model in the mart layer, "
                f"and {parent.id} is in the {parent.layer} layer"
            )
        if edge.edge_type == "joins":
            joined = self._joined.get(child.id, 0)
            if joined == JOINED_FIELDS:
                raise GraphError(
                    f"{where}: a relationship joins exactly two fields, and "
                    f"{child.id} already joins two"
                )
            self._joined[child.id] = joined + 1
        if edge.edge_type == "built_from" and child.dataset != parent.dataset:
            raise GraphError(f"{where}: built_from must stay in its own dataset")
        self.edges.append(edge)
        if edge.edge_type == "mentions":
            self.mentions.setdefault(child.id, []).append(parent.id)

    def check(self) -> None:
        """Refuses what only the whole graph shows: a relationship that does
        not join exactly two fields. add_edge cannot, as the edges come one
        at a time."""
        for node in self.nodes.values():
            joined = self._joined.get(node.id, 0)
            if node.kind == "relationship" and joined != JOINED_FIELDS:
                raise GraphError(
                    f"{node.id}: a relationship joins exactly two fields, "
                    f"and it has {joined}"
                )


def _reached(graph: Graph) -> dict[str, set[str]]:
    """The datasets each node is the own dataset of or is read by."""
    parents: dict[str, list[str]] = {id: [] for id in graph.nodes}
    for edge in graph.edges:
        if edge.edge_type not in {"built_from", "mentions"}:
            parents[edge.child_id].append(edge.parent_id)
    reached = {id: set(node.datasets) for id, node in graph.nodes.items()}
    owned: dict[str, list[str]] = {}
    for node in graph.nodes.values():
        if node.dataset is not None:
            reached[node.id].add(node.dataset)
        if node.layer == "semantic" and node.kind not in ("report", "term"):
            for dataset in reached[node.id]:
                owned.setdefault(dataset, []).append(node.id)
    for dataset, starts in owned.items():
        seen = set(starts)
        queue = deque(starts)
        while queue:
            current = queue.popleft()
            reached[current].add(dataset)
            for parent in parents[current]:
                if parent not in seen:
                    seen.add(parent)
                    queue.append(parent)
    return reached


def _check_joins_stay_in_the_dataset(graph: Graph) -> None:
    """A `joins` edge shows its field, the field's model and everything
    upstream of them to the relationship's dataset. AML lets a dataset's
    relationships join only models listed in that dataset, so a relationship
    is refused unless the model of each field it joins is one its dataset lists
    (a `contains` edge from the dataset to the model). A model no dataset lists
    is refused too: a model that exists for joining is listed in AML."""
    listed: dict[str, set[str]] = {}
    for edge in graph.edges:
        lister = graph.nodes[edge.child_id]
        if edge.edge_type == "contains" and lister.kind == "dataset":
            listed.setdefault(edge.parent_id, set()).add(str(lister.dataset))
    models_of: dict[str, set[str]] = {}
    for edge in graph.edges:
        if (
            edge.edge_type == "contains"
            and graph.nodes[edge.child_id].kind == "dimension"
        ):
            models_of.setdefault(edge.child_id, set()).add(edge.parent_id)
    for edge in graph.edges:
        if edge.edge_type != "joins":
            continue
        dataset = graph.nodes[edge.child_id].dataset
        if dataset is None:
            continue
        models = models_of.get(edge.parent_id, set())
        if not models:
            raise GraphError(
                f"{edge.child_id}: joins {edge.parent_id}, which is in no model"
            )
        if len(models) != 1:
            raise GraphError(
                f"{edge.child_id}: joins {edge.parent_id}, which must have exactly "
                f"one model container, but is contained by {sorted(models)}"
            )
        model = next(iter(models))
        readers = listed.get(model, set())
        if dataset not in readers:
            raise GraphError(
                f"{edge.child_id}: joins {edge.parent_id}, whose model {model} "
                f"is listed by {sorted(readers) or 'no dataset'}, not {dataset}; "
                f"a relationship joins models of its own dataset only"
            )


def downstream_datasets(graph: Graph) -> Graph:
    """A copy whose nodes carry the datasets downstream of them.

    A node's datasets retain its seeds, its own dataset and that of every semantic
    node that depends on it, directly or through other nodes. Reports and
    terms add nothing to what they read. A relationship that does not join
    exactly two fields is refused first (Graph.check), and so is one that
    joins a field of a model its own dataset does not list.
    """
    graph.check()
    _check_joins_stay_in_the_dataset(graph)
    reached = _reached(graph)
    return Graph(
        (
            replace(node, datasets=tuple(sorted(reached[node.id])))
            for node in graph.nodes.values()
        ),
        graph.edges,
    )


def input_hash(parts: Mapping[str, bytes]) -> str:
    """SHA-256 over the parts by sorted name; each is length-prefixed so that
    where a name ends cannot be confused with where its bytes begin."""
    digest = hashlib.sha256()
    for name in sorted(parts):
        encoded = name.encode()
        digest.update(len(encoded).to_bytes(8, "big") + encoded)
        digest.update(len(parts[name]).to_bytes(8, "big") + parts[name])
    return digest.hexdigest()
