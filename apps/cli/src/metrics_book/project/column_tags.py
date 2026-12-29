"""Column lineage for explicit policy tags: the guard `mb check` runs and the
walk `mb tags apply` follows.

Decision 1 of docs/specs/2026-11-28-column-policy-tags-and-masking.md: a tag
is written in git on every column that carries the value, and at runtime only
declared tags count. Nothing here decides a tag at runtime. It reads a dbt
manifest, compiled where it can be, traces each project model's columns
and says:
- which column's lineage reaches a tag it neither carries nor declassifies
  with a reason (`gaps`, `policy_tags.lineage_untagged`);
- which tagged column passes an upstream column through, unchanged or
  renamed, that lacks the tag (`upward`, `policy_tags.upstream_untagged`);
- which source column a model reads that no YAML declares, so that it can
  carry no tag (`undeclared`, `policy_tags.source_column_undeclared`);
- for `mb tags apply`, every column derived from a column and every column a
  column passes through unchanged.

It fails closed wherever it cannot trace:
- A column it cannot trace takes every tag at or above each parent of its
  model: the tags its parents' columns carry or need, and, unless a parent's
  column list is complete, every tag above that parent too. A source or seed
  is complete for tags, since an undeclared column carries none. A model is
  complete when its contract is enforced or its query's columns are all
  named.
- A model whose query reads a relation outside its `depends_on`, such as a
  hardcoded table or a table function, reaches every tag in the project.
- A model whose query reads its own relation (`{{ this }}`, as an incremental
  model's later runs do) is untraced, not outside: its table holds only what
  earlier runs built. Each of its columns takes every tag upstream of it,
  every tag one of its columns declares, and every tag `earlier` names, which
  an earlier run's SQL may have left in the rows it kept. A later run's SQL,
  in `compiled_code_incremental`, is judged beside the first build's.
- A model the run did not build holds what earlier runs built, whatever its SQL
  says now. Each of its columns takes every tag `earlier` has on record for that
  column, beside what its SQL gives it, and no declassify clears one of them.
- A model whose output columns it cannot name has a gap on `*` for each tag
  that reaches it, until its contract is enforced or its query names them.
- A parent that is neither a project model, a source nor a seed (a snapshot,
  a package model) gives every tag at or above it, and every tag in the
  project when its SQL cannot be read or reads a relation outside its
  `depends_on`. Every node is traced after every node it depends on.
- A column is traced only where two readings of its query agree on where its
  value comes from: sqlglot's lineage (metrics_book.column_lineage) and a
  reader of our own (metrics_book.column_proof), which knows a list of query
  shapes and doubts every other one.
- The tracer is an allowlist (metrics_book.column_proof): a select item
  holding anything but a column, an alias, a literal, an operator, CASE,
  CAST, COALESCE or a typed function is a column it cannot trace. So is a
  column of a query whose relation alias carries a column list. A model whose
  output names the warehouse may spell differently (two outputs sharing a
  name, an outer select item that is neither a bare column nor aliased, a set
  operation `BY NAME`) cannot have its output columns named.
- A model with a pre-hook or post-hook, or in a project with an on-run hook,
  is untraced and takes every tag in the project on every column, contract or
  not. A grant of select on the model and the profiling pre-hook `mb init`
  writes, with the macro the core ships, are allowed.
- A model whose Jinja branches on state the dev compile does not share with
  production (`target`, `is_incremental()`, `var()`, `env_var()`, `flags`),
  in its own SQL or in a project macro it calls, cannot be traced: each of
  its columns takes every tag upstream of it, and its contract must be
  enforced for its columns to be named. Package macros are not read.
- A declassify on a column that passes the tagged value through unchanged,
  renamed, or only through lower, upper, trim, cast or coalesce of it does not
  count (`declassify_unchanged`): nothing hashed it.
"""

import re
from collections.abc import Collection, Iterable, Mapping
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Final

from jinja2 import Environment, TemplateSyntaxError
from jinja2 import nodes as jinja

from metrics_book.project.package_hooks import PackageHook, unlisted_package_hooks
from metrics_book.project.policy_tags import column_meta, meta_declassify, meta_tags

if TYPE_CHECKING:
    from metrics_book.column_lineage import KeptTraces

Artifact = Mapping[str, Any]
Tags = frozenset[str]
NONE: Final[Tags] = frozenset()
LINEAGE: Final = frozenset({"pass_through", "rename", "transformation"})
# The columns dlt adds to every table it loads: a load's id and a row's place in
# it. dlt names them, so no value of the source is ever in them.
DLT_COLUMNS: Final = frozenset(
    {"_dlt_id", "_dlt_load_id", "_dlt_parent_id", "_dlt_root_id", "_dlt_list_idx"}
)
# The edges a value crosses unchanged, along which a tag also goes up.
UNCHANGED: Final = frozenset({"pass_through", "rename"})
UNKNOWN_TYPE: Final = "unknown"
READS_ITSELF: Final = "its model reads its own table, whose rows earlier runs built"
# A column name for a model whose output columns cannot be named.
EVERY_COLUMN: Final = "*"


def column_key(owner: str, name: str) -> str:
    """A column's id: its owner's unique id and lower-cased name."""
    return f"{owner}.{name.lower()}"


def own_tags(owner: Artifact, declared: Collection[str]) -> Tags:
    """The tags the meta of a manifest node's or source's columns names."""
    found: set[str] = set()
    for column in (owner.get("columns") or {}).values():
        if isinstance(column, Mapping):
            found.update(meta_tags(column_meta(column), declared))
    return frozenset(found)


def declared_columns(
    owner: Artifact, declared: Collection[str]
) -> dict[str, tuple[str, Tags, dict[str, str]]]:
    """Each column a node or source declares, by lower-cased name: its name as
    written, its own tags, and each tag it declassifies with a reason. Two
    declarations that differ only in case are not one column's word, so they
    carry both their tags and declassify nothing."""
    found: dict[str, tuple[str, Tags, dict[str, str]]] = {}
    for key, column in (owner.get("columns") or {}).items():
        if not isinstance(column, Mapping):
            continue
        name = str(column.get("name") or key)
        meta = column_meta(column)
        tags = frozenset(meta_tags(meta, declared))
        reasons = {
            tag: reason
            for tag, reason in meta_declassify(meta).items()
            if isinstance(reason, str) and reason.strip()
        }
        if name.lower() in found:
            written, before, _ = found[name.lower()]
            found[name.lower()] = (written, before | tags, {})
        else:
            found[name.lower()] = (name, tags, reasons)
    return found


