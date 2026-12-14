"""The complete dataset authority behind each published dbt model."""

import re
from collections import defaultdict, deque
from collections.abc import Callable, Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass

from sqlglot import exp, parse, tokenize
from sqlglot.errors import SqlglotError

from metrics_book.project.column_tags import hook_reason
from metrics_book.project.sql_reads import sql_reads
from metrics_book_runner.catalog.dbt import REF as ARGUMENT_REF
from metrics_book_runner.catalog.dbt import SOURCE as ARGUMENT_SOURCE
from metrics_book_runner.catalog.dbt import Artifact, DbtTest, private_metadata
from metrics_book_runner.catalog.graph import Graph, Node, dbt_model_id, raw_table_id
from metrics_book_runner.warehouses.dbt_identifiers import relation_in_target

REFERENCE = re.compile(
    r"""{{\s*(ref|source)\(\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\2"""
    r"""(?:\s*,\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\4)?\s*\)\s*}}"""
)


def physical_compilation(manifest: Artifact, node: Artifact, dialect: str) -> bool:
    """Only literal source SQL and manifest-bound source/ref substitution."""
    raw, compiled = node.get("raw_code"), node.get("compiled_code")
    if not isinstance(raw, str) or not isinstance(compiled, str):
        return False
    if len(raw) > 65_536 or len(compiled) > 65_536:
        return False
    relations: dict[tuple[str, str, str | None], str] = {}
    for dependency in node["depends_on"]["nodes"]:
        key: tuple[str, str, str | None]
        if parent := manifest["nodes"].get(dependency):
            key = ("ref", parent["name"], None)
        elif parent := manifest["sources"].get(dependency):
            source_name, table = parent.get("source_name"), parent.get("name")
            if not isinstance(source_name, str) or not isinstance(table, str):
                return False
            key = ("source", source_name, table)
        else:
            return False
        relation = parent.get("relation_name")
        if not isinstance(relation, str) or key in relations:
            return False
        relations[key] = relation

    def reference(match: re.Match[str]) -> str:
        kind, _, first, _, second = match.groups()
        return relations.get((kind, first, second), match[0])

    rendered = REFERENCE.sub(reference, raw)
    if rendered.strip() != compiled.strip() or any(
        marker in rendered for marker in ("{{", "{%", "{#")
    ):
        return False
    try:
        statements = parse(compiled, dialect=dialect)
        if len(statements) != 1 or not isinstance(statements[0], exp.Query):
            return False
        allowed = {
            tuple(part.name for part in exp.to_table(relation, dialect=dialect).parts)
            for relation in relations.values()
        }
    except SqlglotError:
        return False
    # The resolver the domains check shares: any table function, harmless or
    # not, and any relation outside the bound ones is unproved.
    reads = sql_reads(compiled, dialect)
    return reads is not None and all(
        read.function is None and read.parts in allowed for read in reads
    )


# Functions sqlglot has no type for that read nothing but their arguments. Any
# other name it does not know is refused, as it may read a table.
ARGUMENT_FUNCTIONS = frozenset({"now", "row", "to_json", "to_months", "try_strptime"})


