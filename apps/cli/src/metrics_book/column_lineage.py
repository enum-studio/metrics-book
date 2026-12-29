"""Column lineage of dbt models, traced over their compiled SQL: with sqlglot, and
only as far as `column_proof`, a second reading of the same query, agrees."""

import logging
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass, replace
from typing import Literal

from sqlglot import exp
from sqlglot.errors import ParseError, SqlglotError
from sqlglot.lineage import Node, lineage
from sqlglot.optimizer.normalize_identifiers import normalize_identifiers
from sqlglot.optimizer.qualify import qualify
from sqlglot.optimizer.scope import Scope, build_scope, traverse_scope
from sqlglot.schema import MappingSchema

from metrics_book.column_proof import (
    STUMBLED,
    STUMBLES,
    ColumnReader,
    Proof,
    not_understood,
    parts_of,
    relation_parts,
)
from metrics_book.undeclared_reads import undeclared_reads

EdgeType = Literal["pass_through", "rename", "transformation"]

# A chain of hops has the type of its strongest hop.
_STRENGTH: dict[str, int] = {
    "pass_through": 0,
    "rename": 1,
    "same_value": 2,
    "transformation": 3,
}
# A hop through lower, upper, trim, cast or coalesce of one column: its value
# is still the column's, so a declassify across it does not count. Outside the
# tracer it is a transformation.
_SameValue = Literal["same_value"]
_Hop = EdgeType | _SameValue

_Parents = dict[tuple[str, str], _Hop]


@dataclass(frozen=True)
class CompiledModel:
    name: str
    relation: str
    compiled_sql: str
    columns: Sequence[str]


@dataclass(frozen=True)
class ColumnEdge:
    model: str
    column: str
    parent_relation: str
    parent_column: str
    edge_type: EdgeType
    # The value reaches the column unchanged, renamed, or only through lower,
    # upper, trim, cast or coalesce of the parent column.
    same_value: bool = False


@dataclass(frozen=True)
class UnresolvedColumn:
    model: str
    column: str
    reason: str


@dataclass(frozen=True)
class ColumnTrace:
    edges: list[ColumnEdge]
    unresolved: list[UnresolvedColumn]


@dataclass(frozen=True)
class ModelTrace:
    """One model traced: what its query outputs, what it reads, and how.

    `columns` holds the names the query outputs, or None when they cannot all
    be named: the SQL does not parse, or a `*` reads a relation the schema
    does not describe in full. `relations` holds each relation the query
    reads, written as the schema writes it, or dotted when the schema does
    not hold it; a table function is written `<function>`. `undeclared` holds
    each column the query reads, anywhere in it, from an open relation the
    schema does not list it for, as (relation, column).
    """

    columns: tuple[str, ...] | None
    relations: tuple[str, ...]
    edges: tuple[ColumnEdge, ...]
    unresolved: tuple[UnresolvedColumn, ...]
    reason: str = ""
    undeclared: tuple[tuple[str, str], ...] = ()


@dataclass(frozen=True)
class _Relation:
    """All a trace can learn about one relation it reads."""

    name: str
    # In order, because a `*` outputs them in order.
    columns: tuple[tuple[str, str], ...]
    partial: bool
    open: bool
    in_order: bool


@dataclass(frozen=True)
class _Kept:
    model: CompiledModel
    dialect: str
    relations: tuple[_Relation, ...]
    trace: ModelTrace