def every_manifest_tag(manifest: Artifact, declared: Collection[str]) -> Tags:
    """Every tag the project declares or a manifest column names."""
    every = set(declared)
    for owner in (*manifest.get("sources", {}).values(), *manifest["nodes"].values()):
        every |= own_tags(owner, declared)
    return frozenset(every)


def project_models(manifest: Artifact) -> dict[str, Artifact]:
    project = manifest["metadata"]["project_name"]
    return {
        id: node
        for id, node in manifest["nodes"].items()
        if node["resource_type"] == "model" and node["package_name"] == project
    }


def in_dependency_order(
    models: Mapping[str, Artifact],
) -> list[tuple[str, Artifact]]:
    """The nodes by id, each after every node of `models` it depends on; dbt
    refuses a cycle. Pass every node a model may read through, snapshots and
    package models included, or a model may come before what it reads."""
    ordered: list[tuple[str, Artifact]] = []
    seen: set[str] = set()

    def visit(id: str, path: frozenset[str]) -> None:
        if id in seen or id not in models:
            return
        if id in path:
            raise ValueError(f"dbt models depend on each other in a cycle at {id}")
        for parent in sorted((models[id].get("depends_on") or {}).get("nodes") or ()):
            visit(parent, path | {id})
        seen.add(id)
        ordered.append((id, models[id]))

    for id in sorted(models):
        visit(id, frozenset())
    return ordered


# The Jinja a model's raw SQL may hold for it to be rendered without dbt.
_JINJA_COMMENT = re.compile(r"\{#.*?#\}", re.DOTALL)
_CONFIG = re.compile(
    r"\{\{-?\s*config\s*\((?:[^{}]|\{[^{}]*\})*?\)\s*-?\}\}", re.DOTALL
)
_REF = re.compile(r"""\{\{-?\s*ref\s*\(\s*(['"])(\w+)\1\s*\)\s*-?\}\}""")
_SOURCE = re.compile(
    r"""\{\{-?\s*source\s*\(\s*(['"])(\w+)\1\s*,\s*(['"])(\w+)\3\s*\)\s*-?\}\}"""
)
_LEFT_OVER = re.compile(r"\{\{|\{%|\{#|\}\}|%\}|#\}")
# Jinja whose value the offline dev compile may not share with production.
_JINJA = re.compile(r"\{\{.*?\}\}|\{%.*?%\}", re.DOTALL)
_PRODUCTION = re.compile(r"\b(target|is_incremental|var|env_var|flags)\b")
_CALL = re.compile(r"\b(\w+)\s*\(")
_STRING = re.compile(r"'[^']*'|\"[^\"]*\"")


def _without_config(text: str) -> str:
    """The SQL without its `config()` calls. One that is part of a longer expression
    stays, since the rest of that expression is part of the query."""

    def alone(match: re.Match[str]) -> str:
        try:
            body = Environment(autoescape=True).parse(match[0]).body
        except TemplateSyntaxError:
            return match[0]
        parts = [
            part
            for output in body
            for part in (output.nodes if isinstance(output, jinja.Output) else [output])
        ]
        call = parts[0] if len(parts) == 1 else None
        if isinstance(call, jinja.Call) and isinstance(call.node, jinja.Name):
            return "" if call.node.name == "config" else match[0]
        return match[0]

    return _CONFIG.sub(alone, text)


def production_branch(model: Artifact, manifest: Artifact) -> str:
    """Why a model's dev compile may differ from production's: the Jinja of
    its SQL, or of a project macro that SQL calls, reads `target`,
    `is_incremental`, `var`, `env_var` or `flags`. Empty when none does.

    Its `config()` is left out, and so are hooks, which run beside the query
    rather than in it. Package macros are not read."""
    project = manifest["metadata"]["project_name"]
    macros: Mapping[str, Artifact] = manifest.get("macros") or {}

    def blocks(text: object) -> list[str]:
        if not isinstance(text, str):
            return []
        return _JINJA.findall(_without_config(_JINJA_COMMENT.sub("", text)))

    def found(text: object) -> tuple[str, set[str]]:
        """The first production name the Jinja reads, and what it calls."""
        calls: set[str] = set()
        for block in blocks(text):
            # A string, such as ref('target'), names no variable.
            code = _STRING.sub("''", block)
            match = _PRODUCTION.search(code)
            if match:
                return match.group(1), calls
            calls.update(_CALL.findall(code))
        return "", calls

    def project_macros(node: Artifact) -> dict[str, Artifact]:
        found_macros: dict[str, Artifact] = {}
        for id in (node.get("depends_on") or {}).get("macros") or ():
            macro = macros.get(id) or {}
            if macro.get("package_name") == project and macro.get("name"):
                found_macros[str(macro["name"])] = macro
        return found_macros

    name, calls = found(model.get("raw_code"))
    where = "its SQL"
    stack = [(calls, project_macros(model))]
    seen: set[str] = set()
    while not name and stack:
        names, known = stack.pop()
        for called in sorted(names & set(known) - seen):
            seen.add(called)
            macro = known[called]
            body = macro.get("macro_sql")
            name, inner = found(body)
            if name:
                where = f"macro {called}"
                break
            stack.append((inner, project_macros(macro) | known))
    if not name:
        return ""
    return (
        f"{where} reads {name}, so the SQL production compiles may read columns "
        "the dev compile does not"
    )


# The key the runner sets on a model whose SQL the build did not leave.
SQL_LEFT_OUT = "sql_left_out"


def unknown_branch(model: Artifact, manifest: Artifact) -> str:
    """Why the SQL of a model may not be what its build ran: dbt leaves the SQL of a
    microbatch model out, and compiled again, any Jinja but `ref`, `source` and
    `config` may answer another way. Empty for every other model."""
    if not model.get(SQL_LEFT_OUT):
        return ""
    project = manifest["metadata"]["project_name"]
    own = {
        macro.get("name")
        for macro in (manifest.get("macros") or {}).values()
        if macro.get("package_name") == project
    }
    # A project may replace dbt's own three with macros that branch.
    if own.isdisjoint(("ref", "source", "config")) and model_sql(
        {**model, "compiled_code": None}, manifest
    ):
        return ""
    return (
        "its SQL holds Jinja, and dbt does not keep the SQL it ran for a microbatch "
        "model, so that SQL may have read other columns"
    )


