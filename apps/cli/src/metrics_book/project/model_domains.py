"""The restricted domains of each dbt node and raw table, from a dbt manifest
(docs/specs/2026-11-29-access-by-domain.md, decision 5).

One module computes the map and the `restricted_exposed` check, so `mb check`,
the phase 2 build stage and the runner's search text cannot disagree. It reads
a manifest and plain values only: the CLI and the runner both import it.

A node's restricted domains are its own domain, if restricted, plus the
restricted domains of every ancestor in `depends_on` and of every relation its
compiled SQL reads (`compiled_reads`). A test's are the union over every node it
reads. Unrestricted domains never travel.

The compiled SQL shows what dbt records no edge for: a relation name built in
Jinja, a macro that returns one, `var()`, and `source()` inside
`{% if execute %}`. A compiled relation resolves the way a `table_name` does,
and one that resolves to no node fails closed (`unresolved_reads`), as does a
table function off the harmless list (`project/sql_reads.py`, the resolver the
runner shares).

The exposure check fails closed: a dataset's `table_name` resolves the way the
runner resolves it, and one that resolves to no node counts as built on every
restricted domain. A model that reads a restricted relation by its literal name,
which dbt records no edge for, is found too (`literal_restricted_reads`).
"""

import json
import re
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from metrics_book.project.sql_reads import sql_reads

Manifest = Mapping[str, Any]

VERSION = 1
MODEL_KINDS = frozenset({"model", "seed", "snapshot"})
# The schema AML names a served mart in, whatever schema dbt built it in
# (the runner's catalog/semantic.py MART).
MARTS = "marts"
# One part of a relation name: "quoted" or unquoted.
PART = r'"((?:[^"]|"")+)"|([A-Za-z_][A-Za-z0-9_$]*)'
RELATION = re.compile(rf"\s*(?:{PART})(?:\s*\.\s*(?:{PART})){{1,2}}\s*")
PARTS = re.compile(PART)
# dlt names a child table <parent>__<child>, in its parent's schema.
CHILD = "__"
JINJA = re.compile(r"\{\{.*?\}\}|\{%.*?%\}|\{#.*?#\}", re.S)
COMMENT = re.compile(r"--[^\n]*|/\*.*?\*/", re.S)


def model_node_id(name: str) -> str:
    """The catalog's id of a dbt model, seed or snapshot (graph.dbt_model_id)."""
    return f"dbt_model:{name}"


def metric_node_id(dataset: str, metric: str) -> str:
    """The catalog's id of a metric (runner catalog/graph.metric_id)."""
    return f"metric:{dataset}.{metric}"


def dataset_node_id(name: str) -> str:
    """The catalog's id of a dataset (runner catalog/graph.dataset_id)."""
    return f"dataset:{name}"


def raw_table_node_id(schema: str, identifier: str) -> str:
    """The catalog's id of a raw table (graph.raw_table_id), case-folded: the
    runner matches dbt sources to dlt tables case-folded (catalog/dbt.py)."""
    return f"raw_table:{schema}.{identifier}".casefold()


def restricted_of(
    nodes: Mapping[str, Sequence[str]], catalog_id: str
) -> Sequence[str] | None:
    """A node's restricted domains from the map, or None when it is not mapped.

    A raw table is looked up case-folded, and a dlt child table
    (`<parent>__<child>`) that is not mapped itself follows its parent."""
    if not catalog_id.startswith("raw_table:"):
        return nodes.get(catalog_id)
    key = catalog_id.casefold()
    while key not in nodes:
        head, separator, _ = key.rpartition(CHILD)
        if not separator or "." not in head:
            return None
        key = head
    return nodes[key]


def domain_value(value: object) -> str | None:
    """A domain as written: a string as it is, anything else as its JSON, which
    no declared name matches, so it is refused rather than dropped."""
    if value is None:
        return None
    if isinstance(value, str):
        return value or json.dumps(value)
    return json.dumps(value, default=str, sort_keys=True)