def compiled_reads_declared(
    manifest: Artifact,
    node: Artifact,
    dialect: str,
    *,
    functions: Collection[str],
    package_hook: str = "",
) -> bool:
    """Whether the SQL a model ran reads only the relations it depends on.

    It reads the compiled SQL, so a macro may build the query: what the macro
    wrote is what is checked. The raw file is not compared, because nothing of
    it is shown; published SQL keeps physical_compilation. A hook that can
    write rows beside the query refuses the model, `package_hook` (why a
    package's hook can) refuses every one, and so does a sql_header, which
    runs before the query and is no part of it. `functions` are the names of
    the functions defined in the warehouse itself. One may read any table and
    may carry the name of a built-in one, so a query that writes such a name
    anywhere is refused."""
    compiled = node.get("compiled_code")
    if (
        not isinstance(compiled, str)
        or len(compiled) > 262_144
        or (node.get("config") or {}).get("sql_header") not in (None, "")
        or hook_reason(node, manifest, package_hook)
    ):
        return False
    defined = {name.casefold() for name in functions}
    allowed: set[tuple[str, ...]] = set()
    try:
        for dependency in node["depends_on"]["nodes"]:
            parent = manifest["nodes"].get(dependency) or manifest["sources"].get(
                dependency
            )
            relation = parent.get("relation_name") if parent else None
            if not isinstance(relation, str):
                return False
            table = exp.to_table(relation, dialect=dialect)
            allowed.add(tuple(part.name for part in table.parts))
        statements = parse(compiled, dialect=dialect)
        if any(
            token.text.casefold() in defined
            for token in tokenize(compiled, read=dialect)
        ):
            return False
    except SqlglotError:
        return False
    if len(statements) != 1 or not isinstance(statements[0], exp.Query):
        return False
    for part in statements[0].walk():
        if isinstance(
            part,
            (exp.DDL, exp.DML, exp.Command, exp.Into, exp.Lock, exp.Operator),
        ):
            return False
        if isinstance(part, exp.Func) and (
            isinstance(part.parent, exp.Dot)
            or (
                isinstance(part, (exp.Anonymous, exp.AnonymousAggFunc))
                and part.name.casefold() not in ARGUMENT_FUNCTIONS
            )
        ):
            return False
    reads = sql_reads(compiled, dialect)
    return reads is not None and all(
        read.refused is None and (read.function is not None or read.parts in allowed)
        for read in reads
    )


def shared_model_ids(manifest: Artifact) -> frozenset[str]:
    """Each dbt_model id that two or more manifest model nodes share, in any
    package: the versions of one model (orders.v1, orders.v2) and same-named
    models of two packages. The catalog keys a model by its name, so one
    scope would stand for nodes that read different datasets."""
    seen: set[str] = set()
    shared: set[str] = set()
    for node in manifest["nodes"].values():
        if node.get("resource_type") != "model":
            continue
        model = dbt_model_id(str(node.get("name")))
        (shared if model in seen else seen).add(model)
    return frozenset(shared)


def model_dataset_scope(
    manifest: Artifact,
    graph: Graph,
    *,
    physical_dialect: str | None = None,
    unproved: Collection[str] = (),
) -> dict[str, tuple[str, ...]]:
    """The datasets behind each project model, ancestors included, for the
    model's preview, profile, published SQL and tests. A model with a hidden
    ancestor, an ancestor in no dataset, or a node key in unproved has none,
    and so has every model downstream of it. A dbt_model id that two or more
    manifest nodes share (shared_model_ids) has none either, until scopes
    are keyed by unique_id, nor has anything downstream of it. A seed of the
    project counts as a raw table does: its datasets are those of every model
    that reads it, hidden ones included. One with a private flag on it or a
    column, or with a hook that may write rows into it, has none."""
    project = manifest["metadata"]["project_name"]
    shared = shared_model_ids(manifest)
    models = {
        key: dbt_model_id(node["name"])
        for key, node in manifest["nodes"].items()
        if node["resource_type"] == "model" and node["package_name"] == project
    }
    sources = {
        key: raw_table_id(source["schema"], source["identifier"])
        for key, source in manifest["sources"].items()
    }
    edges = {
        (edge.child_id, edge.parent_id)
        for edge in graph.edges
        if edge.level == "table" and edge.edge_type == "depends_on"
    }

    def memberships(node_id: str) -> set[str]:
        node = graph.nodes.get(node_id)
        return (
            set(node.datasets)
            if node and node.attrs.get("hidden") is not True
            else set()
        )

    seeds: dict[str, set[str]] = {
        key: set()
        for key, node in manifest["nodes"].items()
        if node["resource_type"] == "seed"
        and node["package_name"] == project
        and not private_metadata(node)
        and not any(
            private_metadata(column) for column in node.get("columns", {}).values()
        )
        and not hook_reason(node, manifest)
    }
    for key, model in models.items():
        reader = graph.nodes.get(model)
        for parent in manifest["nodes"][key]["depends_on"]["nodes"]:
            if parent in seeds and reader:
                seeds[parent].update(reader.datasets)

    remaining: dict[str, int] = {}
    required: dict[str, set[str]] = {}
    children: dict[str, list[str]] = defaultdict(list)
    for key, model in models.items():
        if (
            model in shared
            or key in unproved
            or (
                physical_dialect is not None
                and not physical_compilation(
                    manifest, manifest["nodes"][key], physical_dialect
                )
            )
        ):
            continue
        datasets = memberships(model)
        parents = set(manifest["nodes"][key]["depends_on"]["nodes"])
        authorities = {
            parent: models.get(parent) or sources.get(parent)
            for parent in parents
            if parent not in seeds
        }
        if not datasets or any(
            node is None or (model, node) not in edges or not memberships(node)
            for node in authorities.values()
        ):
            continue
        pending = [models[parent] for parent in parents if parent in models]
        for parent in pending:
            children[parent].append(model)
        for source in parents.intersection(sources):
            datasets.update(memberships(sources[source]))
        for seed in parents.intersection(seeds):
            datasets.update(seeds[seed])
        remaining[model] = len(pending)
        required[model] = datasets

    proven: dict[str, tuple[str, ...]] = {}
    ready = deque(key for key, count in remaining.items() if count == 0)
    while ready:
        model = ready.popleft()
        proven[model] = tuple(sorted(required[model]))
        for child in children[model]:
            required[child].update(required[model])
            remaining[child] -= 1
            if remaining[child] == 0:
                ready.append(child)
    return proven


