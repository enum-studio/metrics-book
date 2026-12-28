"""Where a query's output columns can come from, read a second time.

`column_lineage` follows a column with sqlglot. This module reads the same query by
itself, and `column_lineage` trusts an origin only where the two agree. It has a
resolver of its own and uses none of `qualify`, sqlglot's scopes or `lineage`. What
both share, and so read wrongly together, is the parser, the rule for upper and lower
case, and `not_understood`, the list of expressions. `sql_words` checks the parser.

It is a list of the query shapes it understands, never of those it does not. A clause,
an argument, a relation or an expression that is not on the list is a doubt, and so is
a name that can mean two things. A column with a doubt counts as untraced. A new shape
goes on the list only with a test that runs it in the warehouse.

A column of a source or seed that no YAML declares carries no tag, so a name that may
also be such a column is no doubt. In a snapshot or a package model it is one.
"""

import re
from collections import Counter
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass, field, replace
from functools import cached_property, lru_cache

from sqlglot import exp
from sqlglot.errors import SqlglotError
from sqlglot.optimizer.normalize_identifiers import normalize_identifiers

from metrics_book.project.cloud_types import sql_rules
from metrics_book.sql_words import CORE, read_words

# (relation as the schema writes it, column in lower case).
Origin = tuple[str, str]
NOTHING: frozenset[Origin] = frozenset()
_NO_NAMES: frozenset[str] = frozenset()
_RENAME = "give one of them another name"
_BY_NAME = "name the columns instead"


@dataclass(frozen=True)
class ProvenColumn:
    """One output of a query: its name, or None where only the warehouse knows it,
    every table column its value can come from, and why that list may be wrong."""

    name: str | None
    origins: frozenset[Origin] = NOTHING
    doubt: str = ""


@dataclass(frozen=True)
class Proof:
    """A query's outputs in order, or None with why they cannot all be told."""

    columns: tuple[ProvenColumn, ...] | None
    doubt: str = ""
    # A * passed on a source's columns, and some of them may not be declared.
    open: bool = False
    # The same of a relation whose undeclared columns may carry a tag.
    partial: bool = False
    # Whether the outputs are known to stand in this order. YAML lists a table's
    # columns in an order of its own.
    ordered: bool = True
    # Each name two of its columns may have. DuckDB calls the second one id_1, a
    # column no query names, whoever reads the query from here on.
    twice: frozenset[str] = _NO_NAMES
    # Whether an output has a name this reader does not know, as `#2` has.
    unnamed: bool = False

    @cached_property
    def by_name(self) -> Mapping[str | None, list[ProvenColumn]]:
        found: dict[str | None, list[ProvenColumn]] = {}
        for column in self.columns or ():
            found.setdefault(column.name, []).append(column)
        return found

    def column(self, name: str) -> ProvenColumn:
        """What `name`, in lower case, reads from the query."""
        found = self.by_name.get(name)
        if not found:
            return ProvenColumn(
                name, doubt=self.doubt or f"the query outputs no {name}"
            )
        return _joined(name, found)

    def second(self, name: str) -> str:
        """The name whose second column may be called `name`; empty when none is."""
        base = name
        while (shorter := _NUMBER.sub("", base)) not in ("", base):
            base = shorter
            if base in self.twice:
                return base
        return ""


@dataclass(frozen=True)
class _Relation:
    alias: str
    output: Proof
    # The table itself, where the query reads one and not another query.
    table: str = ""
    # The columns its join merges into those of the relations before it.
    using: frozenset[str] = frozenset()

    @property
    def unsure(self) -> bool:
        """Whether it may hold a tagged column this reader does not know of."""
        output = self.output
        return output.columns is None or output.partial or output.unnamed

    def holds(self, name: str) -> bool:
        return name in self.output.by_name


@dataclass
class _Level:
    """One query's relations, as its items and the queries inside them see them."""

    relations: list[_Relation] = field(default_factory=list)
    # Every column a join merges, and every relation that only filters.
    merged: set[str] = field(default_factory=set)
    filters: list[str] = field(default_factory=list)
    # Why no column of this query can be told apart.
    doubt: str = ""

    def spoil(self, reason: str) -> None:
        self.doubt = self.doubt or reason


_With = Mapping[str, Proof]
_Levels = tuple[_Level, ...]

# The parts of each clause that move no value to an output, or that this reader
# follows. A part that is not here is a doubt.
_SELECT = frozenset(
    {"with_", "expressions", "from_", "joins", "where", "group", "having", "qualify"}
    | {"windows", "order", "limit", "offset", "distinct", "hint", "sample"}
)
_WRAPPED = frozenset({"this", "alias", "with_", "joins", "order", "limit", "offset"})
_SET_OPERATION = frozenset(
    {"this", "expression", "with_", "distinct", "order", "limit", "offset"}
)
_TABLE = frozenset({"this", "alias", "db", "catalog", "joins", "sample"})
_JOIN = frozenset({"this", "on", "using", "side", "kind", "method"})
_CTE = frozenset({"this", "alias", "materialized"})
_STAR = frozenset({"except_", "replace", "rename"})
_JOIN_KINDS = frozenset({"", "INNER", "OUTER", "CROSS", "SEMI", "ANTI"})

