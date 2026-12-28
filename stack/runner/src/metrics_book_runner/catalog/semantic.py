"""AML nodes and dependencies, using the reader shared with mb check."""

import re
from collections.abc import Mapping
from dataclasses import replace
from pathlib import Path

from metrics_book.conventions.load import load_conventions
from metrics_book.project.domains import term_domain
from metrics_book.project.labels import access_tags, tag_labels
from metrics_book.project.row_columns import names_read
from metrics_book.semantic_rules.aml import (
    TOKEN,
    AmlBlock,
    AmlField,
    AmlReadError,
    files_under,
    metric_references,
)
from metrics_book.semantic_rules.links import METRIC_LINK
from metrics_book.semantic_rules.row_permissions import validate_row_policy_sources
from metrics_book.semantic_rules.rules import (
    LINE_LABEL,
    bracket_link_spelling,
    bracket_links,
    dimension_aliases,
    is_term,
    metric_aliases,
    metric_link_spelling,
    metric_link_targets,
    metric_sections,
    metric_short_name,
    same_name,
)
from metrics_book.semantic_source import read_semantic_source
from metrics_book_runner.artifacts import read_file
from metrics_book_runner.catalog.graph import Edge, Graph, GraphError, Node
from metrics_book_runner.catalog.tree import read_tree
from metrics_book_runner.catalog.values import read_values
from metrics_book_runner.jobs.quality_score import read_document_at

SOURCE = re.compile(r"\{\{\s*#SOURCE\.([\w]+)\s*\}\}")
MART = re.compile(r'(?:"marts"\."([^"]+)"|marts\.([a-z0-9_]+))')
# What a description that is not a metric's keeps beside its summary and aliases.
DESCRIPTION_SECTIONS = ("not_the_same_as",)


def project_name(path: Path, name: str) -> None:
    # Only library.py may mint the prefix that bypasses dataset visibility.
    if any(part.startswith("template:") for part in (*path.parts, *name.split("/"))):
        raise AmlReadError(f"{path}: reserved template: name {name!r}; rename it")


def project_files(folder: Path) -> list[Path]:
    paths = files_under(folder, missing_ok=True)
    for path in paths:
        project_name(path, path.name)
    return paths


def description_attrs(
    description: str | None,
    *,
    metric: bool = False,
    custom_labels: tuple[str, ...] = (),
) -> dict[str, object]:
    text = description or ""
    if suggestion := (
        (metric and bracket_link_spelling(text)) or metric_link_spelling(text)
    ):
        raise GraphError(suggestion)
    parts = LINE_LABEL.split(description or "")
    sections = {
        parts[i].lower().replace(" ", "_"): parts[i + 1].strip()
        for i in range(1, len(parts), 2)
    }
    if metric:
        sections = {
            key.lower().replace(" ", "_"): value
            for key, value in metric_sections(description or "").items()
        }
        short = metric_short_name(description or "", custom_labels)
        # Every reader that finds a metric by another name finds it by this one.
        return {
            "aliases": [
                *([short] if short else []),
                *(
                    name
                    for name in metric_aliases(description or "")
                    if short is None or same_name(name) != same_name(short)
                ),
            ],
            "short_name": short,
            "definition_text": sections.get("definition", ""),
            "question": sections.get("question", ""),
            "use_instead": sections.get("use_instead", ""),
            "formula": sections.get("formula", ""),
            "summary": sections.get("definition", ""),
        }
    # Only sections the catalog reads by name. Any other label would become an
    # attribute of its own, such as a term's `group`, or replace a real one.
    result: dict[str, object] = {
        key: sections[key] for key in DESCRIPTION_SECTIONS if key in sections
    }
    result["summary"] = _first_sentence(parts[0].strip())
    # As mb check reads them: what stands below the line is prose, and every
    # reader of the model is given the aliases.
    result["aliases"] = dimension_aliases(description or "")
    return result


def _first_sentence(text: str) -> str:
    """A text up to its first full stop outside a link to a metric: half a link holds
    words that no reader can take out again."""
    whole = METRIC_LINK.sub(lambda link: "x" * len(link[0]), text)
    end = re.search(r"(?<=[.!?])\s+", whole)
    return text[: end.start()] if end else text