class KeptTraces:
    """Each model's last trace, used again only while every input is equal.

    A trace is kept only when sqlglot was given nothing but the relations in
    `_Kept.relations`, so it cannot depend on anything the comparison leaves
    out. The values themselves are compared, not a hash: the compiled SQL, the
    column names asked for, the dialect, and each relation's columns, their
    types and order. Policy tags are no input of a trace and are not kept:
    the caller reads them from the manifest on every run.

    It lives in the memory of one process, so the core's and sqlglot's
    versions cannot change under it, and no other process can write to it. It
    holds one trace per kind and model name, so versions of one dbt model
    replace each other's and are traced every time.
    """

    def __init__(self) -> None:
        self._kept: dict[tuple[str, str], _Kept] = {}
        self.traced = 0
        self.reused = 0

    def find(
        self,
        kind: str,
        model: CompiledModel,
        dialect: str,
        known: "_Known",
    ) -> ModelTrace | None:
        kept = self._kept.get((kind, model.name))
        if (
            kept is not None
            and known.unambiguous
            and kept.model == _fixed(model)
            and kept.dialect == dialect
            and kept.relations == known.describe(r.name for r in kept.relations)
        ):
            self.reused += 1
            return kept.trace
        self.traced += 1
        return None

    def keep(
        self,
        kind: str,
        model: CompiledModel,
        dialect: str,
        relations: tuple[_Relation, ...] | None,
        trace: ModelTrace,
    ) -> None:
        if relations is None:
            self._kept.pop((kind, model.name), None)
        else:
            self._kept[kind, model.name] = _Kept(
                _fixed(model), dialect, relations, trace
            )


def _fixed(model: CompiledModel) -> CompiledModel:
    return replace(model, columns=tuple(model.columns))


class _Known:
    """The relations a trace may read, and which of them one query reads."""

    def __init__(
        self,
        schema: Mapping[str, Mapping[str, str]],
        dialect: str,
        partial: Collection[str] = (),
        open_relations: Collection[str] = (),
        in_order: Collection[str] = (),
    ) -> None:
        self.schema = schema
        self.dialect = dialect
        self.partial = partial
        self.open_relations = open_relations
        self.in_order = in_order
        self.names = {relation_parts(r, dialect): r for r in schema}
        # Two spellings of one relation, or names of different depths, make
        # sqlglot's answer depend on the whole schema.
        self.unambiguous = (
            len(self.names) == len(schema) and len({len(p) for p in self.names}) == 1
        )

    def describe(self, relations: Iterable[str]) -> tuple[_Relation, ...] | None:
        found = []
        for name in relations:
            columns = self.schema.get(name)
            if columns is None:
                return None
            found.append(
                _Relation(
                    name,
                    tuple(columns.items()),
                    name in self.partial,
                    name in self.open_relations,
                    name in self.in_order,
                )
            )
        return tuple(found)

    def read_by(self, parsed: exp.Expr) -> tuple[_Relation, ...] | None:
        """The relations a query reads, when the schema holds each under its
        full name. None when it may read anything else: a table function, a
        relation the schema does not hold, or a name that is not fully
        qualified, which a new relation elsewhere could change the meaning of.
        """
        if not self.unambiguous or not isinstance(parsed, exp.Query):
            return None
        query = normalize_identifiers(parsed.copy(), self.dialect)
        ctes = {cte.alias_or_name.lower() for cte in query.find_all(exp.CTE)}
        read: dict[str, None] = {}
        for table in query.find_all(exp.Table):
            if not isinstance(table.this, exp.Identifier):
                return None
            relation = self.names.get(parts_of(table))
            if relation is not None:
                read[relation] = None
            elif len(table.parts) > 1 or table.name.lower() not in ctes:
                return None
        try:
            scopes = traverse_scope(query)
        except _FAILURES:
            return None
        # A CTE's name read where that CTE is not in scope is a relation's.
        for scope in scopes:
            for source in scope.sources.values():
                if isinstance(source, exp.Table) and parts_of(source) not in self.names:
                    return None
        return self.describe(read) if read else None


class _TraceError(Exception):
    """A column whose parents sqlglot cannot name; the message is the reason."""


# What tracing a query raises where it cannot: sqlglot a ValueError for a branch
# without the column and an AssertionError for a statement in a query's place, and
# Python a RecursionError for a query nested too deeply.
_FAILURES = (*STUMBLES, _TraceError, RecursionError)


class _Warnings(logging.Handler):
    def __init__(self) -> None:
        super().__init__(logging.WARNING)
        self.messages: list[str] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.messages.append(record.getMessage())


