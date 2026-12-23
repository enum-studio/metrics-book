"""Column policy tags on the catalog graph: declared, published.

Decision 1 of docs/specs/2026-11-28-column-policy-tags-and-masking.md. At
runtime only declared tags count: a source column carries the tags its dbt
source declares, and a project model column the tags its own meta declares.
Nothing is inherited through column lineage. `mb check` is the guard that
every column a tagged value reaches declares the tag
(metrics_book.project.column_tags). A semantic field carries the tags of
everything it references, plus its own `policy:` tags, and never drops one.
Every declared tag is published as a `policy_tag` node.

Masking reads these tags, so the sync fails closed wherever it cannot name
what a field reads:
- A semantic field with any reference that does not land on an existing node,
  or with no definition, takes every tag of its model's mart, and one a dataset
  declares every tag of the marts of all the dataset's models. So does one
  calling a function `FUNCTIONS` does not name, which may be a column written
  `email (1)`, and one holding `//`, which divides in DuckDB though AML reads
  it as a comment. A double-quoted identifier is read as the name inside it. A
  name a `select(name: ...)` gives is read where the steps after that select
  use it, since its expression is read there too, and a date literal
  (`@2026-06-01`) names nothing. A model's dimension that writes no definition
  reads the column of its own name, as anfra compiles it, where the mart holds
  exactly that one. A model that reads no mart the catalog links takes every
  tag the columns of the relation whose whole name, schema included, it names
  declare, plus every tag above a seed, snapshot or package model, which `mb
  check` does not guard; when there is none, every tag in the project. A field
  in a reference cycle takes every tag in the project.
That last resort over-masks on purpose: masking too much is the safe failure.

Masking does not depend on `mb check` alone. The policy_tag_lineage step runs
the same lineage check (metrics_book.project.column_tags.trace_lineage)
between transform and publish, with every column the warehouse reports added
to its model, and writes each column it refuses to `policy_tag_lineage_flag`
for the run. The catalog sync copies those flags, for display only, under
`policy_tags_lineage_untagged` with the code, the upstream column, the
suggestion and the relations it names under `policy_tags_lineage`. It never
adds those tags as declared: the API denies such a column for every caller,
admins included. A check that disagrees with `mb check` can only flag more
columns, never fewer.
Each node whose tags came from such a fallback carries `policy_tags_fallback`,
and each node with a tag whose mask cannot apply to its type carries
`policy_tags_unfit`, which phase 3 denies. An array fits only a mask that
replaces the whole value. A model records its measures' unfit tags under
`measure_policy_tags_unfit`.
"""

import re
from collections.abc import Mapping
from dataclasses import dataclass, field, replace
from typing import Any, Final

from metrics_book.column_lineage import KeptTraces
from metrics_book.output import codes
from metrics_book.project.column_tags import (
    EVERY_COLUMN,
    Earlier,
    Gap,
    Upward,
    column_key,
    declared_columns,
    declassify_unchanged_text,
    every_manifest_tag,
    gap_text,
    own_tags,
    project_models,
    suggestion_relations,
    trace_lineage,
    upward_text,
)
from metrics_book.project.policy_tags import (
    PolicyTag,
    aml_tags,
    column_meta,
    mask_fits,
    mask_name,
    meta_tags,
    round_step,
)
from metrics_book.semantic_rules.aml import TOKEN, AmlBlock, AmlField
from metrics_book_runner.catalog.graph import (
    Graph,
    Node,
    dbt_model_id,
    raw_column_id,
    raw_table_id,
)