# A hook a model may run without becoming untraced: a grant on the model
# itself, which changes who reads it and no value in it.
_GRANT = re.compile(
    r"""\s*grant\s+select\s+on\s+(?:table\s+)?\{\{\s*this\s*\}\}\s+to\s+"""
    r"""(?:role\s+)?(?:\w+|"[^"]+")\s*;?\s*""",
    re.IGNORECASE,
)
# The profiling pre-hook mb init writes, which only sets DuckDB pragmas; it
# counts only while the project's macro is the one the core ships.
_PROFILING_HOOK = re.compile(r"\{\{-?\s*start_profiling\(\)\s*-?\}\}")
_MACRO = re.compile(r"\{%-?\s*macro\s+start_profiling\b.*?endmacro\s*-?%\}", re.DOTALL)


def shipped_profiling_macro() -> str:
    from importlib import resources

    text = (
        resources.files("metrics_book") / "assets/project/profiling.sql"
    ).read_text()
    found = _MACRO.search(text)
    return found.group(0) if found else ""


def hook_reason(model: Artifact, manifest: Artifact, everywhere: str = "") -> str:
    """Why a model's columns cannot be traced from its query: a pre-hook or
    post-hook of its own, or an on-run hook of the project, runs SQL beside
    the query that may change or copy any column, or `everywhere`, a package
    hook package_hooks.py does not allow, which may write into any relation.
    Empty when it has none but allowed ones: a grant of select on the model,
    or the profiling pre-hook `mb init` writes with the macro the core
    ships."""
    project = manifest["metadata"].get("project_name")
    macros: Mapping[str, Artifact] = manifest.get("macros") or {}
    profiling = macros.get(f"macro.{project}.start_profiling") or {}
    shipped = profiling.get("macro_sql") == shipped_profiling_macro()

    def allowed(sql: object) -> bool:
        if not isinstance(sql, str) or not sql.strip():
            return True
        if _GRANT.fullmatch(sql):
            return True
        return shipped and _PROFILING_HOOK.fullmatch(sql.strip()) is not None

    for node in (manifest.get("nodes") or {}).values():
        if node.get("resource_type") == "operation":
            sql = node.get("raw_code")
            if not allowed(sql):
                return (
                    f"the project's {node.get('name') or 'on-run hook'} runs SQL "
                    "that may change any column"
                )
    if everywhere:
        return everywhere
    config = model.get("config") or {}
    for key in ("pre-hook", "post-hook", "pre_hook", "post_hook"):
        hooks = config.get(key) or ()
        if isinstance(hooks, (str, Mapping)):
            hooks = [hooks]
        for hook in hooks:
            sql = hook.get("sql") if isinstance(hook, Mapping) else hook
            if not allowed(sql):
                return (
                    f"its {key.replace('_', '-')} runs SQL that may change any column"
                )
    return ""


def model_sql(model: Artifact, manifest: Artifact) -> str | None:
    """A model's compiled SQL; without it, its raw SQL with `ref`, `source`,
    `config` and comments rendered; None when it holds any other Jinja or
    names a node it does not depend on."""
    compiled = model.get("compiled_code")
    if isinstance(compiled, str) and compiled.strip():
        return compiled
    nodes: Mapping[str, Artifact] = manifest["nodes"]
    sources: Mapping[str, Artifact] = manifest.get("sources", {})
    depends = list((model.get("depends_on") or {}).get("nodes") or ())
    missing = False

    def relation(candidates: list[str]) -> str:
        nonlocal missing
        names = [
            item.get("relation_name")
            for item in (nodes.get(id) or sources.get(id) or {} for id in candidates)
        ]
        if len(names) != 1 or not isinstance(names[0], str):
            missing = True
            return ""
        return names[0]

    def ref(match: re.Match[str]) -> str:
        name = match.group(2)
        return relation(
            [id for id in depends if id in nodes and nodes[id].get("name") == name]
        )

    def source(match: re.Match[str]) -> str:
        group, table = match.group(2), match.group(4)
        return relation(
            [
                id
                for id in depends
                if id in sources
                and sources[id].get("source_name") == group
                and sources[id].get("name") == table
            ]
        )

    raw = model.get("raw_code")
    if not isinstance(raw, str):
        return None
    text = _JINJA_COMMENT.sub("", raw)
    text = _without_config(text)
    text = _SOURCE.sub(source, _REF.sub(ref, text))
    if missing or _LEFT_OVER.search(text):
        return None
    return text


@dataclass
class Column:
    """One column the lineage knows: declared in YAML, or output by a query."""

    owner: str
    name: str
    address: str
    file_owner: str
    own: Tags = NONE
    declassify: dict[str, str] = field(default_factory=dict)
    declared: bool = True
    # None when traced; else why its lineage is unknown.
    untraced: str | None = None


@dataclass(frozen=True)
class Earlier:
    """What the stored rows of a model may hold from the runs that built them.
    `tags` gives each tag with where it came from. `columns` gives, by column
    name folded, the tags that column itself carried in those runs."""

    tags: Mapping[str, str]
    columns: Mapping[str, frozenset[str]]
    # For a model this run did not build: by column name folded, each tag its
    # rows may hold, with where it came from. EVERY_COLUMN speaks for them all.
    unbuilt: Mapping[str, Mapping[str, str]] = field(default_factory=dict)
    # Whether those rows lie in a table. Nothing has read another model's rows
    # into it since, where a view reads them again for each query.
    stored: bool = False


@dataclass(frozen=True)
class Gap:
    """A column whose lineage reaches `tag` without it carrying or
    declassifying the tag. `origin` is the upstream column, or the parent,
    that carries it."""

    column: Column
    tag: str
    origin: str
    # The snapshot or package model the tag came through, which mb tags apply
    # --downstream does not walk; empty when none.
    via: str = ""
    # Whether only rows an earlier run built may hold the tag, which a rebuild
    # of the model from scratch drops.
    earlier: bool = False
    # The model this run did not build whose rows hold the tag, and its unique
    # id; building it drops them.
    unbuilt: str = ""
    unbuilt_id: str = ""


@dataclass(frozen=True)
class Upward:
    """A tagged column passing `parent` through, unchanged or renamed, where
    `parent` lacks the tag. `parent` is a column address, or the parent
    models' names when the column cannot be traced to one."""

    column: Column
    tag: str
    parent: str
    parent_column: Column | None
    # The unique ids of what `parent` names: the column's owner, or every
    # parent model.
    parents: tuple[str, ...]


@dataclass
class UndeclaredColumn:
    """A source column that models read and no YAML declares."""

    source: str
    name: str
    address: str
    # Where dbt read the source from, below its project folder.
    file: str
    # The names of the models whose SQL reads it.
    models: list[str] = field(default_factory=list)


