"""Whether a filter reaches a metric only by picking days.

Two tables that share a calendar and nothing else are still joined through it.
A filter on the one then keeps the days on which it has a matching row, and a
metric of the other adds up everyone's rows on those days: leads by plan, where
a lead has no plan, are all leads on every day anyone held that plan. The SQL
changes, so the filter seems to reach the metric.

anfra writes it as a CTE that hands on nothing but dates of a third table. Read
here is each part of the SQL that adds up a table's rows, and how the filter
gets to them. A part next to properly filtered ones is a share's total or a
latest day, so one properly filtered part is enough. SQL of another shape is
never called days: the check would refuse a figure that may be right.
"""

from collections.abc import Collection, Iterator
from typing import Literal

from sqlglot import exp, parse_one
from sqlglot.errors import SqlglotError

from metrics_book.project.warehouse_traits import warehouse_traits

How = Literal["rows", "days"]


def parsed(sql: str) -> exp.Select | None:
    """The SQL as the first warehouse that can read it does. sqlglot calls its
    dialects by the same names as the core does its warehouses."""
    for dialect in warehouse_traits():
        try:
            tree = parse_one(sql, read=dialect)
        except SqlglotError:
            continue
        if isinstance(tree, exp.Select):
            return tree
    return None


def parts_of(tree: exp.Select) -> Iterator[tuple[str, exp.Expression]]:
    """Each CTE by name, in the order they are read, and the final select."""
    found = tree.args.get("with_") or tree.args.get("with")
    if found is not None:
        for cte in found.expressions:
            yield cte.alias, cte.this
        found.pop()
    yield "", tree


def only_picks_days(unset: str, given: str, field: str, dates: Collection[str]) -> bool:
    """Whether `field` narrows the metric by its days alone, from the SQL with
    `field == null` and with `field != null`. `dates` are the project's date
    dimensions, `model.field`. False for a filter on a date, whose point is to
    pick days, and where the SQL cannot be read."""
    if field in dates:
        return False
    trees = parsed(unset), parsed(given)
    if trees[0] is None or trees[1] is None:
        return False
    before, after = dict(parts_of(trees[0])), dict(parts_of(trees[1]))
    if list(before) != list(after):
        return False
    model = field.split(".")[0]
    filtered: dict[str, How] = {}
    handed: dict[str, dict[str, set[str]]] = {}
    summed: list[How] = []
    for name, part in after.items():
        sources = [
            (table.name, table.alias_or_name) for table in part.find_all(exp.Table)
        ]
        given_by = {alias: handed[cte] for cte, alias in sources if cte in handed}

        def origins(
            value: exp.Expression,
            given_by: dict[str, dict[str, set[str]]] = given_by,
        ) -> set[str]:
            """The columns a value is made of, `model.field`, through the CTEs."""
            found: set[str] = set()
            for column in value.find_all(exp.Column):
                own = given_by.get(column.table, {}).get(column.name)
                found |= own or {f"{column.table}.{column.name}"}
            return found

        selected = part.expressions if isinstance(part, exp.Select) else []
        handed[name] = {each.alias_or_name: origins(each) for each in selected}
        stored = [alias for cte, alias in sources if cte not in after]
        ups = [cte for cte, _ in sources if cte in filtered]
        how: How | None = None
        if part != before[name]:
            how = "rows"
        elif ups:

            def picks(cte: str, own: Collection[str] = stored[:1]) -> bool:
                """Whether a filtered CTE hands this part dates alone, of a
                calendar: neither the filter's table nor the one added up."""
                columns = set[str]().union(*handed[cte].values())
                return filtered[cte] == "days" or (
                    bool(columns)
                    and columns <= set(dates)
                    and not {each.split(".")[0] for each in columns} & {model, *own}
                )

            how = "days" if all(map(picks, ups)) else "rows"
        if how is not None:
            filtered[name] = how
        computed = any(not isinstance(each.unalias(), exp.Column) for each in selected)
        added = stored and any(each.find(exp.AggFunc) for each in selected)
        # One that follows the filter counts whatever it computes, in words the
        # parser may not know, so an unknown shape never refuses a figure.
        if (how == "rows" and (computed or not selected)) or (how == "days" and added):
            summed.append(how)
    return "days" in summed and "rows" not in summed