POLICY_TAG: Final = "policy_tag"
FALLBACK: Final = "policy_tags_fallback"
UNFIT: Final = "policy_tags_unfit"
MEASURES: Final = "measure_policy_tags"
MEASURES_UNFIT: Final = "measure_policy_tags_unfit"
# A measure's and a metric's tags that sit on no column it reads, apart from
# those it reads: its own `policy:` tags, those of its fallback or cycle, and
# those of the fields it references. The api cannot place them on a column.
MEASURES_OWN: Final = "measure_policy_tags_own"
OWN: Final = "policy_tags_own"
# The tags the lineage check says a column must carry and does not declare,
# and for each the refusal code, the upstream column, the suggestion and the
# relations the suggestion names.
LINEAGE_UNTAGGED: Final = "policy_tags_lineage_untagged"
LINEAGE: Final = "policy_tags_lineage"
WARNING: Final = "policy_tags"
TEMPLATE = re.compile(r"\{\{(.*?)\}\}", re.DOTALL)
SOURCE_COLUMN = re.compile(r"#SOURCE\.(\w+)")
NAME = re.compile(r"\w+")
DOTTED = re.compile(r"\w+\.\w+")
NUMBER = re.compile(r"\d+\.?\d*|\.\d+")
# A date or time literal, `@2026-06-01` or `@2026-06-01 10:00:00`: no name.
DATE_LITERAL = re.compile(
    r"@\d{4}(?:-\d{2}(?:-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?)?)?\b"
)
# A double-quoted identifier the reader names like a bare or dotted word, and
# the characters that glue it to a neighbour into a name it cannot read.
QUOTED = re.compile(r"\w+(?:\.\w+)*")
GLUED = re.compile(r"[\w\"']")
# Words an expression holds that name no column or field.
KEYWORDS = frozenset(
    {
        "all", "and", "any", "as", "asc", "between", "bigint", "boolean", "by",
        "case", "date", "datetime", "decimal", "desc", "distinct", "double",
        "else", "end", "exists", "false", "first", "float", "in", "int",
        "integer", "interval", "is", "last", "like", "ilike", "not", "null",
        "nulls", "number", "numeric", "or", "order", "over", "partition",
        "string", "text", "then", "timestamp", "true", "varchar", "when",
    }
)  # fmt: skip
# The functions a definition may call: AML's, and common SQL scalars and
# aggregates. A bare word before `(` that is none of these, such as a column
# written `email (1)`, may be read as that column, so the field falls back.
FUNCTIONS = frozenset(
    {
        "abs", "average", "avg", "case", "cast", "ceil", "ceiling", "coalesce",
        "concat", "count", "count_distinct", "date_diff", "date_part",
        "date_trunc", "day", "dimensionalize", "exp", "extract", "filter",
        "floor", "greatest", "group", "hour", "interval", "keep_grains",
        "least", "length", "ln", "log", "lower", "max", "median", "min",
        "minute", "mod", "month", "nullif", "of_all", "percent_of_total",
        "percentile_cont", "percentile_disc", "power", "quarter",
        "relationship", "relative_period", "replace", "round", "safe_divide",
        "select", "sign", "sqrt", "stddev", "substring", "sum", "trim", "trunc",
        "unique", "upper", "variance", "week", "where", "with_relationships",
        "year",
    }
)  # fmt: skip
# Characters left outside a template only where the definition holds syntax
# this reader does not know.
STRAY = frozenset("{}#$@`")

Artifact = Mapping[str, Any]
Tags = frozenset[str]
NONE: Final[Tags] = frozenset()


def policy_tag_id(name: str) -> str:
    return f"{POLICY_TAG}:{name}"


def published_attrs(published: Mapping[str, object]) -> dict[str, object]:
    """A tag's catalog attrs: its published fields with the mask by name.

    The mask is written `sha256` or `{round: {step: 10000}}`, and a YAML
    `null` is the `null` mask. `round_step` is there only for `round`. The
    database refuses a mask or step masking cannot apply.
    """
    attrs = dict(published)
    written = attrs.get("mask")
    step = attrs.pop("round_step", None)
    attrs["mask"] = mask_name(written)
    if attrs["mask"] == "round":
        written_step = round_step(written)
        attrs["round_step"] = step if written_step is None else written_step
    return attrs


@dataclass
class _Found:
    tags: dict[str, Tags] = field(default_factory=dict)
    declassified: dict[str, dict[str, str]] = field(default_factory=dict)
    fallback: set[str] = field(default_factory=set)
    # Each metric's tags that sit on no column it reads.
    own: dict[str, Tags] = field(default_factory=dict)
    # The tags of each relation a manifest node or source names, by every
    # suffix _relation_keys gives it.
    relations: dict[str, Tags] = field(default_factory=dict)