@dataclass
class Lineage:
    """Each column's lineage and what the guard finds on it."""

    columns: dict[str, Column] = field(default_factory=dict)
    parents: dict[str, list[tuple[str, str]]] = field(default_factory=dict)
    # Each column's needed tags, with the address each came from.
    required: dict[str, dict[str, str]] = field(default_factory=dict)
    gaps: list[Gap] = field(default_factory=list)
    upward: list[Upward] = field(default_factory=list)
    # The models whose output columns cannot be named, with why.
    unlisted: dict[str, str] = field(default_factory=dict)
    # Each owner's depends_on, and its address.
    depends: dict[str, list[str]] = field(default_factory=dict)
    names: dict[str, str] = field(default_factory=dict)
    # Each column's declassifies that do not count because the column passes
    # the tagged value through unchanged or renamed: tag to the origin.
    declassify_unchanged: dict[str, dict[str, str]] = field(default_factory=dict)
    # Each (column, parent) whose value reaches the column only through lower,
    # upper, trim, cast or coalesce: a declassify across it does not count.
    same_value: set[tuple[str, str]] = field(default_factory=set)
    # Each package hook package_hooks.py does not allow: it may write into any
    # relation, so every project model is untraced while one runs.
    package_hooks: list[PackageHook] = field(default_factory=list)
    # Each incremental model whose later-run SQL mb check could not compile.
    later_unread: list[str] = field(default_factory=list)
    # Each source column a model reads that no YAML declares, by address.
    undeclared: list[UndeclaredColumn] = field(default_factory=list)

    def effective(self, id: str) -> dict[str, str]:
        """The tags a column carries or must carry, each with its origin, less
        those it declassifies."""
        column = self.columns[id]
        found = {tag: column.address for tag in column.own}
        for tag, origin in self.required.get(id, {}).items():
            if tag not in column.declassify:
                found.setdefault(tag, origin)
        return found

    def by_address(self, address: str) -> list[Column]:
        return [c for c in self.columns.values() if c.address == address]

    def children(self) -> dict[str, list[tuple[str, str]]]:
        found: dict[str, list[tuple[str, str]]] = {}
        for child, pairs in self.parents.items():
            for parent, edge_type in pairs:
                found.setdefault(parent, []).append((child, edge_type))
        return found


def _address(id: str, owner: Artifact, name: str) -> str:
    if owner.get("resource_type") == "source" or id.startswith("source."):
        return f"{owner.get('source_name')}.{owner.get('name')}.{name}"
    return f"{owner.get('name')}.{name}"


def _owner_name(id: str, owner: Artifact) -> str:
    if owner.get("resource_type") == "source" or id.startswith("source."):
        return f"{owner.get('source_name')}.{owner.get('name')}"
    return str(owner.get("name"))