# How DuckDB names the second and later columns of one name.
_NUMBER = re.compile(r"_\d+$")
# A name a warehouse may make up for an item without an alias: DuckDB's is the item's
# text, and another's is f0_.
_MADE_UP = re.compile(r"\W|^\d|^f\d+_$")
_UNALIASED = "unnamed_subquery"


# What sqlglot raises on a query it does not know. One of our own is refused the same.
STUMBLES = (
    SqlglotError,
    ValueError,
    AssertionError,
    AttributeError,
    LookupError,
    TypeError,
)
STUMBLED = "the SQL parser fails on this query: write it another way"


class ColumnReader:
    """Reads queries over the relations of `schema`. `partial` and `open_relations`
    name those whose column list may be incomplete, as `trace_model` takes them.
    `in_order` names those listed in the order the warehouse stores them."""

    def __init__(
        self,
        schema: Mapping[str, Mapping[str, str]],
        dialect: str,
        partial: Collection[str] = (),
        open_relations: Collection[str] = (),
        in_order: Collection[str] = (),
    ) -> None:
        self.dialect = dialect
        self.aliases_unknown = dialect != CORE and sql_rules(dialect).aliases_unknown
        self.schema = schema
        self.in_order = frozenset(in_order)
        self.partial = frozenset(partial)
        self.open_relations = frozenset(open_relations)
        self.names: dict[tuple[str, ...], list[str]] = {}
        for relation in schema:
            self.names.setdefault(relation_parts(relation, dialect), []).append(
                relation
            )
        self.clocks: frozenset[str] = frozenset()

    def read(self, parsed: exp.Expr, sql: str) -> Proof:
        """`parsed` is what sqlglot's parser made of `sql`."""
        try:
            words = read_words(sql, parsed, self.dialect)
            if words.lost == "+":
                return Proof(None, "a + stands before a value: leave it out")
            if words.lost:
                why = "may be a column the parser does not see"
                cure = "write its relation before it, or quote it"
                return Proof(None, f"the word {words.lost} {why}: {cure}")
            self.clocks = words.clocks
            query = normalize_identifiers(parsed.copy(), self.dialect)
            return self._query(query, {}, (), by_name=True)
        except RecursionError:
            return Proof(None, "the query is nested too deeply")
        except STUMBLES:
            # sqlglot cannot write some of what it parses, `map {email: 1}` say.
            return Proof(None, STUMBLED)

    def _query(
        self, query: exp.Expr, ctes: _With, around: _Levels, by_name: bool
    ) -> Proof:
        """`by_name` says whether a reader names the query's outputs, or takes them
        by position."""
        if isinstance(query, exp.Query):
            ctes = self._with(query, ctes, around)
        if isinstance(query, exp.Subquery):
            extra = _unknown_part(query, _WRAPPED)
            if extra or query.args.get("joins"):
                return Proof(None, extra or "a join stands where a query does")
            return self._query(query.this, ctes, around, by_name)
        if isinstance(query, exp.SetOperation):
            return self._set_operation(query, ctes, around, by_name)
        if isinstance(query, exp.Select):
            return self._select(query, ctes, around, by_name)
        return Proof(None, f"{type(query).__name__.lower()} is not a select")

    def _with(self, query: exp.Query, ctes: _With, around: _Levels) -> _With:
        clause = query.args.get("with_")
        if clause is None:
            return ctes
        recursive = bool(clause.args.get("recursive"))
        names = [cte.alias.lower() for cte in clause.expressions]
        found = {
            name: output
            for name, output in ctes.items()
            # A recursive with may read a part that comes later.
            if not (recursive and name in names)
        }
        extra = _unknown_part(clause, frozenset({"expressions", "recursive"}))
        for cte, name in zip(clause.expressions, names, strict=True):
            doubt = extra or _unknown_part(cte, _CTE)
            if names.count(name) > 1:
                doubt = f"two parts of a with are named {name}: {_RENAME}"
            elif cte.args["alias"].columns:
                doubt = f"{name} renames its columns in brackets: rename them with as"
            if doubt:
                found[name] = Proof(None, doubt)
            elif recursive and isinstance(cte.this, exp.SetOperation):
                found[name] = self._recursive(cte.this, name, found, around)
            else:
                found[name] = self._query(cte.this, found, around, by_name=True)
        return found

    def _recursive(
        self, query: exp.SetOperation, name: str, ctes: _With, around: _Levels
    ) -> Proof:
        """Reads the second half over what both halves gave so far, until it gives no
        column a new origin."""
        if query.args.get("with_"):
            return Proof(
                None, f"{name} is recursive and holds a with: move that one out"
            )
        so_far = self._query(query.left, ctes, around, by_name=True)
        while so_far.columns is not None:
            step = self._set_operation(query, ctes, around, True, {name: so_far})
            if step.columns is None:
                return step
            # A doubt may change its words each time round. The first one stays.
            kept = tuple(
                replace(new, doubt=old.doubt or new.doubt)
                for new, old in zip(step.columns, so_far.columns, strict=True)
            )
            if kept == so_far.columns:
                return replace(step, columns=kept)
            so_far = replace(step, columns=kept)
        return so_far

    def _set_operation(
        self,
        query: exp.SetOperation,
        ctes: _With,
        around: _Levels,
        by_name: bool,
        itself: _With | None = None,
    ) -> Proof:
        # A long union leans to the left, so it is read in a loop.
        chain = [query]
        while isinstance(chain[-1].left, exp.SetOperation) and not (
            chain[-1].left.args.get("with_")
        ):
            chain.append(chain[-1].left)
        so_far = self._query(chain[-1].left, ctes, around, by_name)
        for operation in reversed(chain[1:]):
            so_far = self._both(operation, so_far, ctes, around)
        return self._both(query, so_far, {**ctes, **(itself or {})}, around)

    def _both(
        self, query: exp.SetOperation, left: Proof, ctes: _With, around: _Levels
    ) -> Proof:
        extra = _unknown_part(query, _SET_OPERATION)
        if extra:
            return Proof(None, extra)
        if isinstance(query, exp.Except):
            return left
        right = self._query(query.right, ctes, around, by_name=False)
        if left.columns is None or right.columns is None:
            return Proof(None, left.doubt or right.doubt)
        if len(left.columns) != len(right.columns):
            return Proof(None, "the halves of a union differ in their columns")
        if left.open or left.partial or right.open or right.partial:
            reason = f"a union reads a * that may bring undeclared columns: {_BY_NAME}"
            return Proof(None, reason)
        doubt = ""
        if not (left.ordered and right.ordered):
            doubt = f"a union reads a table's * by position: {_BY_NAME}"
        both = [
            _joined(first.name, [first, second])
            for first, second in zip(left.columns, right.columns, strict=True)
        ]
        columns = tuple(replace(one, doubt=one.doubt or doubt) for one in both)
        return Proof(columns, twice=left.twice, unnamed=left.unnamed)

    def _select(
        self, query: exp.Select, ctes: _With, around: _Levels, by_name: bool
    ) -> Proof:
        level = _Level()
        level.spoil(_unknown_part(query, _SELECT))
        if query.args.get("from_"):
            self._relation(query.args["from_"].this, level, ctes, around)
        for join in query.args.get("joins") or ():
            self._join(join, level, ctes, around)
        aliases = Counter(
            [relation.alias for relation in level.relations] + level.filters
        )
        for alias, count in aliases.items():
            if alias and count > 1:
                level.spoil(f"two relations are named {alias}: {_RENAME}")

        levels = (level, *around)
        columns: list[ProvenColumn] = []
        # Outputs this select names itself, beside those a * brings as they are.
        added: list[str] = []
        earlier: dict[str, ProvenColumn] = {}
        star = Proof(())
        unnamed = hidden = False
        for item in query.expressions:
            if _is_star(item):
                brought = self._star(item, levels, earlier, ctes)
                if brought.columns is None:
                    return brought
                columns += brought.columns
                # The new name of a renamed column is an alias like any other.
                named = _renamed(item).values()
                added += named
                for column in brought.columns:
                    if column.name and column.name in named:
                        _remember(earlier, column.name, column)
                star = Proof(
                    (),
                    open=star.open or brought.open,
                    partial=star.partial or brought.partial,
                    ordered=star.ordered and brought.ordered,
                    twice=star.twice | brought.twice,
                )
                continue
            if _makes_several(item):
                written = item.sql(self.dialect)
                cure = _CAST_IT if item.find(exp.UDTF, exp.Explode) else f": {_BY_NAME}"
                return Proof(None, f"{written} may make several columns{cure}")
            name = self._item_name(item)
            origins, doubt = self._value(item, levels, earlier, ctes)
            column = ProvenColumn(name, origins, doubt)
            columns.append(column)
            if name is None:
                unnamed = True
                hidden = hidden or not isinstance(item, _TEXT_NAMED)
                if by_name and not level.doubt and not isinstance(item, _TEXT_NAMED):
                    written = item.sql(self.dialect)
                    level.spoil(f"{written} has no name: give it one with `as`")
                continue
            added.append(name)
            if isinstance(item, exp.Alias):
                _remember(earlier, name, column)
        if by_name:
            counts = Counter(column.name for column in columns if column.name)
            twice = {name for name, count in counts.items() if count > 1}
            if star.open or star.partial:
                # An undeclared column may have the name of one the select adds, or
                # of one another relation brings.
                twice |= set(added if len(level.relations) == 1 else counts)
            if self.dialect == CORE:
                star = replace(star, twice=star.twice | twice)
            columns = self._name_doubts(columns, star, counts, unnamed)
        if level.doubt:
            columns = [
                replace(column, doubt=column.doubt or level.doubt) for column in columns
            ]
        return replace(star, columns=tuple(columns), unnamed=hidden)

    def _item_name(self, item: exp.Expr) -> str | None:
        if isinstance(item, exp.Alias):
            return item.alias.lower()
        while self.dialect == CORE and isinstance(item, exp.Paren):
            item = item.this
        if isinstance(item, exp.Column) and isinstance(item.this, exp.Identifier):
            return item.name.lower()
        return None

    def _name_doubts(
        self,
        columns: list[ProvenColumn],
        output: Proof,
        counts: Mapping[str, int],
        unnamed: bool,
    ) -> list[ProvenColumn]:
        """Doubts each column whose name may read another one. Outside DuckDB a name
        that two outputs share is an error to read."""

        def doubt(name: str) -> str:
            if counts[name] > 1:
                return f"two outputs are both named {name}: {_RENAME}"
            if unnamed and _MADE_UP.search(name):
                return (
                    f"{name} may be the name of an item that has no alias: give it one"
                )
            if self.dialect != CORE:
                return ""
            if output.partial and name in output.twice:
                return f"a * may bring another {name}, which nobody declared: {_RENAME}"
            second = output.second(name)
            return _the_second(name, second) if second else ""

        return [
            replace(column, doubt=column.doubt or doubt(column.name))
            if column.name is not None
            else column
            for column in columns
        ]

    def _relation(
        self, node: exp.Expr, level: _Level, ctes: _With, around: _Levels
    ) -> None:
        """Adds what a from or a join reads, and the joins written inside it."""
        if isinstance(node, exp.Paren):
            node = node.this
        if node.args.get("pivots"):
            # Which name reads a pivot's columns is the warehouse's own rule.
            level.spoil(
                "a pivot takes its column names from the data: write each column out"
            )
            node = node.copy()
            node.set("pivots", None)
        alias = node.alias_or_name.lower()
        table = ""
        if isinstance(node, exp.Table):
            table, output = self._table(node, ctes)
        elif isinstance(node, exp.Subquery) and isinstance(node.this, exp.Table):
            # `(a join b on ...)`: brackets around relations.
            if node.alias or _unknown_part(node, _WRAPPED):
                level.spoil("a name stands for a join in brackets: name each relation")
            self._relation(node.this, level, ctes, around)
            for join in node.args.get("joins") or ():
                self._join(join, level, ctes, around)
            return
        elif isinstance(node, exp.Subquery):
            extra = _unknown_part(node, _WRAPPED)
            # DuckDB lets it read the relations written before it, as a lateral does.
            seen = (level, *around) if level.relations else around
            inner = self._with(node, ctes, seen)
            output = (
                Proof(None, extra)
                if extra
                else self._query(node.this, inner, seen, by_name=True)
            )
            if not alias and self.dialect == CORE:
                # The name DuckDB gives it, and a number to each after the first.
                known = [r.alias for r in level.relations if _UNALIASED in r.alias]
                alias = _UNALIASED + (str(len(known) + 1) if known else "")
        else:
            output = Proof(None, f"{node.sql(self.dialect)} is no table or query")
        written = node.args.get("alias")
        if isinstance(written, exp.TableAlias) and written.columns:
            # An `unnest(ids) as id` may come here with id as a column.
            alias = alias or written.columns[0].name.lower()
            why = f"{alias} renames its columns in brackets: rename them with as"
            output, table = Proof(None, why), ""
        level.relations.append(_Relation(alias, output, table))
        for join in node.args.get("joins") or ():
            self._join(join, level, ctes, around)

    def _table(self, node: exp.Table, ctes: _With) -> tuple[str, Proof]:
        """The table a name stands for and its columns, or a with's part."""
        extra = _unknown_part(node, _TABLE)
        if extra:
            return "", Proof(None, extra)
        if not isinstance(node.this, exp.Identifier):
            return "", Proof(None, f"{node.sql(self.dialect)} is a table function")
        if not node.args.get("db") and node.name.lower() in ctes:
            return "", ctes[node.name.lower()]
        written = self.names.get(parts_of(node), [])
        if len(written) != 1:
            why = "is written in two ways" if written else "is no declared relation"
            return "", Proof(None, f"{'.'.join(parts_of(node))} {why}")
        relation = written[0]
        columns = tuple(
            ProvenColumn(name.lower(), frozenset({(relation, name.lower())}))
            for name in self.schema[relation]
        )
        return relation, Proof(
            columns,
            open=relation in self.open_relations,
            partial=relation in self.partial,
            ordered=relation in self.in_order,
        )

    def _join(
        self, join: exp.Join, level: _Level, ctes: _With, around: _Levels
    ) -> None:
        kind, method = join.kind.upper(), join.method.upper()
        using = {key.name.lower() for key in join.args.get("using") or ()}
        extra = _unknown_part(join, _JOIN)
        if extra or kind not in _JOIN_KINDS or method not in ("", "ASOF"):
            level.spoil(
                extra
                or f"a {(method or kind).lower()} join cannot be traced: join with on"
            )
        elif method and using:
            level.spoil("an asof join with using cannot be traced: join with on")
        level.merged |= using
        if kind in ("SEMI", "ANTI"):
            # No name reads its columns.
            level.filters.append(join.this.alias_or_name.lower())
            return
        before = len(level.relations)
        self._relation(join.this, level, ctes, around)
        if using and len(level.relations) != before + 1:
            level.spoil("using over a join in brackets cannot be traced: join with on")
        elif using:
            last = level.relations.pop()
            level.relations.append(replace(last, using=frozenset(using)))

    def _star(
        self,
        item: exp.Expr,
        levels: _Levels,
        earlier: Mapping[str, ProvenColumn],
        ctes: _With,
    ) -> Proof:
        """What `*` or `t.*` brings, after what it leaves out, replaces or renames."""
        level = levels[0]
        star = item
        read = level.relations
        if isinstance(item, exp.Column):
            star = item.this
            read = [r for r in read if r.alias == item.table.lower()]
            if len(item.parts) != 2 or len(read) != 1:
                why = f"{item.sql(self.dialect)} names no relation, or several"
                return Proof(None, why)
        extra = level.doubt or _unknown_part(star, _STAR)
        if extra or not read:
            return Proof(None, extra or "a * has no relation to read")
        for relation in read:
            if relation.output.columns is None:
                return Proof(None, relation.output.doubt)
            for name, held in relation.output.by_name.items():
                if name and len(held) > 1:
                    return Proof(None, f"a * reads two columns named {name}: {_RENAME}")
        left_out = star.args.get("except_") or ()
        renamed = _renamed(item)
        replaced = {each.alias.lower(): each for each in star.args.get("replace") or ()}
        if any(not _is_bare(each) for each in left_out) or any(
            not _is_bare(each.this) for each in star.args.get("rename") or ()
        ):
            why = "names a column with its relation: write the column alone"
            return Proof(None, f"{item.sql(self.dialect)} {why}")
        dropped = {each.name.lower() for each in left_out}
        if renamed and replaced:
            return Proof(None, f"a * both replaces and renames columns: {_BY_NAME}")
        merged = level.merged if star is item and len(level.relations) > 1 else set()
        changed = {*dropped, *renamed, *replaced}
        for relation in read:
            # Of a source the undeclared one carries no tag, whichever of two it is.
            if relation.output.partial and (both := changed & relation.output.twice):
                why = f"a * changes {min(both)}, a name two columns may have"
                return Proof(None, f"{why}: {_BY_NAME}")
        if merged & changed:
            why = f"a * changes {min(merged & changed)}, the key of a join with using"
            return Proof(None, f"{why}: join with on, and name the columns")

        columns: list[ProvenColumn] = []
        seen: set[str] = set()
        for relation in read:
            for column in relation.output.columns or ():
                name = column.name
                if name is None:
                    return Proof(
                        None, "a * reads an item that has no alias: give it one"
                    )
                if name in merged and name in relation.using and name in seen:
                    continue
                seen.add(name)
                kept = column
                if name in dropped:
                    continue
                if name in merged:
                    kept = ProvenColumn(name, *self._bare(name, levels, {}))
                elif name in replaced:
                    value = replaced[name].this
                    kept = ProvenColumn(
                        name, *self._value(value, levels, earlier, ctes)
                    )
                columns.append(replace(kept, name=renamed.get(name, name)))
        opened = any(relation.output.open for relation in read)
        partial = any(relation.output.partial for relation in read)
        unknown = changed - seen
        # A source's undeclared column may be left out: dlt's own ones often are.
        if unknown and not (unknown <= dropped and opened and not partial):
            why = f"changes {min(unknown)}, which nobody declared"
            return Proof(None, f"{item.sql(self.dialect)} {why}: declare it")
        return Proof(
            tuple(columns),
            open=opened,
            partial=partial,
            ordered=all(relation.output.ordered for relation in read)
            and not (merged and self.dialect != CORE),
            twice=_NO_NAMES.union(*(relation.output.twice for relation in read)),
        )

    def _value(
        self,
        item: exp.Expr,
        levels: _Levels,
        earlier: Mapping[str, ProvenColumn],
        ctes: _With,
    ) -> tuple[frozenset[Origin], str]:
        """Every table column an expression reads. At the first doubt it stops, since
        no list of columns is of use then."""
        origins: set[Origin] = set()
        stack: list[exp.Expr] = [item]
        while stack:
            node = stack.pop()
            if isinstance(node, exp.Query):
                inner = self._query(node, ctes, levels, by_name=False)
                found = _joined(None, inner.columns or ())
                read, doubt = found.origins, inner.doubt or found.doubt
                if inner.partial and not doubt:
                    doubt = f"a * may bring a column nobody declared: {_BY_NAME}"
            elif doubt := not_understood(item, node, self.dialect):
                read = NOTHING
            elif isinstance(node, exp.Column):
                read, doubt = self._name(node, levels, earlier)
            elif self.clocks and isinstance(node, _CLOCKS):
                read, doubt = NOTHING, self._clock_doubt(levels, earlier)
            else:
                read = NOTHING
                stack.extend(node.iter_expressions())
            if doubt:
                return NOTHING, doubt
            origins |= read
        return frozenset(origins), ""

    def _clock_doubt(self, levels: _Levels, earlier: Mapping[str, ProvenColumn]) -> str:
        """`current_date` without brackets reads a column of that name first."""
        near = [relation for level in levels for relation in level.relations]
        for word in sorted(self.clocks):
            if word in earlier or any(
                each.alias == word or each.holds(word) or each.unsure for each in near
            ):
                return f"{word} may be a column: write it as {word}() throughout"
        return ""

    def _name(
        self,
        column: exp.Column,
        levels: _Levels,
        earlier: Mapping[str, ProvenColumn],
    ) -> tuple[frozenset[Origin], str]:
        parts = [part.name.lower() for part in column.parts]
        if len(parts) == 1:
            return self._bare(parts[0], levels, earlier)
        written = ".".join(parts)
        for level in levels:
            names = [relation.alias for relation in level.relations]
            if len(parts) > 2 and parts[1] in names:
                return NOTHING, f"{written} may name a schema or a column"
            if parts[0] in names:
                relation = level.relations[names.index(parts[0])]
                if not relation.holds(parts[1]) and self._has_another_reading(
                    parts[0], relation, levels
                ):
                    return NOTHING, f"{written} may read another {parts[0]}: {_RENAME}"
                return self._of(relation, parts[1])
            if any(relation.holds(parts[0]) for relation in level.relations):
                if level is not levels[0]:
                    return NOTHING, f"{written} reads a column of a query around it"
                if not all(names):
                    return (
                        NOTHING,
                        f"{written} may name a relation without an alias: give it one",
                    )
                # A field of a struct column carries what the column does.
                return self._bare(parts[0], levels, {})
            if any(r.unsure or r.output.open for r in level.relations):
                return NOTHING, f"{written} may be a column nobody declared: declare it"
        return NOTHING, f"{written} names no relation of the query"

    def _has_another_reading(
        self, name: str, relation: _Relation, levels: _Levels
    ) -> bool:
        """Whether `name.x`, where the relation called `name` declares no x, may read
        something else: a struct column, a relation of that name further out, or what
        DuckDB calls `alias`, the select's own items."""
        others = [r for level in levels for r in level.relations if r is not relation]
        return name == "alias" or any(
            other.alias == name or other.holds(name) or other.unsure for other in others
        )

    def _of(self, relation: _Relation, name: str) -> tuple[frozenset[Origin], str]:
        """What `relation.name` reads."""
        if second := relation.output.second(name):
            return NOTHING, _the_second(name, second)
        if relation.holds(name) or relation.output.columns is None:
            found = relation.output.column(name)
            return found.origins, found.doubt
        if relation.table in self.open_relations:
            return frozenset({(relation.table, name)}), ""
        return NOTHING, f"{relation.alias or 'the query'} has no declared column {name}"

    def _bare(
        self, name: str, levels: _Levels, earlier: Mapping[str, ProvenColumn]
    ) -> tuple[frozenset[Origin], str]:
        """What a name without its relation reads."""
        level = levels[0]
        relations = level.relations
        for relation in relations:
            if second := relation.output.second(name):
                return NOTHING, _the_second(name, second)
        if name in earlier and self.aliases_unknown:
            return NOTHING, f"{name} is the alias of an item before it: {_RENAME}"
        a_row = any(relation.alias == name for relation in relations)
        holding = [relation for relation in relations if relation.holds(name)]
        if holding:
            found = _joined(name, [each.output.column(name) for each in holding])
            doubt = found.doubt
            if sum(name not in relation.using for relation in holding) > 1:
                doubt = (
                    f"{name} is a column of two relations: write its relation before it"
                )
            elif name in level.merged and any(
                relation.unsure for relation in relations if relation not in holding
            ):
                doubt = (
                    f"a join merges {name} with a column nobody declared: declare it"
                )
            elif a_row and self.dialect != CORE:
                doubt = f"{name} names a column and a relation: rename the relation"
            return found.origins, doubt
        if a_row:
            return (
                NOTHING,
                f"{name} is a relation, so it reads a whole row: name a column",
            )
        if name in earlier and self.dialect == CORE:
            if any(relation.unsure for relation in relations):
                return NOTHING, f"{name} may be a column nobody declared or named"
            return earlier[name].origins, earlier[name].doubt
        if len(relations) == 1 == len(levels):
            return self._of(relations[0], name)
        return NOTHING, f"{name} is no declared column of the query's relations"