def apply_policy_tags(
    graph: Graph,
    manifest: Artifact | None,
    policies: Mapping[str, PolicyTag],
    blocks: tuple[AmlBlock, ...],
    warnings: dict[str, int] | None = None,
    *,
    missing: list[str] | None = None,
    catalog: Artifact | None = None,
    dialect: str | None = None,
    flags: "Flags | None" = None,
    packages: Mapping[str, str] | None = None,
    kept: KeptTraces | None = None,
) -> None:
    """Writes `policy_tags`, `declassified`, `policy_tags_fallback` and
    `policy_tags_unfit` into the attrs of every tagged raw column, dbt column
    and semantic field of graph, and adds a node for each declared tag.

    `manifest` is None when the graph has no dbt layer. `warnings` counts,
    under `policy_tags`, the source column tags that name no column of a
    loaded raw table, and `missing` takes the name of each. `flags` are the
    run's lineage flags the policy_tag_lineage step wrote before publish; they
    are copied onto
    `policy_tags_lineage_untagged` and `policy_tags_lineage` for display
    only, since every data exit reads them from that step's table. Without
    them and with `dialect`, the warehouse's SQL dialect, it runs the lineage
    check on the manifest and the dbt `catalog` itself, with `packages`, the
    project's locked package revisions, as the step does: without them every
    package hook counts as unlisted and every project column is flagged.
    """
    every = _every_tag(manifest, policies, blocks)
    found = _Found()
    attrs_of = {
        name: published_attrs(policy.published()) for name, policy in policies.items()
    }
    masks = {name: str(attrs["mask"]) for name, attrs in attrs_of.items()}
    if manifest is not None:
        unmatched = _transform_tags(graph, manifest, policies, every, found)
        if unmatched and warnings is not None:
            warnings[WARNING] = warnings.get(WARNING, 0) + len(unmatched)
        if missing is not None:
            missing += unmatched
    _semantic_tags(graph, blocks, every, found, masks)
    for id in sorted(found.tags.keys() | found.declassified.keys()):
        node = graph.nodes.get(id)
        tags = found.tags.get(id, NONE)
        if node is None or (not tags and id not in found.declassified):
            continue
        attrs = dict(node.attrs)
        if tags:
            attrs["policy_tags"] = sorted(tags)
            if node.kind == "metric":
                attrs[OWN] = sorted(found.own.get(id, NONE))
            if id in found.fallback:
                attrs[FALLBACK] = True
            unfit = _unfit(_type_of(node), tags, masks)
            if unfit:
                attrs[UNFIT] = unfit
        if id in found.declassified:
            attrs["declassified"] = dict(sorted(found.declassified[id].items()))
        graph.nodes[id] = replace(node, attrs=attrs)
    if flags is None and manifest is not None and dialect is not None:
        flags = lineage_flags(
            graph, manifest, catalog, policies, dialect, packages, kept
        )
    for id, by_tag in sorted((flags or {}).items()):
        node = graph.nodes.get(id)
        if node is not None:
            attrs = {
                **node.attrs,
                LINEAGE_UNTAGGED: sorted(by_tag),
                LINEAGE: dict(sorted(by_tag.items())),
            }
            graph.nodes[id] = replace(node, attrs=attrs)
    for name, policy in policies.items():
        graph.add_node(
            Node(
                policy_tag_id(name),
                POLICY_TAG,
                "semantic",
                name,
                description=policy.description,
                attrs=attrs_of[name],
            )
        )


def with_warehouse_columns(manifest: Artifact, catalog: Artifact | None) -> Artifact:
    """The manifest with each column the warehouse reports for a model and its
    YAML leaves out added to the model, undeclared and untagged, so the
    lineage check traces every column an exit can read."""
    if not catalog:
        return manifest
    nodes = dict(manifest["nodes"])
    for id, entry in (catalog.get("nodes") or {}).items():
        item = nodes.get(id)
        if not isinstance(item, Mapping) or item.get("resource_type") != "model":
            continue
        columns = dict(item.get("columns") or {})
        known = {
            str(column.get("name") or key).lower()
            for key, column in columns.items()
            if isinstance(column, Mapping)
        }
        for key, column in ((entry or {}).get("columns") or {}).items():
            name = str((column or {}).get("name") or key)
            if name.lower() not in known:
                known.add(name.lower())
                columns[name] = {"name": name}
        nodes[id] = {**item, "columns": columns}
    return {**manifest, "nodes": nodes}


ColumnTags = dict[str, tuple[list[str], list[str]]]


def column_tags(graph: Graph) -> ColumnTags:
    """Each raw and dbt column of a graph apply_policy_tags has run on, by
    node id: the tags it declares and those whose mask its type cannot take.
    An untagged column is listed with none, so a reader can tell it from a
    column the run never saw."""

    def names(value: object) -> list[str]:
        return sorted(str(each) for each in value) if isinstance(value, list) else []

    return {
        id: (names(node.attrs.get("policy_tags")), names(node.attrs.get(UNFIT)))
        for id, node in sorted(graph.nodes.items())
        if node.kind in ("dbt_column", "raw_column")
    }


Flags = dict[str, dict[str, dict[str, str | list[str]]]]