class _Tracer:
    def __init__(
        self,
        schema: Mapping[str, Mapping[str, str]],
        dialect: str,
        open_relations: Collection[str] = (),
        partial: Collection[str] = (),
        in_order: Collection[str] = (),
    ) -> None:
        self.dialect = dialect
        self.reader = ColumnReader(schema, dialect, partial, open_relations, in_order)
        # Relations whose schema may leave columns out, such as a dbt source
        # declaring only some: reading another of their columns is an edge.
        self.open_relations = frozenset(open_relations)
        self.schema = MappingSchema(dialect=dialect)
        self.relation_names: dict[tuple[str, ...], str] = {}
        for relation, columns in schema.items():
            table = normalize_identifiers(
                exp.to_table(relation, dialect=dialect), dialect
            )
            self.schema.add_table(table, dict(columns), dialect=dialect)
            self.relation_names[parts_of(table)] = relation

    def qualify(self, parsed: exp.Expr) -> exp.Expr:
        return qualify(
            parsed.copy(),
            schema=self.schema,
            dialect=self.dialect,
            validate_qualify_columns=False,
            identify=False,
        )

    def trace(
        self,
        model: CompiledModel,
        parsed: exp.Expr | None = None,
        statement: exp.Expr | None = None,
        proof: Proof | None = None,
    ) -> tuple[list[ColumnEdge], list[UnresolvedColumn]]:
        """`parsed` is the model's SQL already parsed, `statement` what `qualify`
        made of it, which this call may change, and `proof` its second reading.
        A column is traced only where the two readings agree."""
        try:
            if parsed is None:
                parsed = _parse(model.compiled_sql, self.dialect)
            if proof is None:
                proof = self.reader.read(parsed, model.compiled_sql)
            renamed = _renamed_relation(parsed)
            if renamed:
                raise _TraceError(renamed)
            if statement is None:
                statement = self.qualify(parsed)
            by_name = _by_name(statement)
            if by_name:
                raise _TraceError(by_name)
            _name_set_operation_branches(statement)
            scope = build_scope(statement)
            if scope is None:
                raise _TraceError("the compiled SQL is not a query")
        except _FAILURES as error:
            reason = f"the compiled SQL cannot be analysed: {_describe(error)}"
            return [], [UnresolvedColumn(model.name, c, reason) for c in model.columns]

        edges: list[ColumnEdge] = []
        unresolved: list[UnresolvedColumn] = []
        for column in model.columns:
            try:
                parents = self._column_parents(column, statement, scope)
                _agree(column, parents, proof)
            except _FAILURES as error:
                reason = _describe(error)
                unresolved.append(UnresolvedColumn(model.name, column, reason))
                continue
            edges.extend(
                ColumnEdge(
                    model.name,
                    column,
                    relation,
                    parent_column,
                    "transformation" if hop == "same_value" else hop,
                    hop != "transformation",
                )
                for (relation, parent_column), hop in sorted(parents.items())
            )
        return edges, unresolved

    def _column_parents(
        self, column: str, statement: exp.Expr, scope: Scope
    ) -> _Parents:
        # The statement is qualified already, and qualifying it again is not
        # idempotent: it reads `select a.id, id as b` as `id` being the alias
        # of the first item, and invents an edge. A scope makes lineage skip it.
        # lineage() logs a warning where it drops part of a column's parents,
        # such as a scalar subquery it cannot place. That column is unresolved.
        # Trimming copies the whole query at every step, only to label a node
        # with less SQL. Of a node's source, _parents_of reads the kind and a
        # table's name, which trimming never changes.
        warnings = _Warnings()
        logger = logging.getLogger("sqlglot")
        logger.addHandler(warnings)
        try:
            root = lineage(
                column,
                statement,
                self.schema,
                dialect=self.dialect,
                scope=scope,
                copy=False,
                trim_selects=False,
            )
        finally:
            logger.removeHandler(warnings)
        if warnings.messages:
            raise _TraceError(
                f"sqlglot dropped part of the column: {warnings.messages[0]}"
            )
        assert isinstance(root, Node)
        return self._parents_of(root, {})

    def _parents_of(self, node: Node, memo: dict[int, _Parents]) -> _Parents:
        cached = memo.get(id(node))
        if cached is not None:
            return cached
        # A whole row, a nested * or COLUMNS() reads columns lineage() does not
        # name, so the item may carry any of them.
        opaque = _opaque(node.expression, self.dialect)
        if opaque:
            raise _TraceError(opaque)
        if not node.downstream and _reads_columns(node.expression):
            raise _TraceError(
                f"{node.expression.sql()} reads a column lineage cannot place"
            )
        hop = _hop_type(node)
        columns_read = {
            column.sql(comments=False): column
            for column in node.expression.find_all(exp.Column)
        }
        found: _Parents = {}
        for child in node.downstream:
            if isinstance(child.source, exp.Placeholder) or child.name == "*":
                raise _TraceError(
                    f"{node.expression.sql()} reads a column of a table the "
                    "schema does not describe"
                )
            if isinstance(child.source, exp.Table) and not child.downstream:
                below: _Parents = {self._leaf(child, columns_read): "pass_through"}
            else:
                below = self._parents_of(child, memo)
            for key, below_type in below.items():
                edge_type = _stronger(hop, below_type)
                found[key] = _stronger(found.get(key, edge_type), edge_type)
        memo[id(node)] = found
        return found

    def _leaf(
        self, leaf: Node, columns_read: Mapping[str, exp.Column]
    ) -> tuple[str, str]:
        table = leaf.source
        assert isinstance(table, exp.Table)
        read = columns_read.get(leaf.name)
        if read is None:
            raise _TraceError(f"{leaf.name} is not a column the select item reads")
        column = read.name
        key = parts_of(table)
        relation = self.relation_names.get(key, ".".join(key))
        known = self.schema.find(table, raise_on_missing=False)
        if (
            known is not None
            and column not in known
            and relation not in self.open_relations
        ):
            raise _TraceError(f"{relation} has no column {column}")
        return relation, column