def _the_second(name: str, second: str) -> str:
    renames = f"{name} may be what the warehouse calls a second {second}"
    return f"{renames}: {_RENAME}"


def _joined(name: str | None, columns: Sequence[ProvenColumn]) -> ProvenColumn:
    """One column whose value may come from any of `columns`."""
    return ProvenColumn(
        name,
        NOTHING.union(*(column.origins for column in columns)),
        next((column.doubt for column in columns if column.doubt), ""),
    )


def _remember(
    earlier: dict[str, ProvenColumn], name: str, column: ProvenColumn
) -> None:
    """Keeps what an alias stands for. Written twice, it may stand for either."""
    known = [earlier[name]] if name in earlier else []
    earlier[name] = _joined(name, [*known, column])


def _unknown_part(node: exp.Expr, known: Collection[str]) -> str:
    """A part of a clause that is not on its list; empty when there is none."""
    for part, value in node.args.items():
        if value and part not in known:
            name = part.rstrip("_").replace("_", " ")
            kind = type(node).__name__.lower()
            return f"a {kind} uses {name}, which cannot be traced: write it without"
    return ""


# An unaliased item of these types is named after its own text, brackets, quotes or
# spaces included, or by a number. No plain name reads it.
_TEXT_NAMED = (exp.AggFunc, exp.Cast, exp.TryCast, exp.Case, exp.Coalesce, exp.Literal)
_CAST_IT = ": cast a list to its type, such as varchar[], before you unnest it"