_QUOTED = frozenset('{},"\\ \t\n\r\v\f')


def scope_text_bytes(scope: tuple[str, ...]) -> int:
    """The bytes of a dataset array in Postgres's text form, as the datasets
    check constraints measure it: braces, commas, and quotes with backslash
    escapes around an element that is empty, NULL, or holds a brace, comma,
    quote, backslash or whitespace."""
    total = 1 + len(scope)  # two braces and the commas between elements
    for dataset in scope:
        size = len(dataset.encode())
        if not dataset or dataset.upper() == "NULL" or _QUOTED.intersection(dataset):
            size += 2 + sum(char in '"\\' for char in dataset)
        total += size
    return total


def scope_fits_column(scope: tuple[str, ...]) -> bool:
    """Whether a dataset array passes the datasets check constraints: 1 to
    128 elements and at most 8192 bytes of text form."""
    return 0 < len(scope) <= 128 and scope_text_bytes(scope) <= 8192


def scopes_of_tested_models(
    scopes: Mapping[str, tuple[str, ...]], tests: Iterable[DbtTest]
) -> dict[str, tuple[str, ...]]:
    """The scope of each model with at least one test: who may see its test
    results' failure counts and messages. A model whose scope cannot be
    named, such as one with a hidden ancestor, has none, and so does one
    whose scope catalog_model_test_scope would refuse (1 to 128 datasets in
    8192 bytes): it answers at no_scope instead of failing the sync."""
    tested = {test.model_id for test in tests}
    return {
        model: scope
        for model, scope in scopes.items()
        if model in tested and scope_fits_column(scope)
    }