def column_edges(
    models: Sequence[CompiledModel],
    schema: Mapping[str, Mapping[str, str]],
    dialect: str,
    kept: KeptTraces | None = None,
    in_order: Collection[str] = (),
) -> ColumnTrace:
    """Traces each model's columns to the physical columns they read.

    `schema` maps a relation name, written as dbt's `relation_name` writes it,
    to its columns and their types. It must hold every relation the models
    read, or their `select *` cannot be expanded. `dialect` is the
    warehouse's `sql_dialect`. `in_order` names the relations whose columns the
    schema lists in the order the warehouse stores them.

    Returns a `ColumnTrace`: `edges` holds one `ColumnEdge` per physical
    parent column of each model column, and `unresolved` holds an
    `UnresolvedColumn(model, column, reason)` for each model column that
    cannot be traced: sqlglot and `column_proof` have to agree on it. Such a
    column has no edge, and neither has one traced in part, so a reader never
    takes a part for the whole. When the SQL does
    not parse or qualify, every column of that model is unresolved.

    A model whose SQL and relations equal those of its trace in `kept` is not
    traced again.
    """
    known = _Known(schema, dialect, in_order=in_order)
    whole: _Tracer | None = None
    edges: list[ColumnEdge] = []
    unresolved: list[UnresolvedColumn] = []
    for model in models:
        trace = kept.find("edges", model, dialect, known) if kept else None
        if trace is None:
            try:
                parsed = _parse(model.compiled_sql, dialect)
            except SqlglotError:
                parsed = None
            relations = known.read_by(parsed) if parsed else None
            if relations is None:
                whole = whole or _Tracer(schema, dialect, in_order=in_order)
                found = whole.trace(model, parsed)
            else:
                read = _Tracer(_described(relations), dialect, in_order=in_order)
                found = read.trace(model, parsed)
            trace = ModelTrace(None, (), tuple(found[0]), tuple(found[1]))
            if kept:
                kept.keep("edges", model, dialect, relations, trace)
        edges.extend(trace.edges)
        unresolved.extend(trace.unresolved)
    return ColumnTrace(edges, unresolved)


def _parse(sql: str, dialect: str) -> exp.Expr:
    try:
        parsed: exp.Expr = exp.maybe_parse(sql, dialect=dialect)
    except RecursionError as error:
        raise SqlglotError(_TOO_DEEP) from error
    except SqlglotError:
        raise
    except STUMBLES as error:
        raise SqlglotError(STUMBLED) from error
    return parsed


def _described(relations: Iterable[_Relation]) -> dict[str, dict[str, str]]:
    return {relation.name: dict(relation.columns) for relation in relations}