def _is_star(item: exp.Expr) -> bool:
    return isinstance(item.this if isinstance(item, exp.Column) else item, exp.Star)


def _renamed(item: exp.Expr) -> dict[str, str]:
    """The new name of each column a * renames."""
    star = item.this if isinstance(item, exp.Column) else item
    changes = star.args.get("rename") or ()
    return {each.this.name.lower(): each.alias.lower() for each in changes}


def _is_bare(node: exp.Expr) -> bool:
    """Whether a name stands alone, without its relation."""
    if isinstance(node, exp.Column):
        return len(node.parts) == 1 and isinstance(node.this, exp.Identifier)
    return isinstance(node, exp.Identifier)


def _makes_several(item: exp.Expr) -> bool:
    """Whether one item may give several columns, as `columns(*)`, `s.*` and an
    unnested struct do."""
    top = item
    while isinstance(top, (exp.Alias, exp.Paren)):
        top = top.this
    if isinstance(top, (exp.UDTF, exp.Explode)):
        # `recursive := true` goes on into the structs of a list.
        if top.expressions or top.this is None or not _is_list(top.this):
            return True
    elif isinstance(top, (exp.Aliases, exp.Inline)):
        return True
    stack = [item]
    while stack:
        node = stack.pop()
        if (
            isinstance(node, exp.Columns)
            and node.args.get("unpack")
            and isinstance(node.parent, exp.Func)
        ):
            continue  # concat(*columns(*)) takes them all and gives one value.
        if (
            _orders_by_all(node)
            or isinstance(node, exp.Columns)
            or (isinstance(node, exp.Star) and not isinstance(node.parent, exp.Count))
        ):
            return True
        if not isinstance(node, exp.Query):
            stack.extend(node.iter_expressions())
    return False