# dbt's own generic tests, which read nothing but their model's column and,
# for relationships, the `field` of their `to`, when dbt's macros run them.
BUILT_IN_TESTS = frozenset(("unique", "not_null", "accepted_values", "relationships"))
# Every macro the stock chain of a built-in test reaches by name, at
# dbt-core 1.12.6 with dbt-adapters 1.24.5. The test materialization
# (macros/materializations/tests/test.sql) calls get_limit_subquery_sql, which
# dispatches get_limit_sql, should_store_failures, statement, get_create_sql
# (dispatched; reached only when failures are stored) and get_test_sql
# (dispatched). Each built-in's test_<name> dispatches <x>__test_<name> and
# reads its model through get_where_subquery (dispatched). A root project
# macro of one of these names replaces dbt's, and adapter.dispatch(name,
# 'dbt') takes <adapter>__<name> or default__<name> from the root project, or
# from a package the project's dispatch config searches, before dbt's.
STOCK_TEST_MACROS = (
    "get_where_subquery",
    "get_limit_subquery_sql",
    "get_limit_sql",
    "should_store_failures",
    "statement",
    "get_create_sql",
    "get_test_sql",
)
# The version of trusted_test's rule. The store writes it beside each scope,
# and the api (model-tests.ts TEST_SCOPE_RULE) shows details only for a scope
# of its own version, so one written under an older rule answers at status
# until the next sync rewrites it. Bump it on both sides, with the
# model_test_scope input hash in jobs/catalog.py, whenever the rule changes.
# Rule 1 is every scope written before scopes carried a rule (migration 0084).
# Rule 2 proves the read set. Rule 3 also takes warn_if and error_if only as
# a comparison with a number, since pinned dbt renders them as SQL. Rule 4
# takes that comparison in ASCII only, an explicit null as not the default,
# and accepted_values only when each value stays inside its quotes. Rule 5
# takes only the kwargs each built-in's macro takes, and only when dbt's
# compile-time render leaves them as written: no Jinja, no implicit call.
# Rule 6 takes a column, and a relationships field, only as a simple ASCII
# identifier, since dbt writes them into the SQL unrendered, and a ref()
# keyword argument only as a literal version. Rule 7 takes a test only when
# every relation it renders, each dependency's relation_name, is plain
# (relation_parts), since dbt writes a relation's parts into the SQL
# unescaped, and only a column the catalog spells as a simple identifier.
# Rule 8 takes a quoted relation part only in its adapter's own quotes
# (relation_in_target), every dependency only in the tested model's
# database, and ref()'s v= and version= alike (LITERAL_REF). Rule 9 takes
# every dependency, the tested model included, only in the warehouse's own
# database, compared as the adapter resolves names with the quote state kept
# (relation_in_target), and no test of a model whose id two manifest nodes share,
# such as two versions (shared_model_ids). Rule 10 takes the configured
# database target as an unquoted identifier when its adapter validates it
# that way, including $ after the first character where the dialect allows it.
TEST_SCOPE_RULE = 10

# A column name, or a relationships field, dbt may write into a trusted
# test's SQL. dbt never renders column_name (clients/jinja.py), and not_null,
# unique, accepted_values and relationships write {{ column_name }} and
# {{ field }} into the query as they are, while the catalog keeps any column
# name the warehouse has. So only a simple ASCII identifier is one column; a
# quoted one (quote: true) or any other text stays opaque.
SQL_IDENTIFIER = re.compile(r"[A-Za-z_][A-Za-z0-9_]*", re.ASCII)

# A ref() in a relationships `to` whose keyword argument, if any, is a
# version literal dbt renders as it is, under either of dbt's names for it,
# v= or version=: an unquoted integer, or a single- or double-quoted string
# of [A-Za-z0-9_]. dbt renders `to` as Jinja, so any other keyword argument
# is an expression the manifest does not evaluate.
LITERAL_REF = re.compile(
    r"""\s*(?:\{\{\s*)?ref\(\s*(?:(['"])[^'"]+\1\s*,\s*)?(['"])[^'"]+\2"""
    r"""(?:\s*,\s*(?:v|version)\s*=\s*"""
    r"""(?:[0-9]+|'[A-Za-z0-9_]+'|"[A-Za-z0-9_]+"))?"""
    r"""\s*\)\s*(?:\}\})?\s*""",
    re.ASCII,
)

# A warn_if or error_if dbt renders into the test's SQL: its default
# (`!= 0`) or a comparison of the count with a number, in ASCII digits and
# spaces, since Python's \d and \s also match other scripts'.
COUNT_COMPARISON = re.compile(
    r"[ \t\r\n]*(=|==|!=|<>|<|<=|>|>=)[ \t\r\n]*[0-9]{1,18}[ \t\r\n]*"
)

# What may not appear in an accepted_values value's text. Pinned
# dbt-adapters renders each value as '{{ value }}' with no escaping, so a
# quote ends the literal, a backslash can escape the closing quote, and
# control characters (C0, DEL, C1) are unsafe in a literal.
# Pinned dbt-core also renders every test kwarg again at compile time, list
# entries included (add_rendered_test_kwargs in clients/jinja.py), so a `{`
# starts Jinja whose output the manifest does not hold, and a `(` may be an
# implicit var(), ref(), env_var(), source() or doc() call dbt wraps in {{ }}.
UNSAFE_LITERAL = re.compile(r"['\\{(\x00-\x1f\x7f-\x9f]")