class References:
    def __init__(self, blocks: tuple[AmlBlock, ...]) -> None:
        self.datasets = {b.name: b for b in blocks if b.kind == "dataset"}
        self.fields = {
            f"{f.model or b.name}.{f.name}": f for b in blocks for f in b.fields
        }

    def scan(
        self, text: str, dataset: str, visiting: frozenset[str] = frozenset()
    ) -> set[str]:
        if dataset not in self.datasets:
            raise GraphError(f"dataset {dataset} is not in the semantic graph")
        found: set[str] = set()
        declared = self.datasets[dataset]
        metrics = {f.name for f in declared.fields if f.kind == "metric"}
        found.update(
            f"metric:{dataset}.{name}" for name in metric_references(text, metrics)
        )
        tokens = [token for token in TOKEN.finditer(text) if token.lastgroup != "skip"]
        for token in tokens:
            if token.lastgroup != "word":
                continue
            name = token[0]
            if "." not in name:
                continue
            model = name.rsplit(".", 1)[0]
            if model not in declared.models:
                continue
            item = self.fields.get(name)
            if item is None:
                raise GraphError(
                    f"{declared.path}: dataset {dataset}: unknown field {name}"
                )
            if item.kind == "dimension":
                found.add(f"dimension:{name}")
            if item.kind == "measure" or item.model is not None:
                if name in visiting:
                    raise GraphError(f"{item.path}: cyclic measure {name}")
                found |= self.scan(item.definition or "", dataset, visiting | {name})
        return found


def _custom_metric_labels(root: Path) -> tuple[str, ...]:
    # The jobs image keeps the compiled template, not conventions.yml.
    # A source checkout has the project file instead.
    document = read_document_at(root)
    if document is not None:
        return tuple(
            section["name"]
            for section in document["templates"]["metric"]["sections"]
            if section["origin"] == "project"
        )
    loaded = load_conventions(root)
    return loaded.conventions.metric_labels if loaded else ()