def _orders_by_all(node: exp.Expr) -> bool:
    """DuckDB makes a column of each one that `array_agg(x order by all)` sorts by."""
    return isinstance(node, exp.Ordered) and isinstance(node.this, exp.Var)


_LISTS = (
    *(exp.Array, exp.ArrayAgg, exp.ArrayDistinct, exp.GenerateDateArray),
    *(exp.GenerateSeries, exp.RegexpExtractAll, exp.RegexpSplit, exp.Split),
)


def _is_list(value: exp.Expr) -> bool:
    """Whether a value is sure to be a list, which unnests into one column. The
    branches of a CASE and what COALESCE takes have one type, so one of them tells."""
    if isinstance(value, exp.Paren):
        return _is_list(value.this)
    if isinstance(value, exp.Case):
        branches = [each.args["true"] for each in value.args["ifs"]]
        return any(map(_is_list, [*branches, value.args.get("default") or exp.null()]))
    if isinstance(value, exp.Coalesce):
        return any(map(_is_list, [value.this, *value.expressions]))
    if isinstance(value, (exp.Cast, exp.TryCast)):
        return value.to.this in (exp.DType.ARRAY, exp.DType.LIST)
    return isinstance(value, _LISTS)


def parts_of(table: exp.Table) -> tuple[str, ...]:
    return tuple(part.name for part in table.parts)