# The arguments each built-in's macro takes, from its signature in pinned
# dbt-core's tests/generic/builtin.sql. Any other kwarg is not dbt's.
BUILT_IN_ARGUMENTS = {
    "unique": frozenset(("model", "column_name")),
    "not_null": frozenset(("model", "column_name")),
    "accepted_values": frozenset(("model", "column_name", "values", "quote")),
    "relationships": frozenset(("model", "column_name", "to", "field")),
}

# A string pinned dbt-core wraps in {{ }} and renders as an implicit call
# (looks_like_func in add_rendered_test_kwargs), here across lines too.
IMPLICIT_CALL = re.compile(r"\s*(env_var|ref|var|source|doc)\s*\(.+\)\s*$", re.DOTALL)

# The model kwarg as pinned dbt-core's test builder writes it for a test of a
# model (build_model_str in parser/generic_test_builders.py).
MODEL_ARGUMENT = re.compile(
    r"\{\{ get_where_subquery\(ref\('([^'\\{}]+)'(?:, version='([^'\\{}]+)')?\)\) \}\}"
)


def literal_values(values: object) -> bool:
    """Whether accepted_values' values each render inside their quotes, as
    written: a list of text, integers and floats, never booleans, whose text
    has no UNSAFE_LITERAL character."""
    return isinstance(values, list) and all(
        type(value) in (str, int, float) and not UNSAFE_LITERAL.search(str(value))
        for value in values
    )


def rendered_as_written(value: object) -> bool:
    """Whether dbt's compile-time render of a test kwarg leaves it as the
    manifest holds it: no text at any depth starts Jinja (`{`) or reads as an
    implicit call."""
    if isinstance(value, str):
        return "{" not in value and not IMPLICIT_CALL.match(value)
    if isinstance(value, list):
        return all(rendered_as_written(item) for item in value)
    if isinstance(value, Mapping):
        return all(rendered_as_written(item) for item in value.values())
    return True


def resolved_target(target: str) -> bool:
    """Whether a relationships `to` is a ref() or source() with no Jinja in
    it beyond the {{ }} that may wrap the whole call."""
    inner = re.sub(r"^\s*\{\{|\}\}\s*$", "", target)
    return "{" not in inner and "}" not in inner


# An adapter type as dbt writes it in manifest metadata.adapter_type.
ADAPTER_TYPE = re.compile(r"[a-z][a-z0-9_]*")


def _manifest_adapter(manifest: Artifact) -> object:
    metadata = manifest.get("metadata")
    return metadata.get("adapter_type") if isinstance(metadata, Mapping) else None


def stock_packages(manifest: Artifact) -> frozenset[str]:
    """The packages whose macros are stock: dbt, and the installed adapter's
    own package dbt_<metadata.adapter_type>,
    pinned code from dbt Labs or the adapter's maintainers. Every other
    package, the root project included, is not."""
    adapter = _manifest_adapter(manifest)
    if isinstance(adapter, str) and ADAPTER_TYPE.fullmatch(adapter):
        return frozenset(("dbt", f"dbt_{adapter}"))
    return frozenset(("dbt",))


@dataclass(frozen=True)
class TrustedTest:
    """A test whose whole read set the manifest proves, and so who may see
    its failure count, message, arguments and dbt id."""

    # Every dataset behind every node the test reads.
    datasets: tuple[str, ...]
    # The column its macro reads, as the catalog spells it.
    column: str
    rule: int = TEST_SCOPE_RULE


