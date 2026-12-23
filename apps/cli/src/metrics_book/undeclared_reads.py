"""The columns a query reads from a table whose YAML does not declare them.

Column lineage follows the values a model outputs, and stops where it cannot
trace one. This follows every column a query names, in a filter, a join or an
expression no lineage can cross too, back through each `select *` to the table
it comes from. That is where an undeclared column passes unseen: `select *`
over a source carries it at run time, and no YAML says it is there.
"""

from collections.abc import Collection, Iterator, Mapping

from sqlglot import exp
from sqlglot.errors import SqlglotError
from sqlglot.optimizer.normalize_identifiers import normalize_identifiers
from sqlglot.optimizer.scope import Scope, ScopeType, traverse_scope, walk_in_scope

# (relation, column), the relation as the schema writes it.
Read = tuple[str, str]
Reads = frozenset[Read]
NOTHING: Reads = frozenset()


def undeclared_reads(
    parsed: exp.Expr,
    schema: Mapping[str, Mapping[str, str]],
    open_relations: Collection[str],
    partial: Collection[str],
    dialect: str,
) -> tuple[Read, ...]:
    """Each column the query reads from one of `open_relations` that `schema`
    does not list for it. A bare name that more than one of them may hold is
    given for each. Left out are a name the query makes itself, and a bare name
    another relation in reach holds or, being `partial` or unknown to the
    schema, may hold."""
    try:
        query = normalize_identifiers(parsed.copy(), dialect)
        scopes = _scopes(query)
    except SqlglotError:
        return ()
    names = {_parts(exp.to_table(r, dialect=dialect), dialect): r for r in schema}
    resolver = _Resolver(
        names, schema, frozenset(open_relations), frozenset(partial), dialect
    )
    found: dict[Read, None] = {}
    for scope in scopes:
        for column in _columns(scope):
            found |= dict.fromkeys(sorted(resolver.read(scope, column)))
    return tuple(found)


def _parts(table: exp.Table, dialect: str) -> tuple[str, ...]:
    return tuple(p.name for p in normalize_identifiers(table, dialect).parts)


def _scopes(query: exp.Expr) -> list[Scope]:
    """Every query in the statement. sqlglot gives none for a query inside a
    table function's arguments, so each of those is read on its own."""
    found = traverse_scope(query)
    known = {id(scope.expression) for scope in found}
    for inner in query.find_all(exp.Select):
        if id(inner) not in known:
            found += (alone := traverse_scope(inner))
            known.update(id(scope.expression) for scope in alone)
    return found


def _columns(scope: Scope) -> Iterator[exp.Column]:
    """The columns this query names itself, less those of a query inside it."""
    for node in walk_in_scope(scope.expression):
        if (
            isinstance(node, exp.Column)
            and not isinstance(node.this, exp.Star)
            # `* exclude (a)` names a column to leave it out.
            and node.arg_key != "except_"
        ):
            yield node


def _around(scope: Scope) -> Scope | None:
    """The query whose tables this one may read too: only a subquery in an
    expression sees them. A CTE or a query in `from` does not."""
    inner = scope.scope_type in (ScopeType.SUBQUERY, ScopeType.SET_OPERATION)
    return scope.parent if inner else None


def _alias_read(scope: Scope, column: exp.Column) -> bool:
    """Whether a bare name reads an alias of the same select, as `order by` may.
    Inside the item that makes the alias it can only be a table's column."""
    query = scope.expression
    if not isinstance(query, exp.Select):
        return False
    made = [item for item in query.selects if item.alias_or_name == column.name]
    return bool(made) and not any(
        node is column for item in made for node in item.walk()
    )


class _Resolver:
    def __init__(
        self,
        names: Mapping[tuple[str, ...], str],
        schema: Mapping[str, Mapping[str, str]],
        open_relations: frozenset[str],
        partial: frozenset[str],
        dialect: str,
    ) -> None:
        self.names = names
        self.open = open_relations
        self.partial = partial
        self.listed = {
            relation: {
                normalize_identifiers(exp.to_identifier(name), dialect).name
                for name in columns
            }
            for relation, columns in schema.items()
        }

    def read(self, scope: Scope, column: exp.Column) -> Reads:
        parts = [part.name for part in column.parts]
        if len(parts) > 1:
            inside: Scope | None = scope
            while inside is not None:
                # `t.column`, `t.column.field` and `schema.t.column`.
                for at in (0, len(parts) - 2):
                    source = inside.sources.get(parts[at])
                    if source is not None:
                        return self.through(source, parts[at + 1]) or NOTHING
                inside = _around(inside)
        # A bare name, or a field of a bare name.
        if _alias_read(scope, column):
            return NOTHING
        nearest: Reads = NOTHING
        inside = scope
        while inside is not None:
            found: Reads = NOTHING
            for _, source in inside.selected_sources.values():
                reads = self.through(source, parts[0])
                if reads is None:
                    return NOTHING
                found |= reads
            nearest = nearest or found
            inside = _around(inside)
        return nearest

    def through(
        self, source: exp.Expr | Scope, name: str, path: tuple[int, ...] = ()
    ) -> Reads | None:
        """What `name` read from `source` comes from: the undeclared columns it
        may be, nothing when the source does not hold it, or None when the
        source holds it under a declaration or makes it."""
        if isinstance(source, exp.Table):
            relation = self.names.get(tuple(part.name for part in source.parts))
            if relation is None or relation in self.partial:
                return None
            if name in self.listed[relation]:
                return None
            return frozenset({(relation, name)}) if relation in self.open else NOTHING
        # A recursive CTE reads itself.
        if not isinstance(source, Scope) or id(source) in path:
            return NOTHING
        path = (*path, id(source))
        query = source.expression
        if isinstance(query, exp.SetOperation):
            return self._union(source, query, name, path)
        if isinstance(query, exp.Select):
            return self._select(source, query, name, path)
        columns = _listed(query)
        return NOTHING if columns and name not in columns else None

    def _union(
        self, scope: Scope, query: exp.SetOperation, name: str, path: tuple[int, ...]
    ) -> Reads | None:
        sides = [self.through(s, name, path) for s in scope.set_operation_scopes]
        # The first query names the output, unless the two match by name.
        if not query.args.get("by_name") and sides and sides[0] is None:
            return None
        found = NOTHING.union(*(side for side in sides if side))
        if not found and any(side is None for side in sides):
            return None
        return found

    def _select(
        self, scope: Scope, query: exp.Select, name: str, path: tuple[int, ...]
    ) -> Reads | None:
        found: Reads = NOTHING
        for item in query.selects:
            if not item.is_star:
                if item.alias_or_name == name:
                    return None
                continue
            star = item.this if isinstance(item, exp.Column) else item
            if any(name == each.alias for each in star.args.get("replace") or ()):
                return None
            if any(name == each.alias for each in star.args.get("rename") or ()):
                return None
            if any(name == each.name for each in star.args.get("except_") or ()):
                continue
            table = item.table if isinstance(item, exp.Column) else ""
            for alias, (_, source) in scope.selected_sources.items():
                if table and alias != table:
                    continue
                reads = self.through(source, name, path)
                if reads is None:
                    return None
                found |= reads
        return found


def _listed(query: exp.Expr) -> list[str]:
    """The names `as t(a, b)` gives what a table function or a list returns."""
    alias = query.args.get("alias")
    return [c.name for c in alias.columns] if isinstance(alias, exp.TableAlias) else []