@lru_cache(maxsize=16_384)
def relation_parts(relation: str, dialect: str) -> tuple[str, ...]:
    return parts_of(
        normalize_identifiers(exp.to_table(relation, dialect=dialect), dialect)
    )


# The functions sqlglot types that read the session rather than a column:
# whatever a hook or a setting put there may be a tagged value.
_SESSION = re.compile(r"(Current|Session)\w*")
_CLOCK = frozenset(
    {"CurrentDate", "CurrentDatetime", "CurrentTime", "CurrentTimestamp"}
    | {"CurrentTimestampLTZ"}
)
_CLOCKS = (
    *(exp.CurrentDate, exp.CurrentDatetime, exp.CurrentTime, exp.CurrentTimestamp),
    *(exp.CurrentTimestampLTZ, exp.Localtime, exp.Localtimestamp),
)
# The words sqlglot keeps as they are written, less an s at the end. It writes a
# column that stands where such a word can stand as one too.
_WORDS = frozenset(
    {"NANOSECOND", "MICROSECOND", "MILLISECOND", "SECOND", "MINUTE", "HOUR", "DAY"}
    | {"WEEK", "MONTH", "QUARTER", "YEAR", "DECADE", "CENTURY", "CENTURIE", "ERA"}
    | {"MILLENNIUM", "EPOCH", "DOW", "DOY", "ISODOW", "ISOWEEK", "ISOYEAR", "YEARWEEK"}
    | {"DAYOFWEEK", "DAYOFMONTH", "DAYOFYEAR", "WEEKDAY", "DATE", "TIME", "DATETIME"}
    | {"SUNDAY", "MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY"}
)
_NAMING = {
    (exp.Alias, "alias"),
    (exp.PropertyEQ, "this"),
    (exp.Dot, "expression"),
    (exp.Window, "alias"),
}
# Every node type both readings understand, apart from typed functions: each
# carries no value but that of the columns named beneath it.
_UNDERSTOOD: tuple[type[exp.Expr], ...] = (
    exp.Column,
    exp.Alias,
    exp.Identifier,
    exp.Literal,
    exp.Boolean,
    exp.Null,
    exp.Var,
    exp.DataType,
    exp.DataTypeParam,
    exp.Interval,
    exp.Binary,
    exp.Unary,
    exp.Between,
    exp.In,
    exp.Case,
    exp.Distinct,
    exp.Window,
    exp.WindowSpec,
    exp.Order,
    exp.Ordered,
    exp.Bracket,
    exp.Tuple,
    exp.Slice,
    exp.Filter,
    exp.Where,
    exp.AtTimeZone,
    exp.IgnoreNulls,
    exp.RespectNulls,
    exp.Limit,
    exp.HavingMax,
)