def lineage_flags(
    graph: Graph,
    manifest: Artifact,
    catalog: Artifact | None,
    policies: Mapping[str, PolicyTag],
    dialect: str,
    packages: Mapping[str, str] | None = None,
    kept: KeptTraces | None = None,
    earlier: Mapping[str, Earlier] | None = None,
) -> Flags:
    """Each raw and dbt column the lineage check of `mb check` refuses, by
    graph id: each tag it must carry, with the refusal code, the upstream
    column (`origin`), the suggestion `mb check` gives and the relations that
    suggestion names (`relations`). The API shows the suggestion only to who
    may see each of them, so one with no catalog node, such as a snapshot, is
    listed by its unique id, which no reader sees.

    `packages` names each package's locked revision (locked_revisions). A
    package hook the core's allowlist does not name at that revision, as
    `mb check` refuses with `policy_tags.package_hook`, makes every project
    model untraced, so every column that does not declare every tag is
    flagged. Without `packages` every package hook counts as unlisted. `kept`
    holds the column traces of earlier calls (KeptTraces), never a tag or a
    flag: both are worked out again here, for every column. `earlier` names the
    tags the stored rows of a model may hold from earlier runs
    (jobs/policy_tag_lineage.earlier_tags).

    It runs only when some column declares a tag, as `mb check` does, or the
    stored rows of a model may hold one. A model whose output columns it cannot
    name flags every column the warehouse reports for it, and a tagged column it
    cannot trace to an upstream column flags every column of each model or source
    it reads.
    """
    sources: Mapping[str, Artifact] = manifest.get("sources", {})
    nodes: Mapping[str, Artifact] = manifest["nodes"]
    models = project_models(manifest)
    if not earlier and not any(
        own_tags(owner, policies) for owner in (*sources.values(), *nodes.values())
    ):
        return {}
    lineage = trace_lineage(
        with_warehouse_columns(manifest, catalog),
        policies,
        dialect,
        packages,
        kept,
        earlier,
    )
    # A column only the warehouse reports is one no YAML declares.
    for column in lineage.columns.values():
        written = (nodes.get(column.owner) or sources.get(column.owner) or {}).get(
            "columns"
        ) or {}
        if column.declared and not any(
            str((each or {}).get("name") or key).lower() == column.name.lower()
            for key, each in written.items()
        ):
            column.declared = False
    by_owner: dict[str, dict[str, str]] = {}
    for edge in graph.edges:
        if edge.edge_type == "contains" and graph.nodes[edge.child_id].kind in (
            "dbt_column",
            "raw_column",
        ):
            named = by_owner.setdefault(edge.parent_id, {})
            named.setdefault(graph.nodes[edge.child_id].name.lower(), edge.child_id)

    def columns_of(owner: str) -> dict[str, str]:
        if owner in sources:
            item = sources[owner]
            return by_owner.get(raw_table_id(item["schema"], item["identifier"]), {})
        model = nodes.get(owner)
        return by_owner.get(dbt_model_id(model["name"]), {}) if model else {}

    def relation_of(owner: str) -> str:
        """An owner as the catalog names it, or its unique id without a node."""
        node = ""
        if owner in sources:
            item = sources[owner]
            node = raw_table_id(item["schema"], item["identifier"])
        elif owner in models:
            node = dbt_model_id(models[owner]["name"])
        return node.partition(":")[2] if node in graph.nodes else owner

    flags: Flags = {}

    def flag(
        ids: Any, finding: Gap | Upward, code: str, suggestion: str, **more: str
    ) -> None:
        tag = finding.tag
        detail: dict[str, str | list[str]] = {
            "code": code,
            "origin": (
                finding.origin if isinstance(finding, Gap) else finding.column.address
            ),
            "suggestion": suggestion,
            "relations": [relation_of(id) for id in suggestion_relations(finding)],
            **more,
        }
        for id in ids:
            if id is not None:
                flags.setdefault(id, {}).setdefault(tag, dict(detail))

    # A column only the warehouse reports that the check cannot trace may
    # carry any value, a hook's or one the query names differently, so it
    # takes every tag in the project, not only those above its model.
    every = every_manifest_tag(manifest, policies)
    extra: list[Gap] = []
    for column in lineage.columns.values():
        if column.declared or not column.untraced or column.owner not in nodes:
            continue
        for tag in sorted(every):
            extra.append(Gap(column, tag, column.file_owner))
    # A gap on one named column is written first: the check gives its tag to
    # every column that reads it, so each has its own tag, declassify or flag
    # (`carried`, read by lineage-untagged.ts). A gap on a model whose columns
    # have no names, or an extra one, says nothing of the columns below.
    exact = [gap for gap in lineage.gaps if gap.column.name != EVERY_COLUMN]
    whole = [gap for gap in lineage.gaps if gap.column.name == EVERY_COLUMN]
    for at, gap in enumerate([*exact, *whole, *extra]):
        _, suggestion = gap_text(gap)
        code = codes.POLICY_TAGS_LINEAGE_UNTAGGED
        through = lineage.declassify_unchanged.get(
            column_key(gap.column.owner, gap.column.name), {}
        )
        if gap.tag in through:
            _, _, suggestion = declassify_unchanged_text(gap, through[gap.tag])
            code = codes.POLICY_TAGS_DECLASSIFY_UNCHANGED
        named = columns_of(gap.column.owner)
        ids = (
            named.values()
            if gap.column.name == EVERY_COLUMN
            else [named.get(gap.column.name.lower())]
        )
        # Says that kept rows may hold the tag, not that this column did
        # (jobs/policy_tag_lineage.KEPT_TAGS).
        more = {"rows": "kept"} if gap.earlier else {}
        if at < len(exact):
            more["carried"] = "down"
        flag(ids, gap, code, suggestion, **more)
    for upward in lineage.upward:
        _, suggestion = upward_text(upward)
        above = upward.parent_column
        if above is not None:
            ids = [columns_of(above.owner).get(above.name.lower())]
        else:
            ids = [
                id
                for parent in lineage.depends.get(upward.column.owner, ())
                for id in columns_of(parent).values()
            ]
        flag(ids, upward, codes.POLICY_TAGS_UPSTREAM_UNTAGGED, suggestion)
        # A tag found below is carried to no other column that reads this one.
        for id in ids:
            if id is not None:
                flags[id][upward.tag].pop("carried", None)
    return flags