def trace_model(
    model: CompiledModel,
    schema: Mapping[str, Mapping[str, str]],
    dialect: str,
    partial: Collection[str] = (),
    open_relations: Collection[str] = (),
    kept: KeptTraces | None = None,
) -> ModelTrace:
    """Traces every column `model.columns` names and every column its query
    outputs, as `column_edges` does. `partial` names the relations of
    `schema` whose column list may be incomplete, so a `*` over one of them
    cannot name what it outputs. A column read from one of `open_relations`
    that the schema does not list is still an edge. A model whose SQL, names
    and relations equal those of its trace in `kept` is not traced again."""
    known = _Known(schema, dialect, partial, open_relations)
    trace = kept.find("model", model, dialect, known) if kept else None
    if trace is not None:
        return trace
    try:
        parsed = _parse(model.compiled_sql, dialect)
    except SqlglotError as error:
        reason = f"the compiled SQL cannot be analysed: {_describe(error)}"
        return ModelTrace(
            None,
            ("<unparsed>",),
            (),
            tuple(UnresolvedColumn(model.name, c, reason) for c in model.columns),
            reason,
        )
    read = known.read_by(parsed)
    # Given only the relations it reads, a trace costs the same in a large
    # project as in a small one, and can depend on no other relation.
    trace = _trace_parsed(
        model,
        parsed,
        schema if read is None else _described(read),
        dialect,
        partial,
        open_relations,
    )
    if kept:
        kept.keep("model", model, dialect, read, trace)
    return trace


def _trace_parsed(
    model: CompiledModel,
    parsed: exp.Expr,
    schema: Mapping[str, Mapping[str, str]],
    dialect: str,
    partial: Collection[str],
    open_relations: Collection[str],
) -> ModelTrace:
    tracer = _Tracer(schema, dialect, open_relations, partial)
    proof = tracer.reader.read(parsed, model.compiled_sql)
    ctes = {cte.alias_or_name.lower() for cte in parsed.find_all(exp.CTE)}
    relations: list[str] = []
    for table in parsed.find_all(exp.Table):
        if not isinstance(table.this, exp.Identifier):
            relations.append("<function>")
            continue
        if not table.args.get("db") and table.name.lower() in ctes:
            continue
        key = parts_of(normalize_identifiers(table.copy(), dialect))
        relations.append(tracer.relation_names.get(key, ".".join(key)))
    relations = list(dict.fromkeys(relations))
    unknown = [r for r in relations if r not in schema or r in partial]
    starred = any(
        isinstance(star, exp.Star) and isinstance(star.parent, (exp.Select, exp.Column))
        for star in parsed.find_all(exp.Star)
    )
    outputs: list[str] | None = None
    statement: exp.Expr | None = None
    reason = ""
    duplicated: set[str] = set()
    try:
        unnamed = _unnamed_item(parsed)
    except _FAILURES as error:
        unnamed = f"the compiled SQL cannot be analysed: {_describe(error)}"
    if starred and unknown:
        reason = f"a * reads {unknown[0]}, whose columns are not all declared"
    elif not isinstance(parsed, exp.Query):
        reason = "the model is no select: write one that names each column"
    elif by_name := _by_name(parsed):
        reason = by_name
    elif unnamed:
        reason = unnamed
    else:
        try:
            statement = tracer.qualify(parsed)
            selects = statement.selects if isinstance(statement, exp.Query) else []
            if any(
                isinstance(item, exp.Star)
                or (isinstance(item, exp.Column) and isinstance(item.this, exp.Star))
                for item in selects
            ):
                reason = "a * reads a relation the schema does not describe"
            else:
                outputs, reason, duplicated = _output_names(
                    [item.alias_or_name for item in selects], dialect
                )
                if outputs is not None and not _same_names(outputs, proof):
                    outputs = None
                    reason = proof.doubt or "its outputs can be named in two ways"
        except _FAILURES as error:
            reason = f"the compiled SQL cannot be analysed: {_describe(error)}"
    names = list(model.columns)
    seen = {spelled(name, dialect) for name in names}
    for name in outputs or ():
        if spelled(name, dialect) not in seen:
            seen.add(spelled(name, dialect))
            names.append(name)
    edges, unresolved = tracer.trace(
        CompiledModel(model.name, model.relation, model.compiled_sql, names),
        parsed,
        statement,
        proof,
    )
    if duplicated:
        # The warehouse renames all but one of them, and which is which is
        # its own rule, so none of them is traced.
        unresolved += [
            UnresolvedColumn(model.name, name, reason)
            for name in names
            if spelled(name, dialect) in duplicated
            and not any(u.column == name for u in unresolved)
        ]
        edges = [e for e in edges if spelled(e.column, dialect) not in duplicated]
    undeclared: tuple[tuple[str, str], ...] = ()
    try:
        undeclared = undeclared_reads(
            parsed,
            {r: schema[r] for r in relations if r in schema},
            [r for r in relations if r in open_relations and r in schema],
            partial,
            dialect,
        )
    except _FAILURES as error:
        # What it reads is unknown, so no column of it counts as traced.
        outputs = None
        reason = f"the compiled SQL cannot be analysed: {_describe(error)}"
        edges = []
        unresolved = [UnresolvedColumn(model.name, name, reason) for name in names]
    return ModelTrace(
        None if outputs is None else tuple(outputs),
        tuple(relations),
        tuple(edges),
        tuple(unresolved),
        reason,
        undeclared,
    )