def _names_no_column(name: exp.Identifier) -> bool:
    """Whether a name is an alias, a field, a window, what a lambda calls its argument,
    or a part of a column, which is read as a whole."""
    if (type(name.parent), name.arg_key) in _NAMING or isinstance(
        name.parent, exp.Column
    ):
        return True
    around = name.find_ancestor(exp.Lambda)
    while around is not None:
        if any(each.name == name.name for each in around.expressions):
            return True
        around = around.find_ancestor(exp.Lambda)
    return False


def not_understood(item: exp.Expr, node: exp.Expr, dialect: str) -> str:
    """Why `node` of a select item may carry a value no column beneath it names;
    empty when it is understood.

    The list is of what is understood, never of what is not: a column, an
    alias, a literal, an operator, CASE, CAST, COALESCE and a function sqlglot
    types. A whole row, a nested *, COLUMNS(), a positional column, a
    parameter, an untyped function such as a UDF, a macro or getvariable(),
    and a function reading the session are each opaque."""
    name = type(node).__name__

    def written(part: exp.Expr = item) -> str:
        return part.sql(dialect)

    if isinstance(node, exp.TableColumn):
        return f"{written()} reads the whole row of {written(node)}"
    if isinstance(node, exp.Columns):
        return f"{written()} reads columns by pattern through COLUMNS()"
    if isinstance(node, exp.Star):
        if isinstance(node.parent, exp.Count) and not any(node.args.values()):
            return ""
        return f"{written()} reads every column through *"
    if isinstance(node, exp.Column) and isinstance(node.this, exp.Star):
        return f"{written()} reads every column through *"
    if isinstance(node, (exp.Anonymous, exp.AnonymousAggFunc)):
        called = node.name or "a function"
        return f"{written()} calls {called}, which nothing can look into"
    if isinstance(node, exp.DateBin) and node.args.get("unit"):
        # sqlglot reads the third argument, a column to count from, as a unit.
        return f"{written()} counts from a column of its own, which cannot be traced"
    if isinstance(node, exp.Func):
        if _SESSION.fullmatch(name) and name not in _CLOCK:
            return f"{written()} reads the session through {written(node)}"
        return ""
    if isinstance(node, exp.Var) and node.name.upper().rstrip("S") not in _WORDS:
        return f"{written()} may read a column called {node.name.lower()}"
    if isinstance(node, exp.Identifier) and not _names_no_column(node):
        return f"{written()} may read a column called {node.name.lower()}"
    if isinstance(node, _UNDERSTOOD) or name.startswith("JSONPath"):
        return ""
    return f"{written()} holds {written(node)}, which cannot be traced"