def trace_lineage(
    manifest: Artifact,
    declared: Collection[str],
    dialect: str,
    packages: Mapping[str, str] | None = None,
    kept: "KeptTraces | None" = None,
    earlier: Mapping[str, Earlier] | None = None,
) -> Lineage:
    """Every column's lineage and the guard's findings, from a manifest.
    `packages` names each package's locked revision (locked_revisions); a
    package hook the allowlist does not name at that revision makes every
    model untraced. `kept` holds traces of earlier calls: only a model's trace
    is ever taken from it, and every column's tags and findings are worked out
    again from this manifest. `earlier` names, for each model by unique id,
    the tags its stored rows may hold from earlier runs, each with where it
    came from; only a model that reads its own relation, or one the run did not
    build, takes them. `mb check` has no runs to read them from, so only the
    runner passes it."""
    # Imported here: sqlglot is slow to import, and most commands never trace.
    from metrics_book.column_lineage import CompiledModel, spelled, trace_model

    nodes: Mapping[str, Artifact] = manifest["nodes"]
    sources: Mapping[str, Artifact] = manifest.get("sources", {})
    models = project_models(manifest)
    every = every_manifest_tag(manifest, declared)
    result = Lineage()
    result.package_hooks = unlisted_package_hooks(manifest, packages or {})
    everywhere = result.package_hooks[0].reason() if result.package_hooks else ""
    schema: dict[str, dict[str, str]] = {}
    partial: set[str] = set()
    by_relation: dict[tuple[str, str], str] = {}
    relation_owner: dict[str, str] = {}
    # What a parent gives a column of a child it cannot trace: each tag with
    # the address it came from.
    reach: dict[str, dict[str, str]] = {}
    complete: set[str] = set()
    # Sources and seeds: a column their YAML leaves out carries no tag.
    open_relations: set[str] = set()
    # Where each tag of an unbuilt model's rows came from, with the model, and
    # all such origins, those of a model that reads its own table included.
    unbuilt: dict[str, str] = {}
    old_rows: set[str] = set()
    undeclared: dict[str, UndeclaredColumn] = {}

    def register(id: str, owner: Artifact, names: Iterable[str]) -> None:
        relation = owner.get("relation_name")
        if not isinstance(relation, str):
            return
        types = schema.setdefault(relation, {})
        written = owner.get("columns") or {}
        for name in names:
            column = written.get(name) or {}
            data_type = column.get("data_type") if isinstance(column, Mapping) else None
            types[name] = data_type if isinstance(data_type, str) else UNKNOWN_TYPE
            by_relation[relation, spelled(name, dialect)] = column_key(id, name)
        relation_owner[relation] = id

    def add(id: str, owner: Artifact) -> None:
        result.names[id] = _owner_name(id, owner)
        result.depends[id] = list((owner.get("depends_on") or {}).get("nodes") or ())
        listed = declared_columns(owner, declared)
        for name, own, reasons in listed.values():
            result.columns[column_key(id, name)] = Column(
                id, name, _address(id, owner, name), result.names[id], own, reasons
            )
        register(id, owner, [name for name, _, _ in listed.values()])

    def above(id: str, path: frozenset[str]) -> dict[str, str]:
        """Every tag at or above a manifest node, whatever its kind."""
        if id in reach:
            return reach[id]
        owner = nodes.get(id) or sources.get(id)
        # A project model not traced yet must not be cached as tagless.
        if owner is None or id in path or id in models:
            return {tag: id for tag in every}
        outside = foreign(id, owner)
        if outside:
            reach[id] = {tag: outside for tag in every}
            return reach[id]
        found: dict[str, str] = {}
        for column in result.columns.values():
            if column.owner == id:
                for tag in column.own:
                    found.setdefault(tag, column.address)
        for parent in result.depends.get(id, ()):
            for tag, origin in above(parent, path | {id}).items():
                found.setdefault(tag, origin)
        reach[id] = found
        return found

    def foreign(id: str, owner: Artifact) -> str:
        """What a snapshot or package model reads outside its depends_on, or
        why its SQL cannot be read; empty when it reads only its parents."""
        sql = model_sql(owner, manifest)
        if sql is None:
            return f"{_owner_name(id, owner)}, whose SQL mb check cannot read"
        allowed = {
            (nodes.get(p) or sources.get(p) or {}).get("relation_name")
            for p in result.depends.get(id, ())
        }
        trace = trace_model(
            CompiledModel(str(owner.get("name")), "", sql, []),
            schema,
            dialect,
            partial,
            open_relations,
            kept,
        )
        return next((r for r in trace.relations if r not in allowed), "")

    for id, source in sources.items():
        add(id, source)
        complete.add(id)
        if isinstance(source.get("relation_name"), str):
            open_relations.add(source["relation_name"])
    hooked_nodes: dict[str, str] = {}
    for id, node in nodes.items():
        if id in models or node.get("resource_type") not in (
            "model",
            "seed",
            "snapshot",
        ):
            continue
        add(id, node)
        # A hook on a seed, snapshot or package model, or an on-run hook, runs
        # beside its build and may write any value into it, as a model's does.
        hooked = hook_reason(node, manifest, everywhere)
        if hooked:
            hooked_nodes[id] = hooked
        if node.get("resource_type") == "seed" and not hooked:
            complete.add(id)
            if isinstance(node.get("relation_name"), str):
                open_relations.add(node["relation_name"])
        elif isinstance(node.get("relation_name"), str):
            partial.add(node["relation_name"])
    # A hooked node's columns are unresolved and every column that reads them
    # takes every project tag. A project's own seed or snapshot is refused on
    # its columns too; a package model is refused where a project model reads
    # it, since a package's hooks (dbt_project_evaluator's graph inserts) run
    # on models nothing serves.
    project = manifest["metadata"].get("project_name")
    for id, hooked in hooked_nodes.items():
        origin = result.names[id]
        reach[id] = {tag: origin for tag in every}
        result.unlisted[id] = hooked
        owned = [c for c in result.columns.values() if c.owner == id]
        for column in owned:
            column.untraced = hooked
            result.required[column_key(id, column.name)] = dict(reach[id])
        if nodes[id].get("package_name") != project:
            continue
        star = Column(
            id,
            EVERY_COLUMN,
            _address(id, nodes[id], EVERY_COLUMN),
            origin,
            declared=False,
            untraced=hooked,
        )
        for column in [*owned, star]:
            for tag in sorted(set(every) - column.own - set(column.declassify)):
                result.gaps.append(Gap(column, tag, origin))
    # A source or seed column carries only its own tags.
    for id in complete:
        reach[id] = {
            tag: column.address
            for column in result.columns.values()
            if column.owner == id
            for tag in sorted(column.own)
        }

    def gives(parent_id: str) -> dict[str, str]:
        """What a parent column gives a column that reads it."""
        owner = result.columns[parent_id].owner
        if owner in models or owner in complete:
            return result.effective(parent_id)
        return above(owner, frozenset())

    def via(parent_id: str) -> str:
        owner = result.columns[parent_id].owner
        return "" if owner in models or owner in complete else result.names[owner]

    # Snapshots and package models are read through, so every node is ordered.
    graph = {
        id: node
        for id, node in nodes.items()
        if node.get("resource_type") in ("model", "seed", "snapshot")
    }
    for id, model in in_dependency_order(graph):
        if id not in models:
            continue
        add(id, model)
        relation = model.get("relation_name")
        contract = (model.get("config") or {}).get("contract") or {}
        enforced = isinstance(contract, Mapping) and contract.get("enforced") is True
        depends = result.depends[id]
        relations = {
            str((nodes.get(p) or sources.get(p) or {}).get("relation_name")): p
            for p in depends
        }
        upstream: dict[str, str] = {}
        left_over: set[str] = set()
        before = Earlier({}, {})
        unbuilt_rows = (earlier or {}).get(id, before).unbuilt
        stored = (earlier or {}).get(id, before).stored

        def reached(
            tags: Mapping[str, str], stored: bool = stored
        ) -> Iterable[tuple[str, str]]:
            """What a parent gives this model, less what only a parent's old rows
            hold where this run read none of them into the model."""
            return [
                (tag, origin)
                for tag, origin in tags.items()
                if not (stored and origin in old_rows)
            ]

        for parent in depends:
            for tag, origin in reached(above(parent, frozenset())):
                upstream.setdefault(tag, origin)
        sql = model_sql(model, manifest)
        listed = [c for c in result.columns.values() if c.owner == id]
        names = [c.name for c in listed]
        # Every relation its SQL reads, in each form it compiles to.
        reads: list[str] = []
        unlisted_reads: set[tuple[str, str]] = set()
        # What a later run of an incremental model compiles, where it differs.
        later = model.get("compiled_code_incremental")
        if isinstance(later, str) and later.strip():
            run = trace_model(
                CompiledModel(model["name"], str(relation or ""), later, []),
                schema,
                dialect,
                partial,
                open_relations,
            )
            reads += run.relations
            unlisted_reads.update(run.undeclared)
        branch = production_branch(model, manifest) or unknown_branch(model, manifest)
        hooked = hook_reason(model, manifest, everywhere)
        if sql is None or branch or hooked:
            reason = (
                hooked
                or branch
                or "its SQL holds Jinja mb check cannot render without dbt compile"
            )
            for column in listed:
                column.untraced = reason
            if not enforced or hooked:
                result.unlisted[id] = reason
            if sql is not None:
                dev = trace_model(
                    CompiledModel(model["name"], str(relation or ""), sql, []),
                    schema,
                    dialect,
                    partial,
                    open_relations,
                    kept,
                )
                reads += dev.relations
                unlisted_reads.update(dev.undeclared)
        else:
            trace = trace_model(
                CompiledModel(model["name"], str(relation or ""), sql, names),
                schema,
                dialect,
                partial,
                open_relations,
                kept,
            )
            reads += trace.relations
            unlisted_reads.update(trace.undeclared)
            if trace.columns is None and not enforced:
                result.unlisted[id] = trace.reason
            for name in trace.columns or ():
                key = column_key(id, name)
                if key not in result.columns and not any(
                    spelled(c.name, dialect) == spelled(name, dialect) for c in listed
                ):
                    result.columns[key] = Column(
                        id,
                        name,
                        _address(id, model, name),
                        result.names[id],
                        declared=False,
                    )
            by_spelling = {
                spelled(c.name, dialect): k
                for k, c in result.columns.items()
                if c.owner == id
            }
            for missing in trace.unresolved:
                lost = by_spelling.get(spelled(missing.column, dialect))
                if lost is not None:
                    result.columns[lost].untraced = missing.reason
            for edge in trace.edges:
                child = by_spelling.get(spelled(edge.column, dialect))
                if child is None or result.columns[child].untraced:
                    continue
                read = by_relation.get(
                    (edge.parent_relation, spelled(edge.parent_column, dialect))
                )
                if read is None:
                    owner = relations.get(edge.parent_relation)
                    if owner is None:
                        result.columns[child].untraced = (
                            f"it reads {edge.parent_relation}, which its model "
                            "does not depend on"
                        )
                    elif owner in complete:
                        # An undeclared column of a source or seed carries no
                        # tag; `undeclared` names a source's.
                        continue
                    else:
                        result.columns[child].untraced = (
                            f"it reads {edge.parent_relation}.{edge.parent_column}, "
                            "which no YAML declares"
                        )
                    continue
                result.parents.setdefault(child, []).append((read, edge.edge_type))
                if edge.same_value:
                    result.same_value.add((child, read))
        for read_from, name in unlisted_reads:
            origin_id = relation_owner[read_from]
            if origin_id in sources and name not in DLT_COLUMNS:
                source = sources[origin_id]
                address = _address(origin_id, source, name)
                file = str(source.get("original_file_path") or "")
                undeclared.setdefault(
                    address, UndeclaredColumn(origin_id, name, address, file)
                ).models.append(str(model["name"]))
        # Its own relation is not outside: its rows are what earlier runs built.
        outside = [r for r in reads if r not in relations and r != relation]
        if relation in reads:
            # Its stored rows hold what earlier runs built: what its parents
            # give, what its own columns declare, and what `earlier` names.
            own = [c for c in result.columns.values() if c.owner == id]
            for column in own:
                column.untraced = column.untraced or READS_ITSELF
                for tag in sorted(column.own):
                    upstream.setdefault(tag, column.address)
            before = (earlier or {}).get(id, before)
            for tag, origin in sorted(before.tags.items()):
                if tag not in upstream:
                    upstream[tag] = origin
                    left_over.add(tag)
        whole = unbuilt_rows.get(EVERY_COLUMN, {})
        for tag, origin in whole.items():
            if tag not in upstream:
                upstream[tag] = origin
                if relation in reads:
                    left_over.add(tag)
        # One that reads its own table keeps those rows when it is built, too.
        for by_tag in unbuilt_rows.values():
            old_rows.update(by_tag.values())
            if relation not in reads:
                unbuilt |= dict.fromkeys(by_tag.values(), id)
        if outside:
            upstream = {tag: outside[0] for tag in every} | upstream
            left_over.clear()
        if hooked:
            # A hook may write any value of the warehouse into the model.
            upstream = {tag: result.names[id] for tag in every} | upstream
            left_over.clear()
        columns = [c for k, c in result.columns.items() if c.owner == id]
        for column in columns:
            key = column_key(id, column.name)
            needed: dict[str, str] = {}
            unchanged: dict[str, str] = {}
            through: dict[str, str] = {}
            if column.untraced:
                crossed = result.parents.pop(key, [])
                needed = dict(upstream)
                # What this query passes through unchanged is known, so a
                # declassify across it still does not count.
                for parent, edge_type in (
                    crossed if column.untraced == READS_ITSELF else ()
                ):
                    if edge_type in UNCHANGED or (key, parent) in result.same_value:
                        for tag, origin in reached(gives(parent)):
                            unchanged.setdefault(tag, origin)
            else:
                for parent, edge_type in result.parents.get(key, ()):
                    for tag, origin in reached(gives(parent)):
                        needed.setdefault(tag, origin)
                        if via(parent):
                            through.setdefault(tag, via(parent))
                        if edge_type in UNCHANGED or (key, parent) in result.same_value:
                            unchanged.setdefault(tag, origin)
            # What the rows of a model this run did not build hold of their own.
            old = {**whole, **unbuilt_rows.get(column.name.lower(), {})}
            for tag, origin in old.items():
                if tag not in needed or tag in column.declassify:
                    needed[tag] = origin
            result.required[key] = needed
            # Only a declassify of a needed tag counts; mb check refuses the
            # rest. A value passed through unchanged was not made safe.
            refused = {
                tag: unchanged[tag]
                for tag in column.declassify
                if tag in unchanged and tag not in column.own
            }
            if refused:
                result.declassify_unchanged[key] = refused
            column.declassify = {
                tag: reason
                for tag, reason in column.declassify.items()
                if tag in needed and tag not in column.own and tag not in refused
            }
            # A declassify speaks of the SQL the model runs now. It says nothing
            # of rows in which this very column held the tag.
            held = {
                tag
                for tag in column.declassify
                if tag in before.columns.get(column.name.lower(), ()) or tag in old
            }
            for tag in held:
                del column.declassify[tag]
            for tag in sorted(set(needed) - column.own - set(column.declassify)):
                result.gaps.append(
                    Gap(
                        column,
                        tag,
                        needed[tag],
                        through.get(tag, ""),
                        (bool(column.untraced) and tag in left_over)
                        or (tag in held and needed[tag] not in unbuilt),
                        result.names.get(unbuilt.get(needed[tag], ""), ""),
                        unbuilt.get(needed[tag], ""),
                    )
                )
        if id in result.unlisted:
            star = Column(
                id,
                EVERY_COLUMN,
                _address(id, model, EVERY_COLUMN),
                result.names[id],
                declared=False,
                untraced=result.unlisted[id],
            )
            for tag in sorted(upstream):
                result.gaps.append(
                    Gap(
                        star,
                        tag,
                        upstream[tag],
                        earlier=tag in left_over,
                        unbuilt=result.names.get(unbuilt.get(upstream[tag], ""), ""),
                        unbuilt_id=unbuilt.get(upstream[tag], ""),
                    )
                )
        found: dict[str, str] = {}
        for column in columns:
            for tag, origin in result.effective(column_key(id, column.name)).items():
                found.setdefault(tag, origin)
        complete_model = enforced or id not in result.unlisted
        if not complete_model:
            for tag, origin in upstream.items():
                found.setdefault(tag, origin)
        reach[id] = found
        if isinstance(relation, str):
            register(id, model, [c.name for c in columns])
            if not complete_model:
                partial.add(relation)
        _upward(result, id, columns, depends, gives)
    result.undeclared = [undeclared[address] for address in sorted(undeclared)]
    for each in result.undeclared:
        each.models.sort()
    return result