def read_semantic(
    project_root: Path,
    transform: Graph | None = None,
    *,
    mart_aliases: Mapping[str, str] | None = None,
    warnings: dict[str, int] | None = None,
) -> Graph:
    """Read semantic nodes, optionally extending a transform graph.

    mart_aliases maps serving aliases from the dbt manifest to dbt model names.
    Without transform artifacts, return the semantic graph alone; never invent
    warehouse nodes for tables that have not been built.
    """
    folder = project_root / "semantic"
    project_files(folder)
    source_digest, blocks = read_semantic_source(folder, read_file)
    validate_row_policy_sources(blocks)
    values = read_values(folder, blocks)
    if warnings is not None:
        warnings["metric_values"] = values.warnings
    graph = Graph(transform.nodes.values(), transform.edges) if transform else Graph()
    references = References(blocks)
    custom_labels = (
        _custom_metric_labels(project_root)
        if any(
            "**Short name:**" in (field.description or "")
            for block in blocks
            for field in block.fields
            if field.kind == "metric"
        )
        else ()
    )
    by_key: dict[str, str] = {}
    for block in blocks:
        for field in block.fields:
            if field.kind == "metric":
                if field.name in by_key:
                    raise GraphError(
                        f"{field.path}: metric key {field.name} must be unique; "
                        "added twice"
                    )
                by_key[field.name] = f"metric:{block.name}.{field.name}"
    memberships: dict[str, set[str]] = {}
    for block in blocks:
        if block.kind == "dataset":
            for model in block.models:
                memberships.setdefault(model, set()).add(block.name)
    # The datasets whose file declares each dimension: only their queries can
    # name it, though the node lists every dataset of its model.
    declared_in: dict[str, set[str]] = {}
    for block in blocks:
        project_name(block.path, block.name)
        attrs = {
            **description_attrs(block.description),
            "tags": access_tags(block.tags),
            "labels": tag_labels(block.tags),
            **(
                {
                    "semantic_source_digest": source_digest,
                    "row_scoped": bool(block.row_rules),
                    **_uncatalogued_joins(block),
                }
                if block.kind == "dataset"
                else {
                    "measure_reads": {
                        field.name: names_read(field)
                        for field in block.fields
                        if field.kind == "measure"
                    }
                }
            ),
            "path": block.path.relative_to(project_root).as_posix(),
        }
        graph.add_node(
            Node(
                f"{block.kind}:{block.name}",
                block.kind,
                "semantic",
                block.name,
                label=block.label,
                description=block.description,
                attrs=attrs,
                dataset=block.name if block.kind == "dataset" else None,
                template=_template(block),
            )
        )
        for field in block.fields:
            project_name(field.path, field.name)
            if field.kind == "measure":
                continue
            field_id = f"{field.kind}:{field.model or block.name}.{field.name}"
            if block.kind == "dataset" and field.kind == "dimension":
                declared_in.setdefault(field_id, set()).add(block.name)
            if field.model is not None and field_id in graph.nodes:
                previous = graph.nodes[field_id]
                if (
                    previous.attrs != _field_attrs(field, custom_labels)
                    or previous.label != field.label
                ):
                    raise GraphError(f"{field.path}: conflicting dimension {field_id}")
                continue
            field_attrs = _field_attrs(field, custom_labels)
            if (
                field.kind == "metric"
                and f"{block.name}.{field.name}" in values.metrics
            ):
                field_attrs["values"] = values.metrics[f"{block.name}.{field.name}"]
            graph.add_node(
                Node(
                    field_id,
                    field.kind,
                    "semantic",
                    field.name,
                    label=field.label,
                    description=field.description,
                    attrs=field_attrs,
                    dataset=block.name if field.kind == "metric" else None,
                    # Every dataset of the model, also for a dimension that one
                    # dataset declares: records and actions on it are decided on
                    # all of them (recordDatasets in the api's records.ts).
                    datasets=tuple(
                        sorted(memberships.get(field.model or block.name, ()))
                    )
                    if field.kind == "dimension"
                    else (),
                    template=_template(block),
                )
            )
    for field_id, datasets in declared_in.items():
        node = graph.nodes[field_id]
        graph.nodes[field_id] = replace(
            node, attrs={**node.attrs, "declared_in": sorted(datasets)}
        )
    for block in blocks:
        if block.kind == "model":
            _model_edges(graph, block, transform is not None, mart_aliases or {})
            continue
        for model in block.models:
            graph.add_edge(
                Edge(f"dataset:{block.name}", f"model:{model}", "table", "contains")
            )
        for field in block.fields:
            if field.kind == "dimension" and field.model is not None:
                edge = Edge(
                    f"dimension:{field.model}.{field.name}",
                    f"model:{field.model}",
                    "column",
                    "contains",
                )
                if edge not in graph.edges:
                    graph.add_edge(edge)
            if field.kind == "metric":
                for parent in sorted(
                    references.scan(field.definition or "", block.name)
                ):
                    graph.add_edge(
                        Edge(
                            f"metric:{block.name}.{field.name}",
                            parent,
                            "column",
                            "uses",
                        )
                    )
                keys = {f.name for f in block.fields if f.kind == "metric"}
                for key in sorted(metric_references(field.definition or "", keys)):
                    graph.add_edge(
                        Edge(
                            f"metric:{block.name}.{field.name}",
                            f"metric:{block.name}.{key}",
                            "column",
                            "built_from",
                        )
                    )
                own_id = f"metric:{block.name}.{field.name}"
                for parent in sorted(_linked(field, by_key) - {own_id}):
                    graph.add_edge(Edge(own_id, parent, "column", "mentions"))
        details = {detail.index: detail for detail in block.join_details}
        for index, (
            left,
            from_field,
            right,
            key,
            active,
            direction,
            operator,
        ) in enumerate(block.relationships):
            detail = details.get(index)
            columns = [(left, from_field), (right, key)]
            if detail:
                for pair in detail.pairs:
                    columns += [pair[:2], pair[2:]]
                columns += match_columns(detail.match, block.models)
            for model, column in dict.fromkeys(columns):
                if model not in block.models or (
                    f"dimension:{model}.{column}" not in graph.nodes
                ):
                    raise GraphError(
                        f"{block.path}: dataset {block.name}: "
                        f"unknown join field {model}.{column}"
                    )
            if operator not in (">", "-"):
                # The API's relationship contract names no many_to_many
                # cardinality, and anfra 0.24.0 reads an inline <, =, ==, >=,
                # <= or != as one_to_one whatever the condition compiles to, so
                # the join is checked above and left out; the dataset's
                # uncatalogued_joins names its two models.
                continue
            name = (
                f"{block.name}/{detail.name}"
                if detail
                else f"{block.name}/{left}.{from_field}>{right}.{key}"
            )
            node = Node(
                f"relationship:{name}",
                "relationship",
                "semantic",
                name,
                dataset=block.name,
                attrs={
                    "from": {"model": left, "field": from_field},
                    "to": {"model": right, "field": key},
                    "active": active,
                    "direction": direction,
                    "cardinality": "many_to_one" if operator == ">" else "one_to_one",
                },
            )
            graph.add_node(node)
            # The graph allows two joined fields per relationship: the first pair.
            for model, column in ((left, from_field), (right, key)):
                parent = f"dimension:{model}.{column}"
                graph.add_edge(Edge(node.id, parent, "column", "joins"))
    read_tree(folder, graph, warnings)
    return graph