def _every_tag(
    manifest: Artifact | None,
    policies: Mapping[str, PolicyTag],
    blocks: tuple[AmlBlock, ...],
) -> Tags:
    """Every tag the project declares or names anywhere: the last resort."""
    every = set(policies)
    if manifest is not None:
        for owner in (*manifest["sources"].values(), *manifest["nodes"].values()):
            every |= own_tags(owner, policies)
    for block in blocks:
        for one in block.fields:
            every.update(aml_tags(one.tags))
    return frozenset(every)


def _transform_tags(
    graph: Graph,
    manifest: Artifact,
    policies: Mapping[str, PolicyTag],
    every: Tags,
    found: _Found,
) -> list[str]:
    """Each raw and dbt column's own declared tags, and nothing more. Returns
    each tagged source column that its loaded table does not have.

    A source column's tags go on the raw column dlt loaded, a project model
    column's on its dbt column, matched by name without case. No tag is
    inherited through lineage: `mb check` refuses a column whose lineage
    reaches a tag it does not declare (metrics_book.project.column_tags).
    """
    tags = found.tags
    project = manifest["metadata"]["project_name"]
    nodes: Mapping[str, Artifact] = manifest["nodes"]
    sources: Mapping[str, Artifact] = manifest["sources"]
    raw_columns: dict[tuple[str, str], str] = {}
    for id, item in graph.nodes.items():
        if item.kind == "raw_column":
            table = id.removesuffix(item.name)
            raw_columns.setdefault((table, item.name.lower()), id)
    missing: list[str] = []
    for source in sources.values():
        loaded = raw_table_id(source["schema"], source["identifier"]) in graph.nodes
        prefix = raw_column_id(source["schema"], source["identifier"], "")
        for name, column in (source.get("columns") or {}).items():
            direct = frozenset(meta_tags(column_meta(column), policies))
            if not direct:
                continue
            raw = raw_columns.get((prefix, str(column.get("name") or name).lower()))
            if raw is not None:
                tags[raw] = tags.get(raw, NONE) | direct
            elif loaded:
                missing.append(f"{source['source_name']}.{source['name']}.{name}")

    contained: dict[str, list[str]] = {}
    for edge in graph.edges:
        if (
            edge.edge_type == "contains"
            and graph.nodes[edge.child_id].kind == "dbt_column"
        ):
            contained.setdefault(edge.parent_id, []).append(edge.child_id)
    for model in nodes.values():
        if model["resource_type"] != "model" or model["package_name"] != project:
            continue
        listed = declared_columns(model, policies)
        for column in contained.get(dbt_model_id(model["name"]), []):
            entry = listed.get(graph.nodes[column].name.lower())
            if entry is None:
                continue
            _, own, reasons = entry
            if own:
                tags[column] = tags.get(column, NONE) | own
            dropped = {tag: why for tag, why in reasons.items() if tag not in own}
            if dropped:
                found.declassified[column] = dropped

    reached: dict[str, Tags] = {}

    def given(id: str, path: frozenset[str]) -> Tags:
        """What a relation gives a semantic model that reads it unlinked: the
        tags its columns declare, and for a node `mb check` does not guard (a
        seed, a snapshot, a package model) every tag above it too."""
        if id in reached:
            return reached[id]
        item = nodes.get(id) or sources.get(id)
        if item is None or id in path:
            return every
        result = set(own_tags(item, policies))
        guarded = id in sources or (
            item.get("resource_type") == "model" and item.get("package_name") == project
        )
        if not guarded:
            for parent in (item.get("depends_on") or {}).get("nodes") or ():
                result |= given(parent, path | {id})
        reached[id] = frozenset(result)
        return reached[id]

    for id, owner in (*sources.items(), *nodes.items()):
        relation = owner.get("relation_name")
        if isinstance(relation, str):
            tags_of = given(id, frozenset())
            for key in _relation_keys(relation):
                found.relations[key] = found.relations.get(key, NONE) | tags_of
    return missing


def _relation_keys(relation: str) -> list[str]:
    """A relation's name without quotes or case, then its last two parts and
    its last part: `"db"."marts"."orders"` is also `marts.orders` and `orders`."""
    parts = [part.strip().strip('"`[]').lower() for part in relation.split(".") if part]
    keys = [".".join(parts), ".".join(parts[-2:]), parts[-1]] if parts else []
    return list(dict.fromkeys(keys))