def _upward(
    result: Lineage,
    id: str,
    columns: list[Column],
    depends: list[str],
    gives: Any,
) -> None:
    """Each tag of a model column that must also be on the columns it passes
    through unchanged or renamed."""
    for column in columns:
        key = column_key(id, column.name)
        for tag in sorted(column.own):
            if column.untraced:
                same = [
                    result.columns[column_key(parent, column.name)]
                    for parent in depends
                    if column_key(parent, column.name) in result.columns
                ]
                for named_column in same:
                    if tag not in named_column.own:
                        result.upward.append(
                            Upward(
                                column,
                                tag,
                                named_column.address,
                                named_column,
                                (named_column.owner,),
                            )
                        )
                if not same and not any(
                    tag in gives_of(result, owner) for owner in depends
                ):
                    named = ", ".join(result.names.get(p, p) for p in depends)
                    result.upward.append(
                        Upward(
                            column,
                            tag,
                            named or "its upstream models",
                            None,
                            tuple(depends),
                        )
                    )
                continue
            stack = [key]
            seen = {key}
            while stack:
                for parent, edge_type in result.parents.get(stack.pop(), ()):
                    if edge_type not in UNCHANGED or parent in seen:
                        continue
                    seen.add(parent)
                    above = result.columns[parent]
                    if tag not in above.own:
                        result.upward.append(
                            Upward(column, tag, above.address, above, (above.owner,))
                        )
                    stack.append(parent)