def _agree(column: str, parents: _Parents, proof: Proof) -> None:
    """Raises unless the second reading is sure of the column and names no origin
    that lineage() left out."""
    second = proof.column(column.lower())
    if second.doubt:
        raise _TraceError(second.doubt)
    first = {(relation, name.lower()) for relation, name in parents}
    if left_out := sorted(second.origins - first):
        read = ".".join(left_out[0])
        raise _TraceError(f"the SQL can be read two ways, and one reads {read} too")


def _same_names(outputs: Sequence[str], proof: Proof) -> bool:
    return proof.columns is not None and [name.lower() for name in outputs] == [
        column.name for column in proof.columns
    ]


def _output_names(
    names: list[str], dialect: str
) -> tuple[list[str] | None, str, set[str]]:
    """The query's output names, or None with why when two outputs share a
    name, which the warehouse renames by its own rule. The third item holds
    each shared name."""
    spellings = [spelled(name, dialect) for name in names]
    duplicated = {name for name in spellings if spellings.count(name) > 1}
    if duplicated:
        first = sorted(duplicated)[0]
        return None, f"two outputs are both named {first}", duplicated
    if any(not name for name in names):
        return None, "an output has no alias, so the warehouse names it", set()
    return names, "", set()


def _unnamed_item(query: exp.Expr) -> str:
    """Why the warehouse may name an output differently from sqlglot: a select
    item of the outer query that is neither a bare column, a * nor aliased.
    The warehouse names `email::varchar` `CAST(email AS VARCHAR)`, and sqlglot
    `email`. Empty when every item is named."""
    while isinstance(query, exp.SetOperation):
        query = query.left
    while isinstance(query, exp.Subquery):
        query = query.this
    if not isinstance(query, exp.Select):
        return ""
    for item in query.expressions:
        if isinstance(item, (exp.Alias, exp.Star)):
            continue
        if isinstance(item, exp.Column) and isinstance(
            item.this, (exp.Identifier, exp.Star)
        ):
            continue
        return f"{item.sql()} has no alias, so the warehouse names it"
    return ""


def _renamed_relation(query: exp.Expr) -> str:
    """Why a query's columns cannot be traced when a relation's alias renames
    its columns, `from customers as c(a, b)`: sqlglot reads `c.b` as the
    physical column b. Empty when no alias carries a column list."""
    for alias in query.find_all(exp.TableAlias):
        if alias.columns:
            return (
                f"the alias {alias.sql()} renames its relation's columns, "
                "which lineage cannot follow"
            )
    return ""


def _by_name(query: exp.Expr) -> str:
    """Why a query's columns cannot be traced when a set operation matches its
    branches by name; empty when none does."""
    for operation in query.find_all(exp.SetOperation):
        if operation.args.get("by_name"):
            return (
                "a set operation BY NAME matches its branches' columns by name, "
                "which lineage cannot follow"
            )
    return ""