def _metas(node: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    config = node.get("config")
    found = [
        config.get("meta") if isinstance(config, Mapping) else None,
        node.get("meta"),
        node.get("source_meta"),
    ]
    return [each for each in found if isinstance(each, Mapping)]


def own_domains(node: Mapping[str, Any]) -> tuple[str, ...]:
    """Every domain a node names: a dbt model, seed or snapshot's `group`, or a
    source table's `meta: {domain: ...}` on the table and on its source.

    A source table names both its own and its source's, so a table's own domain
    never lifts its source's restriction: the restriction wins. A value that is
    not a string is kept as its JSON, which is never a declared name."""
    if node.get("resource_type") in MODEL_KINDS:
        config = node.get("config")
        found = domain_value(node.get("group")) or domain_value(
            config.get("group") if isinstance(config, Mapping) else None
        )
        return (found,) if found else ()
    values = (domain_value(meta.get("domain")) for meta in _metas(node))
    return tuple(sorted({each for each in values if each}))


def own_domain(node: Mapping[str, Any]) -> str | None:
    """The domain a node names, or None: the first of `own_domains`."""
    found = own_domains(node)
    return found[0] if found else None


def model_meta_domain(node: Mapping[str, Any]) -> str | None:
    """A model, seed or snapshot's `meta: {domain: ...}`: models take a domain
    from `group` alone, so this one is refused, never read."""
    if node.get("resource_type") not in MODEL_KINDS:
        return None
    for meta in _metas(node):
        if (found := domain_value(meta.get("domain"))) is not None:
            return found
    return None


def node_id(node: Mapping[str, Any]) -> str | None:
    """The catalog id of a manifest node or source, or None for any other kind."""
    kind = node.get("resource_type")
    if kind in MODEL_KINDS and isinstance(node.get("name"), str):
        return model_node_id(node["name"])
    if kind == "source" and isinstance(node.get("schema"), str):
        identifier = node.get("identifier") or node.get("name")
        return raw_table_node_id(node["schema"], identifier) if identifier else None
    return None


def _relation(node: Mapping[str, Any]) -> tuple[str, str] | None:
    """A node's (schema, name) as the warehouse spells it, case-folded."""
    schema = node.get("schema")
    if node.get("resource_type") == "source":
        name = node.get("identifier") or node.get("name")
    else:
        name = node.get("alias") or node.get("name")
    if not isinstance(schema, str) or not isinstance(name, str):
        return None
    return schema.casefold(), name.casefold()


def _entries(manifest: Manifest) -> dict[str, Mapping[str, Any]]:
    """Every node and source of the manifest by unique_id, tests aside."""
    found: dict[str, Mapping[str, Any]] = {}
    for section in ("nodes", "sources"):
        for unique_id, node in (manifest.get(section) or {}).items():
            if isinstance(node, Mapping) and node.get("resource_type") != "test":
                found[unique_id] = node
    return found


Edges = Mapping[str, frozenset[str]]


def _ancestors(
    unique_id: str,
    entries: Mapping[str, Mapping[str, Any]],
    restricted: Collection[str],
    memo: dict[str, frozenset[str]],
    edges: Edges,
    path: frozenset[str] = frozenset(),
) -> frozenset[str]:
    if unique_id in memo:
        return memo[unique_id]
    node = entries.get(unique_id)
    if node is None or unique_id in path:
        return frozenset()
    found = {domain for domain in own_domains(node) if domain in restricted}
    depends = node.get("depends_on")
    parents = depends.get("nodes") if isinstance(depends, Mapping) else None
    listed = parents if isinstance(parents, list) else []
    for parent in {*listed, *edges.get(unique_id, ())}:
        found |= _ancestors(
            parent, entries, restricted, memo, edges, path | {unique_id}
        )
    memo[unique_id] = frozenset(found)
    return memo[unique_id]


def _merged_edges(reads: Iterable["CompiledRead"]) -> dict[str, frozenset[str]]:
    """Each node's parents read from its compiled SQL, by unique_id: relations
    dbt records no `depends_on` for, whose restriction travels all the same."""
    merged: dict[str, set[str]] = {}
    for read in reads:
        merged.setdefault(read.reader, set()).update(read.targets)
    return {reader: frozenset(found) for reader, found in merged.items()}


def restricted_by_node(
    manifest: Manifest, restricted: Collection[str]
) -> dict[str, list[str]]:
    """The restricted domains of every dbt model, seed, snapshot (ephemeral models
    and package models included) and source table, by catalog id, sorted. A node
    with none has an empty list: the map names every node it covers. A relation
    a node's compiled SQL reads counts as a parent beside `depends_on`."""
    entries = _entries(manifest)
    edges = _merged_edges(compiled_reads(manifest))
    memo: dict[str, frozenset[str]] = {}
    nodes: dict[str, set[str]] = {}
    for unique_id, node in entries.items():
        if (key := node_id(node)) is not None:
            nodes.setdefault(key, set()).update(
                _ancestors(unique_id, entries, restricted, memo, edges)
            )
    return {key: sorted(found) for key, found in sorted(nodes.items())}


def restricted_by_test(
    manifest: Manifest, restricted: Collection[str]
) -> dict[str, list[str]]:
    """The restricted domains of each test, by unique_id: the union over every
    node it reads."""
    entries = _entries(manifest)
    edges = _merged_edges(compiled_reads(manifest))
    memo: dict[str, frozenset[str]] = {}
    found: dict[str, list[str]] = {}
    for unique_id, node in (manifest.get("nodes") or {}).items():
        if not isinstance(node, Mapping) or node.get("resource_type") != "test":
            continue
        depends = node.get("depends_on")
        parents = depends.get("nodes") if isinstance(depends, Mapping) else None
        union: set[str] = set()
        for parent in parents if isinstance(parents, list) else []:
            union |= _ancestors(parent, entries, restricted, memo, edges)
        found[unique_id] = sorted(union)
    return found


def model_domains_document(
    manifest: Manifest, domains: Mapping[str, bool]
) -> dict[str, object]:
    """The `catalog/model_domains.json` the phase 2 build stage writes: the
    declared domains with their restriction, and every node's restricted domains."""
    restricted = {name for name, closed in domains.items() if closed}
    return {
        "version": VERSION,
        "domains": {
            name: {"restricted": closed} for name, closed in sorted(domains.items())
        },
        "nodes": restricted_by_node(manifest, restricted),
    }


def effective_domains(manifest: Manifest) -> dict[str, str]:
    """Each node's own domain as dbt resolved it, folder `+group` included, by
    catalog id; a source table naming two shows both, comma-separated."""
    found: dict[str, set[str]] = {}
    for node in _entries(manifest).values():
        if (key := node_id(node)) is not None and (names := own_domains(node)):
            found.setdefault(key, set()).update(names)
    return {key: ",".join(sorted(names)) for key, names in sorted(found.items())}


def declared_domains(manifest: Manifest) -> list[tuple[str, str, str]]:
    """Each domain a node or source names, as (catalog id, domain, where it was
    written), for refusing a name no domains.yml declares."""
    found: set[tuple[str, str, str]] = set()
    for node in _entries(manifest).values():
        if (key := node_id(node)) is None:
            continue
        where = "group" if node.get("resource_type") in MODEL_KINDS else "meta"
        found.update((key, domain, where) for domain in own_domains(node))
    return sorted(found)


def misplaced_domains(manifest: Manifest) -> list[tuple[str, str]]:
    """Each model, seed or snapshot that names a domain in `meta`, as (catalog id,
    value): a model takes its domain from `group` alone."""
    found: set[tuple[str, str]] = set()
    for node in _entries(manifest).values():
        if (key := node_id(node)) and (value := model_meta_domain(node)):
            found.add((key, value))
    return sorted(found)


def parse_relation(table_name: str) -> tuple[str, str] | None:
    """The (schema, name) a `table_name` names, case-folded, or None when it is
    not `schema.name` or `database.schema.name`, quoted or not."""
    if not RELATION.fullmatch(table_name):
        return None
    parts = [
        (quoted.replace('""', '"') if quoted else plain).casefold()
        for quoted, plain in PARTS.findall(table_name)
    ]
    return parts[-2], parts[-1]


def _names(node: Mapping[str, Any]) -> set[str]:
    return {
        value.casefold()
        for value in (node.get("alias"), node.get("name"))
        if isinstance(value, str)
    }


def resolve_table(manifest: Manifest, table_name: str | None) -> list[str]:
    """The catalog ids a `table_name` reads, as the runner resolves it: `marts.x`
    names the dbt model whose alias or name is x, whatever schema dbt built it
    in; any other `schema.x` names the source table or model there, and a dlt
    child table its parent. Matching is case-folded and every match counts, so a
    name that could mean two nodes carries both. Nothing found is []."""
    relation = parse_relation(table_name) if table_name else None
    if relation is None:
        return []
    entries = _entries(manifest)
    return sorted(
        {
            key
            for unique_id in _matches(entries, *relation)
            if (key := node_id(entries[unique_id])) is not None
        }
    )


def _matches(
    entries: Mapping[str, Mapping[str, Any]], schema: str, name: str
) -> set[str]:
    """The unique_ids of the nodes `schema.name` names, case-folded, as
    `resolve_table` describes."""
    candidates = [
        (unique_id, node)
        for unique_id, node in entries.items()
        if node_id(node) is not None
    ]
    found = {
        unique_id
        for unique_id, node in candidates
        if node.get("resource_type") in MODEL_KINDS
        and name in _names(node)
        and (schema == MARTS or (_relation(node) or ("", ""))[0] == schema)
    }
    table = name
    while True:
        found |= {
            unique_id
            for unique_id, node in candidates
            if node.get("resource_type") == "source"
            and _relation(node) == (schema, table)
        }
        head, separator, _ = table.rpartition(CHILD)
        if found or not separator or not head:
            return found
        table = head


@dataclass(frozen=True)
class CompiledRead:
    """A relation a node's compiled SQL reads. `targets` are the unique_ids it
    resolves to, the way a dataset's `table_name` resolves; none means it names
    no node or raw table, or the SQL did not parse (`relation` is then None).
    A table function other than a harmless one is a read with no targets and
    `refused` saying why (`sql_reads.SqlRead.refused`)."""

    reader: str
    relation: str | None
    targets: tuple[str, ...]
    file: str | None  # the reader's file, relative to the dbt project
    node: str = ""  # the reader's catalog id
    refused: str | None = None


# The node kinds whose compiled SQL reads relations.
COMPILED_KINDS = frozenset({"model", "snapshot"})


def manifest_dialect(manifest: Manifest) -> str | None:
    metadata = manifest.get("metadata")
    adapter = metadata.get("adapter_type") if isinstance(metadata, Mapping) else None
    return adapter if isinstance(adapter, str) and adapter else None


def compiled_reads(manifest: Manifest) -> list[CompiledRead]:
    """Every relation each model and snapshot's compiled SQL reads, resolved. It
    sees what dbt records no `depends_on` for: a name built in Jinja, a macro that
    returns one, `var()`, and `source()` inside `{% if execute %}`. A node without
    compiled SQL (a manifest from `dbt parse`, a package model) adds nothing."""
    entries = _entries(manifest)
    dialect = manifest_dialect(manifest)
    found: list[CompiledRead] = []
    for unique_id, node in sorted(entries.items()):
        if node.get("resource_type") not in COMPILED_KINDS:
            continue
        path = node.get("original_file_path")
        file = path if isinstance(path, str) else None
        key = node_id(node) or unique_id
        # An incremental model has one SQL per branch (`dialect.compile_project`).
        for code in (
            node.get("compiled_code"),
            node.get("compiled_code_incremental"),
        ):
            if not isinstance(code, str):
                continue
            reads = sql_reads(code, dialect)
            if reads is None:
                found.append(CompiledRead(unique_id, None, (), file, key))
                continue
            for read in reads:
                if read.function is not None:
                    if read.refused is not None:
                        found.append(
                            CompiledRead(
                                unique_id, read.spelling, (), file, key, read.refused
                            )
                        )
                    continue
                targets = (
                    _matches(entries, read.schema, read.name) if read.schema else set()
                )
                found.append(
                    CompiledRead(
                        unique_id, read.spelling, tuple(sorted(targets)), file, key
                    )
                )
    return found


def unresolved_reads(manifest: Manifest) -> list[CompiledRead]:
    """The compiled reads that name no node or raw table, so the restricted
    domains they carry cannot be known: each fails closed."""
    return sorted(
        {read for read in compiled_reads(manifest) if not read.targets},
        key=lambda each: (each.reader, each.relation or ""),
    )


@dataclass(frozen=True)
class LiteralRead:
    """A model that reads a restricted relation by its literal name, which dbt
    records no edge for, so the restriction would not travel."""

    reader: str
    relation: str
    target: str
    restricted: tuple[str, ...]
    file: str | None  # the reader's file, relative to the dbt project
    reference: str  # the ref() or source() that reads the target instead


def _reference(node: Mapping[str, Any]) -> str:
    if node.get("resource_type") == "source":
        return f"{{{{ source('{node.get('source_name')}', '{node.get('name')}') }}}}"
    return f"{{{{ ref('{node.get('name')}') }}}}"


def _spellings(node: Mapping[str, Any], *, served: bool) -> list[tuple[str, str]]:
    """A node's `schema.name` spellings. With `served`, a model's every
    `marts.<alias or name>` too: the names AML reads a served mart by."""
    relation = _relation(node)
    if relation is None:
        return []
    found = [relation]
    if node.get("resource_type") != "source":
        if served:
            found.extend((MARTS, name) for name in sorted(_names(node)))
        elif relation[0].startswith(MARTS):
            found.append((MARTS, relation[1]))
    return sorted(set(found))


def _literal(schema: str, name: str) -> re.Pattern[str]:
    return re.compile(
        rf'(?<![\w"$])"?{re.escape(schema)}"?\s*\.\s*"?{re.escape(name)}'
        rf'(?:{CHILD}\w*)?"?(?![\w$])',
        re.I,
    )


@dataclass(frozen=True)
class RestrictedName:
    """A pattern for a restricted node's literal `schema.name`, any spelling."""

    target: str  # the node's catalog id
    pattern: re.Pattern[str]
    restricted: tuple[str, ...]
    reference: str  # the ref() or source() that reads it instead


def restricted_names(
    manifest: Manifest, nodes: Mapping[str, Sequence[str]], *, served: bool = False
) -> list[RestrictedName]:
    """A literal-name pattern for each spelling of every restricted node, for
    model SQL and, with `served`, AML `@sql` fragments."""
    return [
        RestrictedName(key, _literal(schema, name), tuple(nodes[key]), _reference(node))
        for node in _entries(manifest).values()
        if (key := node_id(node)) is not None and nodes.get(key)
        for schema, name in _spellings(node, served=served)
    ]


def without_jinja(code: str) -> str:
    """SQL text with its Jinja and comments blanked out."""
    return COMMENT.sub(" ", JINJA.sub(" ", code))


def literal_restricted_reads(
    manifest: Manifest, nodes: Mapping[str, Sequence[str]]
) -> list[LiteralRead]:
    """Every model or snapshot whose SQL, Jinja and comments aside, names a
    restricted relation as `schema.name` rather than through ref or source."""
    entries = _entries(manifest)
    patterns = [
        (each.target, each.pattern, each.restricted, each.reference)
        for each in restricted_names(manifest, nodes)
    ]
    found: set[LiteralRead] = set()
    for node in entries.values() if patterns else ():
        code = node.get("raw_code")
        reader = node_id(node)
        if reader is None or not isinstance(code, str) or not code:
            continue
        text = without_jinja(code)
        path = node.get("original_file_path")
        for target, pattern, restricted, reference in patterns:
            if target != reader and (match := pattern.search(text)):
                found.add(
                    LiteralRead(
                        reader,
                        match.group(0),
                        target,
                        restricted,
                        path if isinstance(path, str) else None,
                        reference,
                    )
                )
    return sorted(found, key=lambda each: (each.reader, each.target))


@dataclass(frozen=True)
class Exposure:
    """A dataset that exposes an AML model built on another domain's restricted
    one. `nodes` are the catalog ids its `table_name` resolves to; none means it
    did not resolve, so it counts as built on every restricted domain."""

    dataset: str
    domain: str
    model: str
    table_name: str | None
    nodes: tuple[str, ...]
    restricted: tuple[str, ...]

    @property
    def resolved(self) -> bool:
        return bool(self.nodes)


def restricted_exposed(
    datasets: Mapping[str, tuple[str | None, Iterable[tuple[str, str | None]]]],
    manifest: Manifest,
    nodes: Mapping[str, Sequence[str]],
) -> list[Exposure]:
    """The datasets that expose a model whose restricted domains include one other
    than the dataset's own.

    `datasets` maps a dataset name to its domain and its AML models, each as
    (name, `table_name`), the `table_name` None for a query model or a name no
    block declares; `nodes` is `restricted_by_node`. A model that resolves to no
    node fails closed: it counts as built on every restricted domain the map
    holds. A dataset with no domain is refused elsewhere
    (`domains.dataset_missing`), so every restricted domain counts as another's."""
    every = sorted({each for found in nodes.values() for each in found})
    exposures = []
    for dataset, (domain, models) in sorted(datasets.items()):
        for model, table_name in sorted(set(models), key=lambda each: each[0]):
            resolved = tuple(resolve_table(manifest, table_name))
            carried = (
                sorted({e for key in resolved for e in nodes.get(key, ())})
                if resolved
                else every
            )
            other = tuple(each for each in carried if each != domain)
            if other:
                exposures.append(
                    Exposure(dataset, domain or "", model, table_name, resolved, other)
                )
    return exposures