def gap_text(gap: Gap) -> tuple[str, str]:
    """What a `policy_tags.lineage_untagged` gap says and the suggestion that
    fixes it: `mb check` and the runner's catalog sync say the same."""
    column = gap.column
    if gap.earlier:
        return (
            f"{column.address} may hold {gap.tag} in rows an earlier run built "
            f"({gap.origin}), and its model keeps those rows whatever its SQL "
            "reads now",
            f"Rebuild {column.file_owner} from scratch, which replaces those "
            "rows: mbr run chain --args '{\"full_refresh\": true}'.",
        )
    if gap.unbuilt:
        return (
            f"{column.address} may hold {gap.tag} in rows an earlier run built "
            f"({gap.origin}), and this run did not build {gap.unbuilt}",
            f"Build {gap.unbuilt} and what reads it in the same run: mbr run chain "
            f'--args \'{{"select": "{gap.unbuilt}+"}}\', or run the chain with no '
            "select and no exclude.",
        )
    if column.name == EVERY_COLUMN:
        return (
            f"{column.file_owner} reads {gap.tag} from {gap.origin}, and mb "
            f"check cannot name the columns its SQL outputs: {column.untraced}",
            f"Enforce a contract on {column.file_owner} (config: contract: "
            "{ enforced: true }) so its columns are all declared, or name "
            f"its columns in its SQL; then tag each one that carries "
            f"{gap.tag} with mb tags apply {gap.tag} {gap.origin} --downstream.",
        )
    if not column.declared:
        return (
            f"{column.address} carries {gap.tag} from {gap.origin}, and no "
            "YAML declares it, so it cannot carry the tag",
            f"Declare {column.name} under {column.file_owner}'s columns, "
            f"then run mb tags apply {gap.tag} {gap.origin} --downstream.",
        )
    if column.untraced:
        return (
            f"{column.address} may carry {gap.tag} from {gap.origin}: mb "
            f"check cannot trace it ({column.untraced}), so it fails closed",
            f"mb tags apply {gap.tag} {column.address}; or, when it does not "
            f'carry the value, meta: {{ declassify: {{ {gap.tag}: "<why>" }} '
            f"}} on {column.address}.",
        )
    if gap.via:
        return (
            f"{column.address} reads {gap.via}, a snapshot or package model "
            f"mb check does not trace, which may carry {gap.tag} from "
            f"{gap.origin}; it neither carries nor declassifies it",
            f"mb tags apply {gap.tag} {column.address}; or, when it does not "
            f'carry the value, meta: {{ declassify: {{ {gap.tag}: "<why>" }} '
            f"}} on {column.address}.",
        )
    return (
        f"{column.address} is derived from {gap.origin}, which carries "
        f"{gap.tag}, and neither carries nor declassifies it",
        f"mb tags apply {gap.tag} {gap.origin} --downstream; or, when it "
        f"no longer carries the value, meta: {{ declassify: {{ {gap.tag}: "
        f'"<why>" }} }} on {column.address}.',
    )


def undeclared_text(column: UndeclaredColumn) -> tuple[str, str]:
    """What a `policy_tags.source_column_undeclared` refusal says and its
    suggestion."""
    table = column.address.removesuffix(f".{column.name}")
    shown = ", ".join(column.models[:3])
    if len(column.models) > 3:
        shown += f" and {len(column.models) - 3} more"
    return (
        f"{column.address} is read by {shown}, and no YAML declares it, so it "
        "carries no policy tag and its values would show in full",
        f"Look at what {column.name} holds and declare it under {table}'s "
        "columns. When it names, reaches or describes a person, give it "
        f"meta: {{ policy_tags: [<tag>] }}, then run mb tags apply <tag> "
        f"{column.address} --downstream. When the name in the YAML is an old or "
        "misspelt one, correct it there and keep its tag. When it is another "
        "table's column, write that table's name before it in the SQL.",
    )


def declassify_unchanged_text(gap: Gap, through: str) -> tuple[str, str, str]:
    """What a `policy_tags.declassify_unchanged` refusal says, its rule and
    the suggestion that fixes it, for the gap of a declassify that does not
    count because the column carries `through` unchanged: `mb check` and the
    runner say the same."""
    column = gap.column
    return (
        f"{column.address} declassifies {gap.tag}, but it passes {through} "
        "through unchanged, renamed, or only through lower, upper, trim, cast "
        "or coalesce, so it still carries the value",
        "A declassify needs a column that changed the value, such as a hash "
        "or an aggregate; a pass-through, a rename or a change of case, "
        "spacing or type did not.",
        f"Remove {gap.tag} from meta.declassify on {column.address} and run "
        f"mb tags apply {gap.tag} {column.address}; or compute the column so "
        "it no longer carries the value, then declassify it.",
    )