def _semantic_tags(
    graph: Graph,
    blocks: tuple[AmlBlock, ...],
    every: Tags,
    found: _Found,
    masks: Mapping[str, str],
) -> None:
    """Tags every dimension, measure and metric from what it references.

    A reference counts only when it lands on an existing node, compared without
    case: `{{ #SOURCE.<column> }}` and a bare word on a column of the model's
    mart, `{{ <name> }}` and a bare word on a field of the model, `<owner>.<name>`
    on a field, and a bare word in a metric or a dataset's `@aql` dimension on a
    metric of its dataset. A dimension several datasets declare alike is one
    node, so its bare words are looked up in each of them. Anything else that
    remains makes the field fall back. A metric's name that does not count as a
    reference, in `@sql`, as `{{ <name> }}` or before a `(` where no function
    has that name, still adds the metric's tags.

    Measures have no node of their own: their tags are on their model's node
    under `measure_policy_tags`, which lists every measure of the model, `[]`
    for an untagged one, the tags whose mask cannot apply to the
    measure under `measure_policy_tags_unfit`, and every metric that uses one
    carries them. `measure_policy_tags_own` lists every measure's tags that
    sit on no column it reads, and a metric's are its `policy_tags_own`: its
    own `policy:` tags, every tag of its fallback or cycle, and those of the
    fields it references. The api places every other tag on a column.
    """
    tags = found.tags
    fields: dict[str, tuple[AmlField, AmlBlock]] = {}
    # The datasets that declare each field: a metric's one, and for a dimension
    # every one that writes it, since the graph holds one node for them all.
    datasets: dict[str, list[AmlBlock]] = {}
    # The dimensions a dataset writes in @sql, where a bare word is a column.
    in_sql: set[str] = set()
    models = {block.name: block for block in blocks if block.kind == "model"}
    model_names = {name.lower(): name for name in models}
    for block in blocks:
        for one in block.fields:
            key = (
                f"{block.name}.{one.name}"
                if one.kind == "metric"
                else f"{one.model or block.name}.{one.name}"
            )
            fields.setdefault(f"{one.kind}:{key}", (one, block))
            if block.kind == "dataset":
                datasets.setdefault(f"{one.kind}:{key}", []).append(block)
                if one.kind != "metric" and not one.aql:
                    in_sql.add(f"{one.kind}:{key}")
    folded: dict[str, list[str]] = {}
    for key in fields:
        folded.setdefault(key.lower(), []).append(key)
    marts: dict[str, str] = {}
    contained: dict[str, dict[str, str]] = {}
    # Every column name of each mart as the warehouse writes it.
    written: dict[str, list[str]] = {}
    for edge in graph.edges:
        child = graph.nodes[edge.child_id]
        if edge.edge_type == "reads" and child.kind == "model":
            marts[child.name] = graph.nodes[edge.parent_id].name
        elif edge.edge_type == "contains" and child.kind == "dbt_column":
            named = contained.setdefault(edge.parent_id, {})
            named.setdefault(child.name.lower(), child.id)
            written.setdefault(edge.parent_id, []).append(child.name)

    def mart_columns(model: str) -> dict[str, str]:
        """The columns of a model's mart by name without case; {} when the
        catalog links no mart or holds none of its columns."""
        mart = marts.get(model)
        return contained.get(dbt_model_id(mart), {}) if mart is not None else {}

    def model_fallback(model: str) -> Tags:
        named = mart_columns(model)
        if named:
            return frozenset().union(*(tags.get(id, NONE) for id in named.values()))
        block = models.get(model)
        table = block.table_name if block is not None else None
        # Only the whole name the model writes, schema included, matches a
        # relation: a last name alone may be any schema's table.
        keys = _relation_keys(table) if table else []
        if keys and "." in keys[0] and keys[0] in found.relations:
            return found.relations[keys[0]]
        return every

    memo: dict[str, Tags] = {}
    # Each field's tags that sit on no column it reads: its own `policy:`
    # tags, those of its fallback or cycle, and those of the fields it
    # references. The api places every other tag on a column (fix 3d).
    unplaced: dict[str, Tags] = {}
    # The fields that take every tag because they are in, or read, a cycle.
    cycled: set[str] = set()

    def of(key: str, visiting: frozenset[str]) -> Tags:
        if key in memo:
            return memo[key]
        one, block = fields[key]
        result: set[str] = set(aml_tags(one.tags))
        own: set[str] = set(result)
        model = one.model or (block.name if block.kind == "model" else None)
        declaring = datasets.get(key, [])
        # Every model the field may read: its own, and those of its datasets.
        models_read = dict.fromkeys(
            [
                *([model] if model is not None else []),
                *(name for each in declaring for name in each.models),
            ]
        )
        text = one.definition or ""
        own_column = _own_column(one, block, written.get(_mart_id(marts, model), []))
        unresolved = not text.strip() and own_column is None
        cycle = False

        def field_reference(owner: str, name: str) -> bool:
            nonlocal cycle
            hits = [
                hit
                for kind in ("dimension", "measure", "metric")
                for hit in folded.get(f"{kind}:{owner}.{name}".lower(), [])
                if hit != key
            ]
            for hit in hits:
                # A field being visited references this one back: no order
                # of the cycle names all it reads, so it takes every tag, and
                # so does each field that reads it.
                if hit in visiting:
                    cycle = True
                else:
                    result.update(of(hit, visiting | {key}))
                    own.update(unplaced.get(hit, NONE))
                    cycle = cycle or hit in cycled
            return bool(hits)

        def column_reference(owner: str | None, name: str) -> bool:
            column = mart_columns(owner).get(name.lower()) if owner else None
            if column is not None:
                result.update(tags.get(column, NONE))
            return column is not None

        def dotted(word: str) -> bool:
            owner, name = word.rsplit(".", 1)
            if field_reference(owner, name):
                return True
            return column_reference(model_names.get(owner.lower()), name)

        def metric_reference(word: str) -> bool:
            # A list, not a generator: the metric of every dataset adds its tags,
            # and one dataset without it leaves the word unnamed there.
            found_in = [field_reference(each.name, word) for each in declaring]
            return bool(found_in) and all(found_in) and key not in in_sql

        def bare(word: str) -> bool:
            named = metric_reference(word)
            if model is not None:
                named = field_reference(model, word) | named
                named = column_reference(model, word) | named
            # A model named whole (`count(orders)`) reads rows, not a column.
            return named or word.lower() in KEYWORDS or word.lower() in model_names

        if own_column is not None:
            unresolved = not column_reference(model, own_column)
        for template in TEMPLATE.finditer(text):
            inner = template[1].strip()
            if source := SOURCE_COLUMN.fullmatch(inner):
                resolved = column_reference(model, source[1])
            elif NAME.fullmatch(inner):
                metric_reference(inner)
                resolved = model is not None and field_reference(model, inner)
            elif DOTTED.fullmatch(inner):
                resolved = dotted(inner)
            else:
                resolved = False
            unresolved = unresolved or not resolved
        # `//` divides in DuckDB, though the AML tokenizer reads it as a comment.
        names, quoted_unresolved = _unquote(
            DATE_LITERAL.sub(" ", TEMPLATE.sub(" ", text))
        )
        unresolved = unresolved or quoted_unresolved or "//" in text
        tokens = [token for token in TOKEN.finditer(names) if token.lastgroup != "skip"]
        labels, given = _select_names(tokens)
        for index, token in enumerate(tokens):
            group, word = token.lastgroup, token[0]
            following = tokens[index + 1][0] if index + 1 < len(tokens) else ""
            if group in ("string", "triple") or NUMBER.fullmatch(word):
                continue
            if group == "punct":
                unresolved = unresolved or word in STRAY
            elif group != "word":
                unresolved = True
            elif "." in word:
                unresolved = not dotted(word) or unresolved
            elif index in labels:
                continue
            elif following != "(":
                named = bare(word)
                if index in given:
                    # It reads what its expression reads, and that expression
                    # is read here too. A field or column of the same name
                    # still adds its tags: that masks more, never less.
                    for owner in models_read:
                        field_reference(owner, word)
                        column_reference(owner, word)
                    named = True
                unresolved = not named or unresolved
            elif word.lower() not in FUNCTIONS and word.lower() not in KEYWORDS:
                metric_reference(word)
                unresolved = True
        if cycle:
            result |= every
            own |= every
            found.fallback.add(key)
            cycled.add(key)
        elif unresolved:
            fallback = (
                frozenset().union(*(model_fallback(name) for name in models_read))
                if models_read
                else every
            )
            result |= fallback
            own |= fallback
            if fallback:
                found.fallback.add(key)
        memo[key] = frozenset(result)
        unplaced[key] = frozenset(own)
        return memo[key]

    # Every measure is listed, `[]` when untagged: the api gives a measure
    # its model's map leaves out every tag of the model.
    measures: dict[str, dict[str, list[str]]] = {
        block.name: {} for block in blocks if block.kind == "model"
    }
    own: dict[str, dict[str, list[str]]] = {name: {} for name in measures}
    unfit: dict[str, dict[str, list[str]]] = {}
    for key, (one, block) in fields.items():
        result = of(key, frozenset())
        if one.kind != "measure":
            tags[key] = result
            if one.kind == "metric":
                found.own[key] = unplaced[key]
        else:
            measures.setdefault(block.name, {})[one.name] = sorted(result)
            own.setdefault(block.name, {})[one.name] = sorted(unplaced[key])
            # A measure is an aggregate: a number unless it says otherwise.
            wrong = _unfit(one.type or "number", result, masks)
            if wrong:
                unfit.setdefault(block.name, {})[one.name] = wrong
    for model, by_measure in measures.items():
        id = f"model:{model}"
        if id in graph.nodes:
            node = graph.nodes[id]
            attrs = {
                **node.attrs,
                MEASURES: dict(sorted(by_measure.items())),
                MEASURES_OWN: dict(sorted(own.get(model, {}).items())),
            }
            if model in unfit:
                attrs[MEASURES_UNFIT] = dict(sorted(unfit[model].items()))
            graph.nodes[id] = replace(node, attrs=attrs)