def _linked(metric: AmlField, by_key: Mapping[str, str]) -> set[str]:
    """The metrics a metric's description links, by id. A text from before project
    format 7 links them as `[[key]]`."""
    text = metric.description or ""
    addresses = {
        f"metric:{target.replace('/', '.')}": target
        for target in metric_link_targets(text)
    }
    keys = bracket_links(text)
    unknown = [
        *(addresses[id] for id in sorted(addresses.keys() - set(by_key.values()))),
        *(f"[[{key}]]" for key in sorted(keys - by_key.keys())),
    ]
    if unknown:
        raise GraphError(f"{metric.path}: unknown metric link {unknown[0]}")
    return {*addresses, *(by_key[key] for key in keys)}


def _uncatalogued_joins(block: AmlBlock) -> dict[str, object]:
    """Three markers on the dataset, for a reader that walks the relationships.

    uncatalogued_joins: the model pairs of joins that are no catalog relationship,
    active or not, so the reader knows where its walk is incomplete. Always
    written, [] for none: the API reads a missing marker as a catalog an older
    runner wrote, whose walk it cannot trust.

    interval_joins: the pairs among them that a many_to_many alone joins, each with
    whether one is active. anfra ranks a way over one below every other, except
    beside a join of the same two models, where it takes the one written first. A
    pair that another operator joins too is not among them.

    uncatalogued_join_states: each of those joins on its own, with the name of its
    Relationship block, null for an inline join, its models from and to, as AML
    writes them, and whether it is active. A
    metric switches one on or off by that name, so the reader can tell which are
    on for it."""
    names = {detail.index: detail.name for detail in block.join_details}
    states: list[dict[str, object]] = []
    operators: dict[tuple[str, ...], set[str]] = {}
    active: dict[tuple[str, ...], bool] = {}
    for index, (left, _, right, _, on, _, operator) in enumerate(block.relationships):
        if operator not in (">", "-"):
            pair = tuple(sorted((left, right)))
            states.append(
                {"name": names.get(index), "models": [left, right], "active": on}
            )
            operators.setdefault(pair, set()).add(operator)
            active[pair] = active.get(pair, False) or on
    return {
        "uncatalogued_joins": [list(pair) for pair in sorted(operators)],
        "interval_joins": [
            [*pair, active[pair]]
            for pair in sorted(operators)
            if operators[pair] == {"many_to_many"}
        ],
        "uncatalogued_join_states": states,
    }


def match_columns(match: str | None, models: tuple[str, ...]) -> list[tuple[str, str]]:
    """The model.field words of a many_to_many join's match condition that name a
    model the dataset lists."""
    found = []
    for word in TOKEN.finditer(match or ""):
        model, _, field = word[0].partition(".")
        if word.lastgroup == "word" and field and "." not in field and model in models:
            found.append((model, field))
    return found


def _template(block: AmlBlock) -> str | None:
    return next(
        (
            tag.removeprefix("template:")
            for tag in block.tags
            if tag.startswith("template:")
        ),
        None,
    )


def _field_attrs(field: AmlField, custom_labels: tuple[str, ...]) -> dict[str, object]:
    return {
        **description_attrs(
            field.description,
            metric=field.kind == "metric",
            custom_labels=custom_labels,
        ),
        "type": field.type,
        "format": field.format,
        "tags": access_tags(field.tags),
        "labels": tag_labels(field.tags),
        "aql": field.definition,
        **(
            {
                "defined_in_dataset": field.model is not None,
                # What its definition names, or null where that is not certain
                # (row_columns.py). The api plans a list of rows by it.
                "reads": names_read(field),
            }
            if field.kind == "dimension"
            else {}
        ),
        "hidden": field.hidden,
        "primary_key": field.primary_key,
        "term": "term" in field.tags,
        **({"domain": term_domain(field.tags)} if is_term(field) else {}),
        "searchable": not field.hidden,
    }


def _model_edges(
    graph: Graph, model: AmlBlock, link: bool, aliases: Mapping[str, str]
) -> None:
    table = MART.fullmatch(model.table_name or "")
    name = (table[1] or table[2]) if table else None
    mart = aliases.get(name, name) if name else None
    if link and mart:
        graph.add_edge(
            Edge(f"model:{model.name}", f"dbt_model:{mart}", "table", "reads")
        )
    for field in model.fields:
        if field.kind != "dimension":
            continue
        child = f"dimension:{model.name}.{field.name}"
        graph.add_edge(Edge(child, f"model:{model.name}", "column", "contains"))
        if link and mart:
            for column in sorted(set(SOURCE.findall(field.definition or ""))):
                graph.add_edge(
                    Edge(child, f"dbt_column:{mart}.{column}", "column", "reads")
                )
            # Without a definition anfra reads the column of the field's name.
            own = f"dbt_column:{mart}.{field.name}"
            if field.bare and own in graph.nodes:
                graph.add_edge(Edge(child, own, "column", "reads"))