def upward_text(upward: Upward) -> tuple[str, str]:
    """What a `policy_tags.upstream_untagged` finding says and its suggestion."""
    column = upward.column
    if upward.parent_column is not None:
        return (
            f"{column.address} carries {upward.tag} and passes "
            f"{upward.parent} through unchanged or renamed, which does not "
            f"carry {upward.tag}",
            f"mb tags apply {upward.tag} {column.address} --upstream"
            if not column.untraced
            else f"mb tags apply {upward.tag} {upward.parent}",
        )
    return (
        f"{column.address} carries {upward.tag}, mb check cannot trace "
        f"it ({column.untraced}), and nothing upstream in "
        f"{upward.parent} carries {upward.tag}",
        f"Tag the column where the value enters, in {upward.parent}, with "
        f"mb tags apply {upward.tag} <model>.<column>; or make "
        f"{column.file_owner}'s SQL traceable.",
    )


def suggestion_relations(finding: Gap | Upward) -> tuple[str, ...]:
    """The unique id of each relation the suggestion of a finding names, as
    `gap_text`, `declassify_unchanged_text` and `upward_text` write it: the
    finding's own model first. A gap's `origin` is not among them, since it may
    be no relation of the project; who shows the suggestion decides it apart.
    A text that names one more relation must list it here."""
    if isinstance(finding, Upward):
        named = finding.parents
    else:
        named = (finding.unbuilt_id,) if finding.unbuilt_id else ()
    return tuple(dict.fromkeys((finding.column.owner, *named)))


def gives_of(result: Lineage, owner: str) -> set[str]:
    """Every tag a parent's columns carry or need."""
    found: set[str] = set()
    for key, column in result.columns.items():
        if column.owner == owner:
            found |= set(result.effective(key))
    return found


@dataclass
class Walk:
    """The columns `mb tags apply` writes a tag onto, and those it cannot."""

    targets: list[Column] = field(default_factory=list)
    needs_review: list[dict[str, str]] = field(default_factory=list)


def downstream(lineage: Lineage, start: Column, tag: str) -> Walk:
    """Every column derived from `start`, through traced lineage, that does not
    declassify the tag; a column it cannot trace, one no YAML declares, or one
    whose declassify does not count because it passes the value through
    unchanged, is listed for review instead."""
    walk = Walk()
    children = lineage.children()
    start_key = column_key(start.owner, start.name)
    stack = [start_key]
    seen = {start_key}
    owners = {start.owner}
    while stack:
        for child, _ in children.get(stack.pop(), ()):
            if child in seen:
                continue
            seen.add(child)
            column = lineage.columns[child]
            if tag in column.declassify:
                continue
            owners.add(column.owner)
            if tag in lineage.declassify_unchanged.get(child, {}):
                walk.needs_review.append(
                    {
                        "column": column.address,
                        "reason": f"it declassifies {tag} but passes the value "
                        "through unchanged: remove the declassify, then rerun",
                    }
                )
            elif not column.declared:
                walk.needs_review.append(
                    {
                        "column": column.address,
                        "reason": "no YAML declares the column: declare it under "
                        f"{column.file_owner}'s columns, then rerun",
                    }
                )
            elif tag not in column.own:
                walk.targets.append(column)
            stack.append(child)
    _untraced_below(lineage, owners, seen, walk)
    _refused_below(lineage, start.owner, tag, walk)
    return walk


def _refused_below(lineage: Lineage, owner: str, tag: str, walk: Walk) -> None:
    """Lists each column below `owner` that mb check refuses `tag` and the walk
    neither writes nor lists, such as one reading through a snapshot or a
    package model, so apply and check agree."""
    below: set[str] = set()
    queue = [owner]
    while queue:
        current = queue.pop()
        for child, parents in lineage.depends.items():
            if current in parents and child not in below:
                below.add(child)
                queue.append(child)
    listed = {each.address for each in walk.targets} | {
        item["column"] for item in walk.needs_review
    }
    for gap in lineage.gaps:
        column = gap.column
        if gap.tag != tag or column.owner not in below or column.address in listed:
            continue
        listed.add(column.address)
        if column.name == EVERY_COLUMN or column.untraced:
            reason = column.untraced or ""
        elif not column.declared:
            reason = (
                "no YAML declares the column: declare it under "
                f"{column.file_owner}'s columns, then rerun"
            )
        else:
            through = f" through {gap.via}" if gap.via else ""
            reason = (
                f"it reads {tag} from {gap.origin}{through}, which mb tags apply "
                f"does not walk: run mb tags apply {tag} {column.address}, or "
                "declassify it with a reason"
            )
        walk.needs_review.append({"column": column.address, "reason": reason})


def _untraced_below(
    lineage: Lineage, owners: set[str], seen: set[str], walk: Walk
) -> None:
    """Lists each untraceable column of a model reading one the walk reached."""
    queue = list(owners)
    visited = set(owners)
    while queue:
        owner = queue.pop()
        for child, parents in lineage.depends.items():
            if owner not in parents:
                continue
            for key, column in lineage.columns.items():
                if column.owner == child and column.untraced and key not in seen:
                    seen.add(key)
                    walk.needs_review.append(
                        {"column": column.address, "reason": column.untraced}
                    )
            if child in lineage.unlisted:
                address = f"{lineage.names.get(child, child)}.{EVERY_COLUMN}"
                if all(item["column"] != address for item in walk.needs_review):
                    walk.needs_review.append(
                        {"column": address, "reason": lineage.unlisted[child]}
                    )
            if child not in visited:
                visited.add(child)
                queue.append(child)


def upstream(lineage: Lineage, start: Column, tag: str) -> Walk:
    """Every column `start` passes through unchanged or renamed, never one it
    is computed from."""
    walk = Walk()
    start_key = column_key(start.owner, start.name)
    if start.untraced:
        walk.needs_review.append({"column": start.address, "reason": start.untraced})
        return walk
    stack = [start_key]
    seen = {start_key}
    while stack:
        key = stack.pop()
        for parent, edge_type in lineage.parents.get(key, ()):
            if edge_type not in UNCHANGED or parent in seen:
                continue
            seen.add(parent)
            column = lineage.columns[parent]
            if not column.declared:
                walk.needs_review.append(
                    {
                        "column": column.address,
                        "reason": "no YAML declares the column: declare it under "
                        f"{column.file_owner}'s columns, then rerun",
                    }
                )
            elif tag not in column.own:
                walk.targets.append(column)
            if column.untraced:
                walk.needs_review.append(
                    {"column": column.address, "reason": column.untraced}
                )
                continue
            stack.append(parent)
    return walk