def _mart_id(marts: Mapping[str, str], model: str | None) -> str:
    """The graph id of the mart a model reads; "" for a model that reads none."""
    mart = marts.get(model) if model is not None else None
    return dbt_model_id(mart) if mart is not None else ""


def _own_column(one: AmlField, block: AmlBlock, columns: list[str]) -> str | None:
    """The one column a model's dimension without a definition reads: anfra
    compiles it to the column of exactly its name on the model's table
    (apps/api/src/semantic/bare-dimension_security_test.ts holds it to that).
    None where that is not one plain column of the mart: a name the mart does
    not hold, or holds in another case or twice without case, a model that
    reads no linked mart, an empty definition, a measure and a dimension of a
    dataset. Each of those takes every tag, as a field with no known source."""
    if not one.bare or one.kind != "dimension" or block.kind != "model":
        return None
    same = [name for name in columns if name.lower() == one.name.lower()]
    return one.name if same == [one.name] else None


def _select_names(tokens: list[re.Match[str]]) -> tuple[set[int], set[int]]:
    """Where a definition writes the labels of its `select(name: ...)` calls,
    and where it reads a name one of them gives.

    A name is given only in the steps piped after its `select`, such as
    `| sum(name)`. Inside its own expression, before the select, or past the
    end of that pipe (a comma, an operator, the closing parenthesis), the same
    word names something else. A cast, `select(name::text)`, is no label."""
    labels: set[int] = set()
    given: set[int] = set()
    # Each open parenthesis: whether it holds a select's arguments, the labels
    # written directly in it, and the names the selects closed in it give.
    frames: list[tuple[bool, set[str], set[str]]] = [(False, set(), set())]
    for index, token in enumerate(tokens):
        word = token[0].lower()
        before = tokens[index - 1][0].lower() if index else ""
        following = [each[0] for each in tokens[index + 1 : index + 3]]
        selects, named, piped = frames[-1]
        if word == "(":
            # A parenthesis that opens no step's arguments ends the pipe.
            if index < 2 or tokens[index - 2][0] != "|":
                piped.clear()
            frames.append((before == "select", set(), set()))
            continue
        if word == ")" and len(frames) > 1:
            frames.pop()
            if selects:
                frames[-1][2].update(named)
            continue
        # Only one `|` and the step it names carry a pipe on; `||` joins text.
        pipe = word == "|" and "|" not in (before, *following[:1])
        step = before == "|" and following[:1] == ["("]
        if not pipe and not step:
            piped.clear()
        if token.lastgroup != "word" or "." in word:
            continue
        label = following[:1] == [":"] and following != [":", ":"]
        if selects and label and before in ("(", ","):
            labels.add(index)
            named.add(word)
        elif any(word in names for _, _, names in frames):
            given.add(index)
    return labels, given