def trusted_test(
    manifest: Artifact,
    test: DbtTest,
    scope_of: Callable[[object], tuple[str, ...]],
    columns_of: Callable[[str], Sequence[Node]],
    target: str | None,
) -> TrustedTest | None:
    """A test gets details only when the manifest positively proves its
    whole read set; every other test answers at status. All of these must
    hold:

    1. Built-in: test_metadata names unique, not_null, accepted_values or
       relationships, in namespace null or dbt.
    2. Stock dispatch chain: the test runs only stock macros, of package dbt
       or the installed adapter's own package (stock_packages), and no macro
       outside them is named test_<name>, a STOCK_TEST_MACROS name, any of
       them dispatched (`<x>__<name>`), or a test materialization
       (materialization_test_<adapter>).
    3. Simple config: no where, count(*) as fail_calc, no sql_header,
       materialized test, a numeric limit or none, failures not stored (the
       stored table is built through adapter macros outside dbt) and, for
       accepted_values, quote true and every value literal_values. warn_if
       and error_if, when present, are a comparison of the count with a
       number (COUNT_COMPARISON), since dbt renders them as SQL; an explicit
       null renders as the text None, not as dbt's default. dbt renders
       every kwarg again at compile time, so the kwargs are only those the
       built-in's macro takes (BUILT_IN_ARGUMENTS), model is the one dbt
       writes for this model (MODEL_ARGUMENT), `to` has no Jinja inside its
       call, and no other kwarg holds Jinja or an implicit call
       (rendered_as_written).
    4. Effective column: the top-level column_name, or the column_name kwarg
       when it is null, which the kwarg must otherwise match, is exactly one
       column the catalog holds on the model, matched case-folded, with no
       pii or hidden flag and no private declaration. Both spellings are a
       simple ASCII identifier (SQL_IDENTIFIER).
    5. Relationships: `to` is a ref() or source() dbt resolved into exactly
       one dependency, a project model or a source with a scope and nothing
       private, with no ref() keyword argument but a literal version
       (LITERAL_REF), and `field` is a simple ASCII identifier and one of
       its catalog columns, as in 4.
    6. Complete visibility: every node in depends_on.nodes, the model's own
       included, has a scope (scope_of); the scope is all of them.
    7. Plain relations: every node in depends_on.nodes, sources and models
       alike, has a relation_name of one to three parts, each a plain
       identifier or a part in the adapter's own quotes
       (relation_in_target), since dbt writes each relation's parts into
       the SQL unescaped. A node without one stays opaque.
    8. One database: every node in depends_on.nodes, the tested model
       included, is in the warehouse's own database as named by the dbt
       target. The database field and the first part of a three-part
       relation_name must spell the same name. The adapter resolves that
       name with its quote state to compare it with the target
       (relation_in_target). A missing target leaves the test at status.

    scope_of gives a manifest node's scope, or () for none; columns_of gives
    the catalog columns of a table node, by its id case-folded."""
    node = manifest["nodes"].get(test.id)
    if not isinstance(node, Mapping) or test.kind != "generic":
        return None
    metadata, config = node.get("test_metadata"), node.get("config")
    depends_on = node.get("depends_on")
    if not (
        isinstance(metadata, Mapping)
        and isinstance(config, Mapping)
        and isinstance(depends_on, Mapping)
    ):
        return None
    name, kwargs = metadata.get("name"), metadata.get("kwargs")
    # 1. Built-in.
    if (
        name not in BUILT_IN_TESTS
        or metadata.get("namespace") not in (None, "dbt")
        or test.test_name != name
        or test.namespace is not None
        or not isinstance(kwargs, Mapping)
    ):
        return None
    # 2. Stock dispatch chain.
    used, macros = depends_on.get("macros"), manifest.get("macros")
    stock = stock_packages(manifest)
    prefixes = tuple(f"macro.{package}." for package in stock)
    if (
        not isinstance(used, list)
        or f"macro.dbt.test_{name}" not in used
        or not all(isinstance(key, str) and key.startswith(prefixes) for key in used)
        or not isinstance(macros, Mapping)
    ):
        return None
    overridable = (f"test_{name}", *STOCK_TEST_MACROS)
    for defined in macros.values():
        if not isinstance(defined, Mapping):
            return None
        package, spelled = defined.get("package_name"), defined.get("name")
        if not isinstance(package, str) or not isinstance(spelled, str):
            return None
        if package not in stock and (
            spelled.startswith("materialization_test_")
            or any(
                spelled == macro or spelled.endswith(f"__{macro}")
                for macro in overridable
            )
        ):
            return None
    # 3. Simple config.
    limit = config.get("limit")
    if (
        config.get("where") not in (None, "")
        or config.get("fail_calc") != "count(*)"
        or config.get("sql_header") not in (None, "")
        or config.get("materialized") != "test"
        or not (limit is None or type(limit) in (int, float))
        or config.get("store_failures") not in (None, False)
        or not all(
            field not in config
            or (
                isinstance(config[field], str)
                and COUNT_COMPARISON.fullmatch(config[field])
            )
            for field in ("warn_if", "error_if")
        )
        or (
            name == "accepted_values"
            and (
                kwargs.get("quote", True) is not True
                or not literal_values(kwargs.get("values"))
            )
        )
        or not set(kwargs) <= BUILT_IN_ARGUMENTS[name]
        or not all(
            rendered_as_written(value)
            for key, value in kwargs.items()
            if key not in ("model", "to")
        )
        or (isinstance(kwargs.get("to"), str) and not resolved_target(kwargs["to"]))
    ):
        return None
    # 6. Complete visibility, and the model's own manifest node.
    dependencies = depends_on.get("nodes")
    if not isinstance(dependencies, list) or not dependencies:
        return None
    parts = [scope_of(dependency) for dependency in dependencies]
    if not all(parts):
        return None
    # 7 and 8. Plain relations in the adapter's own quotes and database.
    adapter = _manifest_adapter(manifest)
    for dependency in dependencies:
        found_node = manifest["nodes"].get(dependency) or manifest.get(
            "sources", {}
        ).get(dependency)
        if not isinstance(found_node, Mapping) or not relation_in_target(
            adapter, found_node.get("relation_name"), found_node.get("database"), target
        ):
            return None
    own = [
        manifest["nodes"][key]
        for key in dependencies
        if key in manifest["nodes"]
        and manifest["nodes"][key].get("resource_type") == "model"
        and dbt_model_id(str(manifest["nodes"][key].get("name"))) == test.model_id
    ]
    if len(own) != 1 or private_metadata(own[0]):
        return None
    # 3. The model kwarg is dbt's own for this model.
    spelled_model = kwargs.get("model")
    model = (
        MODEL_ARGUMENT.fullmatch(spelled_model)
        if isinstance(spelled_model, str)
        else None
    )
    if (
        model is None
        or model.group(1) != own[0].get("name")
        or (model.group(2) is not None and model.group(2) != str(own[0].get("version")))
    ):
        return None

    def catalog_column(table: str, spelled: object, declared: object) -> str | None:
        """The one catalog column of table that spelled names, case-folded,
        when the catalog spells it as a simple ASCII identifier, as the api
        requires of the attested column, and nothing marks it or its
        declaration private."""
        if not isinstance(spelled, str):
            return None
        found = [
            column
            for column in columns_of(table.casefold())
            if column.name.casefold() == spelled.casefold()
        ]
        if (
            len(found) != 1
            or not SQL_IDENTIFIER.fullmatch(found[0].name)
            or any(
                found[0].attrs.get(flag, False) is not False
                for flag in ("pii", "hidden")
            )
        ):
            return None
        for key, column in (declared if isinstance(declared, Mapping) else {}).items():
            named = column.get("name", key) if isinstance(column, Mapping) else key
            if str(named).casefold() == found[0].name.casefold() and (
                not isinstance(column, Mapping) or private_metadata(column)
            ):
                return None
        return found[0].name

    # 4. Effective column, a simple identifier both as the top-level
    # column_name and as the kwarg, since dbt writes it into the SQL as it is.
    argument = test.column_argument
    if (
        argument is None
        or not SQL_IDENTIFIER.fullmatch(argument)
        or (
            test.column_name is not None
            and (
                not SQL_IDENTIFIER.fullmatch(test.column_name)
                or test.column_name.casefold() != argument.casefold()
            )
        )
    ):
        return None
    column = catalog_column(
        test.model_id, test.column_name or argument, own[0].get("columns")
    )
    if column is None:
        return None
    # 5. Relationships.
    if name == "relationships":
        to, field = kwargs.get("to"), kwargs.get("field")
        if not isinstance(to, str) or not (
            isinstance(field, str) and SQL_IDENTIFIER.fullmatch(field)
        ):
            return None
        found: list[tuple[str, Artifact]]
        if (ref := ARGUMENT_REF.fullmatch(to)) and LITERAL_REF.fullmatch(to):
            found = [
                (dbt_model_id(ref.group(3)), manifest["nodes"][key])
                for key in dependencies
                if key in manifest["nodes"]
                and manifest["nodes"][key].get("resource_type") == "model"
                and manifest["nodes"][key].get("name") == ref.group(3)
            ]
        elif source := ARGUMENT_SOURCE.fullmatch(to):
            found = [
                (
                    raw_table_id(
                        manifest["sources"][key]["schema"],
                        manifest["sources"][key]["identifier"],
                    ),
                    manifest["sources"][key],
                )
                for key in dependencies
                if key in manifest["sources"]
                and manifest["sources"][key].get("source_name") == source.group(2)
                and manifest["sources"][key].get("name") == source.group(4)
            ]
        else:
            return None
        if (
            len(found) != 1
            or private_metadata(found[0][1])
            or catalog_column(found[0][0], field, found[0][1].get("columns")) is None
        ):
            return None
    scope = tuple(sorted({dataset for part in parts for dataset in part}))
    return TrustedTest(scope, column) if scope_fits_column(scope) else None