def _opaque(item: exp.Expr, dialect: str) -> str:
    """Why a select item may carry a value lineage cannot name; empty when
    every node of it is understood.

    `not_understood` holds the list of what is."""
    stack: list[exp.Expr] = [item]
    while stack:
        node = stack.pop()
        if isinstance(node, (exp.Subquery, exp.Query)):
            # lineage() traces a scalar subquery's own select items, each
            # checked as it is reached; one it cannot place it warns about.
            continue
        reason = not_understood(item, node, dialect)
        if reason:
            return reason
        stack.extend(node.iter_expressions())
    return ""


def _reads_columns(item: exp.Expr) -> bool:
    return any(isinstance(node, exp.Column) for node in item.walk())


_TOO_DEEP = "the query is nested too deeply"


def _describe(error: Exception) -> str:
    if isinstance(error, RecursionError):
        return _TOO_DEEP
    if isinstance(error, (AttributeError, LookupError, TypeError)):
        return STUMBLED
    if isinstance(error, AssertionError):
        return "a statement stands in it where a query does"
    # A parse error's text quotes the SQL with terminal colours; keep the place.
    if isinstance(error, ParseError) and error.errors:
        first = error.errors[0]
        return f"{first['description']} at line {first['line']}, column {first['col']}"
    return str(error)


# The functions that leave a value what it was, for a declassify.
_SAME_VALUE: tuple[type[exp.Expr], ...] = (
    exp.Lower,
    exp.Upper,
    exp.Trim,
    exp.Cast,
    exp.TryCast,
    exp.Coalesce,
    exp.Paren,
)


def _hop_type(node: Node) -> _Hop:
    """How a node's select item derives from the columns it reads."""
    if isinstance(node.source, exp.SetOperation):
        return "pass_through"
    item = node.expression
    inner = item.this if isinstance(item, exp.Alias) else item
    if not isinstance(inner, exp.Column):
        return "same_value" if _same_value(inner) else "transformation"
    return "pass_through" if inner.name == item.alias_or_name else "rename"


def _same_value(item: exp.Expr) -> bool:
    """Whether an item is one column wrapped only in lower, upper, trim, cast
    or coalesce, every argument of which is that column or a literal."""
    columns = {column.sql(comments=False) for column in item.find_all(exp.Column)}
    if len(columns) != 1:
        return False
    for node in item.walk():
        if isinstance(node, _SAME_VALUE):
            if isinstance(node, exp.Trim) and node.args.get("expression"):
                return False
            continue
        if not isinstance(node, (exp.Column, exp.Identifier, exp.Literal)) and not (
            isinstance(node, (exp.DataType, exp.DataTypeParam))
        ):
            return False
    return True


def _name_set_operation_branches(query: exp.Expr) -> None:
    """Gives each branch's bare columns the names the set operation outputs.

    A union outputs the first branch's names, whatever the others call their
    columns, so `select id as k ... union all select customer_id ...` renames
    `customer_id` to `k` in its second branch. lineage() types a hop by
    comparing a column with its select item's name, so the item must carry the
    name the union gives it.
    """
    for operation in list(query.find_all(exp.SetOperation)):
        parent = operation.parent
        if isinstance(parent, exp.Subquery):
            parent = parent.parent
        if not isinstance(parent, exp.SetOperation):
            _name_branch(operation, [item.alias_or_name for item in operation.selects])


def _name_branch(branch: exp.Expr, names: Sequence[str]) -> None:
    if isinstance(branch, exp.SetOperation):
        _name_branch(branch.left, names)
        _name_branch(branch.right, names)
    elif isinstance(branch, exp.Subquery):
        _name_branch(branch.this, names)
    elif isinstance(branch, exp.Select):
        for item, name in zip(branch.expressions, names, strict=False):
            column = item.this if isinstance(item, exp.Alias) else item
            if isinstance(column, exp.Column) and item.alias_or_name != name:
                item.replace(exp.alias_(column.copy(), name))


def _stronger(first: _Hop, second: _Hop) -> _Hop:
    return first if _STRENGTH[first] >= _STRENGTH[second] else second


def spelled(name: str, dialect: str) -> str:
    """A column name as the dialect compares it, so that a name sqlglot gives
    back matches the one dbt reported."""
    return normalize_identifiers(exp.to_identifier(name), dialect).name