def _unquote(text: str) -> tuple[str, bool]:
    """The text with each double-quoted identifier written bare, so `"email"`
    and `"orders"."email"` read as `email` and `orders.email`; and whether a
    quoted identifier stays that the reader cannot name: one holding anything
    but word characters and dots, or glued to a word or another quote."""
    parts: list[str] = []
    unresolved = False
    end = 0
    for token in TOKEN.finditer(text):
        written = token[0]
        if token.lastgroup != "string" or not written.startswith('"'):
            continue
        inner = written[1:-1]
        before = text[token.start() - 1] if token.start() else " "
        after = text[token.end()] if token.end() < len(text) else " "
        if not QUOTED.fullmatch(inner) or GLUED.match(before) or GLUED.match(after):
            unresolved = True
        else:
            parts.append(text[end : token.start()])
            parts.append(inner.lower())
            end = token.end()
    parts.append(text[end:])
    return "".join(parts), unresolved


def _unfit(written: str | None, tags: Tags, masks: Mapping[str, str]) -> list[str]:
    """The tags whose mask cannot apply to a value of the written type, as
    the CLI's mask_fits decides. A type the catalog did not record proves no
    fit, so every typed mask is unfit there."""
    return sorted(
        tag
        for tag in tags
        if tag in masks and mask_fits(masks[tag], written) is not True
    )


def _type_of(node: Node) -> str | None:
    """The type a node's attrs record, or None when it is unknown."""
    if node.kind == "dbt_column":
        written = node.attrs.get("data_type")
    elif node.kind == "raw_column":
        written = node.attrs.get("dlt_type")
    elif node.kind == "dimension":
        written = node.attrs.get("type")
    elif node.kind == "metric":
        # A metric is an aggregate: a number unless it says otherwise.
        written = node.attrs.get("type") or "number"
    else:
        return None
    return written if isinstance(written, str) else None