def scopes_of_tests(
    manifest: Artifact,
    graph: Graph,
    scopes: Mapping[str, tuple[str, ...]],
    tests: Iterable[DbtTest],
    *,
    target: str | None,
) -> dict[str, TrustedTest]:
    """Each test trusted_test trusts, with its scope and its attested
    column: who may see its failure count, message, arguments and dbt id. A
    dependency's scope is a project model's whole scope (model_dataset_scope,
    ancestors included) or a source's datasets; an unknown node, a model in
    another package or without a scope, and a hidden source or one in no
    dataset have none. target is the warehouse's own database
    (dbt_target_database); every node a test reads must be in it. Every
    other test answers at status."""
    project = manifest["metadata"]["project_name"]
    models = {
        key: dbt_model_id(node["name"])
        for key, node in manifest["nodes"].items()
        if node["resource_type"] == "model" and node["package_name"] == project
    }
    sources: dict[str, tuple[str, ...]] = {}
    for key, source in manifest["sources"].items():
        node = graph.nodes.get(raw_table_id(source["schema"], source["identifier"]))
        if node is not None and node.attrs.get("hidden") is not True:
            sources[key] = tuple(node.datasets)
    # The catalog's columns of each table that no flag keeps private, by the
    # table's id case-folded: dlt and dbt may spell a raw table in other
    # capitals.
    private_tables = {
        key.casefold()
        for key, node in graph.nodes.items()
        if any(node.attrs.get(flag, False) is not False for flag in ("pii", "hidden"))
    }
    columns: dict[str, list[Node]] = defaultdict(list)
    for edge in graph.edges:
        child = graph.nodes.get(edge.child_id)
        if (
            edge.edge_type == "contains"
            and child is not None
            and child.kind in ("dbt_column", "raw_column")
            and edge.parent_id.casefold() not in private_tables
        ):
            columns[edge.parent_id.casefold()].append(child)

    def scope_of(dependency: object) -> tuple[str, ...]:
        if not isinstance(dependency, str):
            return ()
        if dependency in models:
            return scopes.get(models[dependency], ())
        return sources.get(dependency, ())

    def columns_of(table: str) -> Sequence[Node]:
        return columns.get(table, ())

    proven: dict[str, TrustedTest] = {}
    for test in tests:
        trusted = trusted_test(manifest, test, scope_of, columns_of, target)
        if trusted is not None:
            proven[test.id] = trusted
    return proven


def physical_model_dataset_scope(
    manifest: Artifact, graph: Graph, dialect: str, *, unproved: Collection[str] = ()
) -> dict[str, tuple[str, ...]]:
    """Require exact proof of declared relation access at each transitive model."""
    return model_dataset_scope(
        manifest, graph, physical_dialect=dialect, unproved=unproved
    )
