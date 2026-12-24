"""Prove that each fact in a grouped table metric can be grouped by its row field.

The proof is what lets a table regroup its rows or compare two periods: for
every value of the row field, the number in that row is the metric over the
fact rows that belong to the value, the number the metric gives when the answer
is narrowed to it. It holds when every fact the metric reads reaches the row
field's model through joins in force that are one column equal to one column,
many-to-one or one-to-one: each fact row then belongs to one value at most, so
the groups never share or repeat a row. Scalar wrappers (coalesce, round,
arithmetic, a ratio) are applied to each group's own aggregates and keep that.
Anything the proof cannot read is refused, with the construct that stopped it.
"""

from collections.abc import Collection, Iterable, Sequence
from typing import Literal

from metrics_book.semantic_rules.aml import AmlBlock, AmlField
from metrics_book.semantic_rules.breakdown_metric import grouped_expression
from metrics_book.semantic_rules.table_intervals import (
    ROW_SQL,
    Stop,
    TableIntervals,
    show,
)
from metrics_book.semantic_rules.unique_source import unique_listing_model

_REDUCERS = {"sum", "min", "max", "avg", "count", "count_distinct", "median"}
_GROUPED = _REDUCERS | {
    "safe_divide",
    "coalesce",
    "round",
    "abs",
    "percent_of_total",
    "case",
}

PIPELINE = (
    "Write <model> | group(<dimension>) | select(<name>: <value>) | "
    "<sum, min, max, avg, count, count_distinct or median>(<name>), or the same "
    "after unique(<dimension>), over a fact that reaches the table's group "
    "through active many-to-one or one-to-one relationships."
)

FAN_OUT = (
    "Name a dimension of a model with one active many-to-one relationship to the "
    "rows' model, or build that model with one row for each pair"
)

GROUPS = (
    "Use a metric whose facts reach this group through active many-to-one or "
    "one-to-one relationships."
)

Tokens = tuple[str, ...]


def _parts(tokens: Tokens, separator: str) -> list[Tokens]:
    """Split at this level only. In particular a case or function can contain commas."""
    parts = []
    start = depth = 0
    for i, token in enumerate(tokens):
        if token == separator and not depth:
            parts.append(tokens[start:i])
            start = i + 1
        depth += (token == "(") - (token == ")")
    return [*parts, tokens[start:]]


def _call(tokens: Tokens, names: set[str]) -> bool:
    return (
        len(tokens) > 3
        and tokens[0] in names
        and tokens[1] == "("
        and tokens[-1] == ")"
    )


def _receiver(terms: Tokens, end: int) -> Tokens:
    """The value immediately before a pipe, including its prior modifiers."""
    start = end
    while start:
        start -= 1
        if terms[start] == ")":
            depth = 1
            while start and depth:
                start -= 1
                depth += (terms[start] == ")") - (terms[start] == "(")
            if depth:
                return ()
            if start and terms[start - 1].isidentifier():
                start -= 1
        if not start or terms[start - 1] != "|":
            break
        start -= 1
    return terms[start:end]


def _close(terms: Tokens, opening: int) -> int | None:
    """Where the bracket opened here closes."""
    depth = 0
    for i in range(opening, len(terms)):
        depth += (terms[i] == "(") - (terms[i] == ")")
        if not depth:
            return i
    return None


def _pin(terms: Tokens, start: int) -> tuple[int, int] | None:
    """The last with_relationships piped onto the value that starts here: its
    pipe and its closing bracket. Everything from start to the pipe is what it
    applies to, earlier modifiers included."""
    end: int | None = start
    if terms[start] == "(":
        end = _close(terms, start)
    elif terms[start + 1 : start + 2] == ("(",):
        end = _close(terms, start + 1)
    found = None
    while (
        end is not None
        and terms[end + 1 : end + 2] == ("|",)
        and terms[end + 3 : end + 4] == ("(",)
    ):
        close = _close(terms, end + 3)
        if close is not None and terms[end + 2] == "with_relationships":
            found = (end + 1, close)
        end = close
    return found


class TableBreakdowns:
    def __init__(self, blocks: Sequence[AmlBlock]) -> None:
        self.datasets = {b.name: b for b in blocks if b.kind == "dataset"}
        self.fields = {f"{b.name}.{f.name}": f for b in blocks for f in b.fields}
        self.intervals = TableIntervals(self.fields)
        self.sources: dict[tuple[str, str, tuple[bool, ...]], set[str]] = {}
        self.stop: Stop | None = None
        # The calendars whose own first or last day the last proved metric is
        # read on. Only a period on that calendar moves the day.
        self.calendars: set[str] = set()
        # Each fact the last metric reads inside an expression, with every set
        # of joins it is read on there, and the facts it reads as a balance on
        # the latest date or a daily total, which anfra works out on their own.
        self.read_on: dict[str, set[object]] = {}
        self.apart: set[str] = set()
        # The models it lists rows of, with a table or with unique().
        self.listed: set[str] = set()
        self.uniques: set[str] = set()
        # What the last proved metric reads on one day or in a daily total, by
        # the construct's name: over a one-to-many join anfra reads every day.
        self.one_day: set[str] = set()
        # The joins each pinned value is read on, and the models of_all drops.
        self.scopes: list[AmlBlock] = []
        self.left_out: set[str] = set()
        # The totals a percent_of_total is a share of.
        self.totals: set[str] = set()

    def _no(self, value: str, reason: str, suggestion: str = GROUPS) -> None:
        """Keep the first construct that stopped the proof: the innermost one."""
        self.stop = self.stop or Stop(value, reason, suggestion)

    def _pinned(self, data: AmlBlock) -> bool:
        return data is not self.datasets[data.name]

    def _reaches(self, data: AmlBlock, source: str, keys: set[str]) -> bool:
        """Whether each row of a fact belongs to one value of every key at most."""
        for key in sorted(keys):
            if source not in self._sources(data, key):
                pinned = self._pinned(data)
                self._no(
                    f"{source} to {key}",
                    f"{source} has no many-to-one or one-to-one path in force to "
                    f"{key}" + (" under its with_relationships" if pinned else ""),
                    f"Split by a field {source} reaches through active joins of one "
                    "column equal to one column"
                    + (
                        f", or leave the join towards {key} switched on"
                        if pinned
                        else ""
                    ),
                )
                return False
        return True

    def _sources(self, data: AmlBlock, model: str) -> set[str]:
        """All models with an active, single-column many-to-one path to this model."""
        key = (data.name, model, tuple(j[4] for j in data.relationships))
        if key not in self.sources:
            reached = {model} & set(data.models)
            joins = data.equality_joins()
            while True:
                more: set[str] = set()
                for left, _, right, _, active, _, operator in joins:
                    if not active:
                        continue
                    if right in reached:
                        more.add(left)
                    if operator == "-" and left in reached:
                        more.add(right)
                if more <= reached:
                    break
                reached.update(more)
            self.sources[key] = reached
        return self.sources[key]

    def one_per_row(self, rows: str, model: str) -> bool:
        """Whether each row of model `rows` has one value of a field of `model`
        at most, in every dataset that holds both."""
        held = [
            data for data in self.datasets.values() if {rows, model} <= set(data.models)
        ]
        return rows == model or (
            bool(held) and all(rows in self._sources(data, model) for data in held)
        )

    @staticmethod
    def _filtering(
        data: AmlBlock,
        models: set[str],
        *,
        without: int | None = None,
        around: Iterable[str] = (),
    ) -> set[str]:
        """The models a filter on reaches these, over the joins in force but the
        one `without`, and never through a model of `around`. A filter passes
        from the one side of a join to the many, and back up only over a two-way
        join."""
        reached = set(models)
        while True:
            more: set[str] = set()
            for index, join in enumerate(data.relationships):
                left, _, right, _, active, direction, operator = join
                if not active or index == without:
                    continue
                if left in reached:
                    more.add(right)
                if right in reached and (direction == "two_way" or operator == "-"):
                    more.add(left)
            more -= set(around)
            if more <= reached:
                return reached
            reached |= more

    def splits(self, dataset: str, metric: str, rows: str) -> bool:
        return self.refusal(dataset, metric, rows) is None

    def ambiguous(self, rows: str, matches: Sequence[str]) -> Stop:
        return Stop(
            rows,
            f"{rows} names {len(matches)} fields: " + ", ".join(sorted(matches)),
            f"Write the field with its model, such as {sorted(matches)[0]}",
        )

    def refusal(
        self,
        dataset: str,
        metric: str,
        rows: str,
        *,
        part: str | None = None,
        filters: Collection[str] = (),
    ) -> Stop | None:
        """Why the metric cannot be grouped by the row field, or None when each
        group's number is proved to be the metric narrowed to that group. With
        `part` the groups are the pairs of both fields, proved as one grouping:
        which model a unique() lists depends on all of it. `filters` are the
        fields a column limits the metric by, read as a where after it."""
        self.stop = None
        self.calendars = set()
        self.read_on = {}
        self.apart = set()
        self.listed = set()
        self.uniques = set()
        self.one_day = set()
        self.scopes = []
        self.left_out = set()
        self.totals = set()
        data = self.datasets[dataset]
        names = (rows,) if part is None else (rows, part)
        groups = {self._dimension(data, name) for name in names}
        keys = {group for group in groups if group is not None}
        field = self.fields.get(f"{dataset}.{metric}")
        if (
            keys == groups
            and field is not None
            and (reads := self._reads(data, field, keys, set()))
            and all(
                self._dimension(scope, name) is not None
                and self._filter_applies(scope, f"{name} == 1", reads, keys)
                for name in filters
                for scope in (data, *self.scopes)
            )
        ):
            # anfra works out values of one fact on different joins apart only
            # when the group is another model's. Grouped by the fact's own
            # field it reads the values of one expression in one query, on the
            # first value's joins. A balance on the latest date and a daily
            # total are each a query of their own, also beside a value read on
            # the dataset's joins: measured for both, with every group equal to
            # its narrowed answer. Beside a pinned value they are not measured.
            mixed = [
                group
                for group in sorted(keys)
                if (inline := self.read_on.get(group, set()))
                and (
                    len(inline) > 1
                    or (group in self.apart and inline - {data.relationships})
                )
            ]
            if not mixed:
                return None
            group = mixed[0]
            self._no(
                "with_relationships",
                f"{metric} reads {group} on more than one set of joins, and a "
                f"table grouped by a field of {group} itself reads every value "
                "on the first",
                f"Split by a field of another model, or read every value of "
                f"{group} under the same with_relationships",
            )
        return self.stop or Stop(
            metric,
            "the check cannot prove that its definition is grouped by it",
            GROUPS,
        )

    def part_kind(
        self,
        dataset: str,
        metric: str,
        rows: str,
        part: str,
        filters: Collection[str] = (),
    ) -> Literal["one", "several"] | Stop:
        """How a row's values of a finer dimension relate to the row.

        `one`: every fact row has one value of each, so the parts share no row
        and an additive metric adds up. `several`: a row of the parent's model
        can hold many values, through one one-to-many join, so parts overlap.
        anfra groups that join's rows by key and value before it joins them, so
        a repeated pair counts once and no test of its uniqueness is needed.
        `filters` are the fields a column limits the metric by.
        Measured in test_table_breakdown_kinds_against_anfra.py."""
        stop = self.refusal(dataset, metric, rows, filters=filters)
        if stop is not None:
            return stop
        # Measured: every part of a table's row is then 100% of itself.
        if other := self.totals - {"grand_total", "column_total"}:
            return Stop(
                f"percent_of_total '{min(other)}'",
                f"{metric} is a share of another whole than the table's, such as the "
                "part itself, which is 100% in every part",
                "Write percent_of_total(<value>, 'grand_total')",
            )
        one_day, scopes, left_out = self.one_day, self.scopes, self.left_out
        uniques = self.uniques
        counted = set(self.read_on) | self.apart
        facts = counted | self.listed
        data = self.datasets[dataset]
        parent = self._dimension(data, rows)
        finer = self._dimension(data, part)
        if parent is None or finer is None:
            return self.stop or Stop(part, "it is no field of a model", GROUPS)
        stop = self.refusal(dataset, metric, rows, part=part, filters=filters)
        if stop is None:
            return "one"
        reached = self._sources(data, finer)
        around = reached.union(*(self._sources(scope, finer) for scope in scopes))
        # A fact that has one value of the finer dimension was refused for how
        # the metric reads it, and its own join to the rows is no bridge.
        if facts & around:
            return stop
        bridges = [
            index
            for index, join in enumerate(data.relationships)
            if join[4] and join[2] == parent and join[0] in reached
        ]
        if not bridges:
            return Stop(
                part,
                f"{metric} does not split by it, and no join leads from its model "
                f"straight to {parent}, whose rows would fold out",
                f"Name a dimension of a model that joins {parent} itself",
            )
        join = data.relationships[bridges[0]]
        written = f"{join[0]}.{join[1]} > {join[2]}.{join[3]}"
        if len(bridges) > 1 or join not in data.equality_joins() or join[6] != ">":
            return Stop(
                ", ".join(sorted(data.relationships[i][0] for i in bridges)),
                f"{part} reaches {parent} by more than one many-to-one join of one "
                "column, so the parts have no one meaning",
                FAN_OUT,
            )
        # A one-way join never lets the finer dimension narrow the metric:
        # anfra then repeats the row's own number in every part.
        if join[5] != "two_way":
            return Stop(
                f"relationship({written}, true, '{join[5]}')",
                f"a one-way join does not let {join[0]} narrow {metric}, so every "
                "part would repeat the row's own number",
                "Write the join as 'two_way', or leave the direction out",
            )
        # Over a two-way join of the facts a filter reaches the bridge through them
        # too, and anfra mixes the two: beside a page's filter on the bridge the
        # parts lose the page's period, and a metric on its own date takes the date
        # of the column before it.
        bridge = bridges[0]
        for scope in (data, *scopes):
            reached_back = self._filtering(scope, {parent}, without=bridge)
            back = (facts - {parent}) & reached_back
            if back:
                fact = min(back)
                # The fact's own join on the way there, the one to change.
                own = next(
                    (
                        f"{left}.{column} > {right}.{to}"
                        for left, column, right, to, active, direction, operator in (
                            scope.relationships
                        )
                        if active
                        and left == fact
                        and right in reached_back
                        and (direction, operator) == ("two_way", ">")
                    ),
                    None,
                )
                return Stop(
                    f"relationship({own}, true)" if own else f"{fact} to {parent}",
                    f"{fact} filters {parent} back over a two-way join, so a page's "
                    f"filter on {join[0]} would drop the period from the parts",
                    (
                        f"Write the join {own} as 'one_way', which every metric of "
                        f"{dataset} then reads, or name "
                        if own
                        else "Name "
                    )
                    + "another dimension",
                )
        through = around | self._filtering(data, {join[0]})
        changed = [
            own
            for scope in scopes
            for own, pinned in zip(data.relationships, scope.relationships, strict=True)
            if own != pinned
            and (own[0] in through or (own[6] == "-" and own[2] in through))
        ]
        if changed:
            left, column, right, to, *_ = changed[0]
            return Stop(
                f"with_relationships({left}.{column} > {right}.{to})",
                f"{metric} changes a join its parts are read through",
                f"Leave the joins of {left} out of with_relationships",
            )
        # A filter that reaches the metric and the bridge apart, such as the
        # page's period on a date both have, hides the parts whose own row lies
        # outside it. It can also come down to the bridge from the rows' model,
        # by a join that is not the metric's. The metric's own joins count, not
        # only the dataset's.
        for scope in (data, *scopes):
            apart = self._filtering(scope, {join[0]}, without=bridge)
            shared = apart & self._filtering(scope, facts, without=bridge)
            # Each fact on its own: a second one can be the table in between.
            for fact in counted - {parent}:
                down = self._filtering(scope, {parent}, without=bridge, around={fact})
                shared |= down & self._filtering(scope, {fact}, around={parent})
            if shared:
                by = min(shared - {join[0]} or shared)
                return Stop(
                    by,
                    f"a filter on {by} reaches {metric} and {join[0]} apart, so "
                    "it would hide parts the row still counts",
                    f"Join the models between {by} and {join[0]} 'one_way', or name "
                    "another dimension",
                )
        # anfra lists a unique() from a fact that has both its values and the
        # part, if there is one, and leaves the metric's own rows out.
        for scope in (data, *scopes):
            for source in sorted(uniques):
                other = self._sources(scope, finer) & self._sources(scope, source)
                if other:
                    return Stop(
                        f"unique() of {source}",
                        f"anfra would list it from {sorted(other)[0]}, which has "
                        f"{source} and {finer}, and not from the metric's own rows",
                        "Name another dimension, or a metric without unique()",
                    )
        if left_out & reached:
            return Stop(
                "of_all",
                f"{metric} leaves {finer} out, so every part would repeat the row's "
                "own number",
                "Name another dimension, or drop the column",
            )
        if one_day:
            return Stop(
                sorted(one_day)[0],
                f"{metric} is read on one day, and where a row of {parent} has "
                "several values each part would read every day",
                "Use a metric over the whole period, or name a dimension each row "
                "has one value of",
            )
        return "several"

    def _reads(
        self, data: AmlBlock, field: AmlField, keys: set[str], seen: set[AmlField]
    ) -> set[str] | None:
        if field.kind == "dimension":
            source = field.model or field.owner
            if (why := self.intervals.row_stop(field)) is not None:
                self._row_stop(f"{field.owner}.{field.name}", why)
                return None
            self.read_on.setdefault(source, set()).add(data.relationships)
            return {source} if self._reaches(data, source, keys) else None
        if field in seen or not field.definition or not field.aql:
            self._no(
                field.name,
                f"{field.name} has no @aql definition the check can follow",
            )
            return None
        reading = grouped_expression(field.definition)
        terms = reading.rest
        seen = seen | {field}
        stages = _parts(terms, "|")
        if (
            len(stages) == 2
            and len(stages[0]) == 1
            and _call(stages[1], {"with_relationships"})
        ):
            scoped = self.intervals.balance_snapshot(
                data, stages[0][0], reading.filters, _parts(stages[1][2:-1], ",")
            )
            # Any other pinned value is read below, on the joins its pins leave.
            if scoped is not None:
                scope, measure = scoped
                reached = {
                    model
                    for model in scope.models
                    if measure.owner in self._sources(scope, model)
                }
                if not self.intervals.direct_aggregate(measure, reached):
                    self._no(
                        stages[0][0],
                        f"{stages[0][0]} is not one aggregate of a column of "
                        f"{measure.owner}",
                    )
                    return None
                if not self._reaches(scope, measure.owner, keys):
                    return None
                self.apart.add(measure.owner)
                self.one_day.add("a balance on the latest date")
                return {measure.owner}
        head, *tail = stages
        if (
            _call(head, {"unique"})
            and len(head) == 4
            and len(tail) == 3
            and _call(tail[-1], {"with_relationships"})
        ):
            daily = self.intervals.daily_total(
                data,
                head[2],
                keys,
                _parts(tail[-1][2:-1], ","),
                tail[0],
                tail[1],
                reading.filters,
            )
            self.apart.update(daily or ())
            self.one_day.add("a daily total")
            return daily
        if head[:1] == ("unique",) or any(stage[:1] == ("group",) for stage in tail):
            reads = self._pipeline(data, field, stages, keys, seen)
        else:
            reads = self._scalar(data, field, terms, keys, seen, {})
        if not reads:
            self._no(field.name, f"{field.name} reads no fact the check can follow")
            return None
        spans = [
            (pipe - len(_receiver(terms, pipe)), pipe, close)
            for pipe in range(len(terms))
            if terms[pipe : pipe + 3] == ("|", "with_relationships", "(")
            and (close := _close(terms, pipe + 2)) is not None
        ]
        # A where on one operand of a multi-fact expression must be proved
        # from that operand, even when a sibling reads the predicate's model.
        for end, condition in reading.filter_ends:
            receiver = _receiver(terms, end)
            first = end - len(receiver)
            # A filter written before a with_relationships is read on the joins
            # its pins leave. One written after it is proved on those joins and
            # on the dataset's own, so it holds whichever anfra reads it on.
            around = [span for span in spans if span[0] < end <= span[1]]
            inside = [span for span in spans if first <= span[0] and span[2] < end]
            scopes = [data]
            for _, pipe, close in around + inside:
                pinned = self.intervals.pinned_scope(
                    data, _parts(terms[pipe + 3 : close], ",")
                )
                if isinstance(pinned, Stop):
                    self.stop = self.stop or pinned
                    return None
                if len(around) > 1 or self._pinned(data):
                    self._no(
                        "with_relationships",
                        "one with_relationships is written inside another",
                        "Write one with_relationships around the value it changes",
                    )
                    return None
                scopes.append(pinned)
            base = scopes[1] if around else data
            sources: set[str] | None
            if receiver == reading.rest:
                sources = reads
            elif len(receiver) == 1 and receiver[0] in data.models:
                sources = {receiver[0]}
            elif _call(receiver, {"unique"}) and len(receiver) == 4:
                group = self._dimension(data, receiver[2])
                sources = {group} if group and group in reads else None
            else:
                sources = self._scalar(base, field, receiver, keys, seen, {})
            if not sources or not all(
                self._filter_applies(scope, condition, sources, keys)
                for scope in scopes[bool(around) :]
            ):
                return None
        return reads

    def _filter_applies(
        self, data: AmlBlock, condition: str, sources: set[str], keys: set[str]
    ) -> bool:
        if calendar := self.intervals.calendar_bound(data, condition):
            # A split by the calendar's own field would keep that grain on the
            # bound, so each group would read another day. Any other split
            # reads one day for every group.
            if calendar in keys:
                self._no(
                    f"keep_grains({calendar})",
                    f"the day is kept for each group of {calendar}, so its groups "
                    "would not read the same day",
                    f"Split by a field outside {calendar}",
                )
                return False
            self.calendars.add(calendar)
            self.one_day.add("keep_grains")
            return all(self._reaches(data, source, {calendar}) for source in sources)
        # A latest date under with_relationships is proved only in the two
        # forms above: balance_snapshot and the calendar's own bound.
        if not self._pinned(data):
            if date := self.intervals.snapshot(data, condition):
                self.one_day.add("max(")
                return sources <= self._sources(
                    data, date.partition(".")[0]
                ) | self.intervals.snapshot_sources(data, date)
            if fact := self.intervals.own_latest_date(data, condition):
                self.one_day.add("max(")
                return sources == {fact}
        models = self.intervals.predicate_models(condition)
        if models is None:
            self._no(
                self.intervals.predicate_stop(condition),
                f"the filter {show(condition)} is not a comparison of columns "
                "the check can read",
                "Filter on columns with comparisons, and, or, not, in and "
                "coalesce, or on a calendar's day as <date> == (max(<calendar> "
                "| filter(<its own column>), <date>) | keep_grains(<calendar>))",
            )
            return False
        return all(
            self._reaches(data, source, {model})
            for model in sorted(models)
            for source in sorted(sources)
        )

    def _row_stop(self, name: str, why: str) -> None:
        self._no(
            why,
            f"{name} is not worked out from its own row alone",
            f"Define {name} as a column, or as @sql of {ROW_SQL}. Work anything "
            "else out in the dbt model",
        )
        return None

    def _dimension(self, data: AmlBlock, name: str) -> str | None:
        field = self.fields.get(name)
        if field is None:
            self._no(name, f"{name} is no field of a model")
            return None
        if (why := self.intervals.row_stop(field)) is not None:
            self._row_stop(name, why)
            return None
        model = field.model or field.owner
        if model not in data.models:
            self._no(name, f"{data.name} does not hold {model}")
            return None
        return model

    def _pipeline(
        self,
        data: AmlBlock,
        field: AmlField,
        stages: list[Tokens],
        keys: set[str],
        seen: set[AmlField],
    ) -> set[str] | None:
        # Only a model grouped on one governed dimension, or unique on one
        # governed dimension, followed by projections and one final reducer.
        head, *tail = stages
        reads = self._listing(data, field, head, tail, keys, seen)
        if reads is None:
            self._no(
                " ".join(head),
                f"the check cannot follow the rows {field.name} lists before it "
                "adds them up",
                PIPELINE,
            )
        return reads

    def _listing(
        self,
        data: AmlBlock,
        field: AmlField,
        head: Tokens,
        tail: list[Tokens],
        keys: set[str],
        seen: set[AmlField],
    ) -> set[str] | None:
        unique = _call(head, {"unique"}) and len(head) == 4
        if unique:
            group = self._dimension(data, head[2])
            if group is None:
                return None
            source = unique_listing_model(data, group, keys)
            if source is None or source != group:
                self._no(
                    f"unique({head[2]})",
                    f"the rows of unique({head[2]}) are not proved to come from "
                    f"{group} alone when the table groups by this field",
                    PIPELINE,
                )
                return None
        else:
            if len(head) != 1 or head[0] not in data.models or not tail:
                return None
            source = head[0]
            by = tail.pop(0)
            if not _call(by, {"group"}) or len(by) != 4:
                return None
            group = self._dimension(data, by[2])
            if group is None:
                return None
        keys = keys | {group}
        if not all(source in self._sources(data, key) for key in keys) or len(tail) < 2:
            return None
        aliases: dict[str, set[str]] = {}
        operands: set[str] = set()
        for stage in tail[:-1]:
            if not _call(stage, {"select"}):
                return None
            projection: dict[str, set[str]] = {}
            for item in _parts(stage[2:-1], ","):
                if (
                    len(item) < 3
                    or item[1] != ":"
                    or not item[0].isidentifier()
                    or item[0] in projection
                ):
                    return None
                reads = self._scalar(data, field, item[2:], keys, seen, aliases)
                if reads is None:
                    return None
                operands.update(reads)
                projection[item[0]] = reads
            aliases = projection
        reducer = tail[-1]
        if (
            not _call(reducer, _REDUCERS)
            or len(reducer) != 4
            or not aliases.get(reducer[2])
        ):
            return None
        # A unique listing must come from the fact whose values it reduces.
        # Merely reaching a pair of shared dimensions does not identify it.
        if unique and operands != {source}:
            return None
        self.listed.add(source)
        if unique:
            self.uniques.add(source)
        return operands | {source}

    def _scalar(
        self,
        data: AmlBlock,
        field: AmlField,
        terms: Tokens,
        keys: set[str],
        seen: set[AmlField],
        aliases: dict[str, set[str]],
    ) -> set[str] | None:
        reads: set[str] = set()
        i = 0
        while i < len(terms):
            term = terms[i]
            start = i
            i += 1
            following = terms[i : i + 1]
            if term == "percent_of_total" and following == ("(",):
                depth, end = 1, i + 1
                while depth and end < len(terms):
                    depth += (terms[end] == "(") - (terms[end] == ")")
                    end += 1
                named = terms[end - 2]
                self.totals.add(named.strip("'\"") if named[0] in "'\"" else "")
            # A value, not a modifier's name or a case's keyword, may carry a
            # with_relationships. It is then read on the joins the pins leave:
            # anfra works out that value alone with them, the wrapper around it
            # is applied per group afterwards, and every fact in it must reach
            # the groups on those joins, not on the dataset's own.
            if (
                (term == "(" or term[0].isalpha() or term.startswith("_"))
                and terms[max(start - 1, 0) : start] != ("|",)
                and following != (":",)
                and (pin := _pin(terms, start)) is not None
            ):
                scope = self.intervals.pinned_scope(
                    data, _parts(terms[pin[0] + 3 : pin[1]], ",")
                )
                if isinstance(scope, AmlBlock):
                    self.scopes.append(scope)
                if self._pinned(data):
                    self._no(
                        "with_relationships",
                        "one with_relationships is written inside another",
                        "Write one with_relationships around the value it changes",
                    )
                    return None
                # anfra applies a pipe to everything before it, up to the
                # bracket or comma: a + b | with_relationships(...) reads a on
                # the pinned joins too. So a pinned value stands alone between
                # brackets or commas, where what it applies to is plain.
                before = terms[start - 1] if start else "("
                after = terms[pin[1] + 1 : pin[1] + 2] or (")",)
                if before not in ("(", ",", ":") or after[0] not in (")", ",", "|"):
                    written = terms[max(start - 1, 0) : pin[1] + 2]
                    self._no(
                        show(" ".join(written)),
                        "a pipe applies to everything before it, so the check "
                        "reads a with_relationships only on a value that stands "
                        "alone between brackets or commas",
                        "Put the value and its pipe in brackets: "
                        "(<value> | with_relationships(...))",
                    )
                    return None
                if isinstance(scope, Stop):
                    self.stop = self.stop or scope
                    return None
                found = self._scalar(
                    scope, field, terms[start : pin[0]], keys, seen, aliases
                )
                if found is None:
                    return None
                reads.update(found)
                i = pin[1] + 1
                continue
            if term == "|" and terms[i : i + 1] != ("of_all",):
                if (
                    not following
                    or following[0] not in _GROUPED
                    or terms[i + 1 : i + 2] != ("(",)
                ):
                    self._no(
                        f"| {' '.join(following) or term}",
                        f"the check cannot read | {' '.join(following)} after a value",
                        "After a value write | where(...), | of_all(<dimension>), "
                        "| with_relationships(...) or one of "
                        + ", ".join(sorted(_GROUPED)),
                    )
                    return None
            elif term == "|":
                # Excluding one unrelated dimension leaves the outer split and
                # any inner group keys intact. Whole-model overrides are opaque.
                if terms[i : i + 2] != ("of_all", "(") or terms[i + 3 : i + 4] != (
                    ")",
                ):
                    self._no(
                        "| of_all",
                        "the check reads of_all only with one dimension",
                        "Write | of_all(<model>.<dimension>), or work the total "
                        "out in a measure of the model",
                    )
                    return None
                excluded = self._dimension(data, terms[i + 2])
                if excluded is None:
                    return None
                if excluded in keys:
                    self._no(
                        f"of_all({terms[i + 2]})",
                        f"its total leaves out {excluded}, the model this table "
                        "groups by, so each group would not read its own rows",
                        f"Split by a field outside {excluded}",
                    )
                    return None
                self.left_out.add(excluded)
                i += 4
            elif term[0].isalpha() or term.startswith("_"):
                if following == ("(",):
                    if term not in _GROUPED:
                        self._no(
                            f"{term}(",
                            f"the check cannot prove {term}() for each group",
                            "Use one of "
                            + ", ".join(sorted(_GROUPED))
                            + ", or work the value out in a measure of the model",
                        )
                        return None
                elif following == (":",):
                    if term not in {"when", "then", "else"}:
                        self._no(f"{term}:", f"the check cannot read {term}: here")
                        return None
                elif term in aliases:
                    reads.update(aliases[term])
                elif term not in {"and", "or", "true", "false", "null"}:
                    target = self.fields.get(
                        term if "." in term else f"{field.owner}.{term}"
                    )
                    if target is None or (
                        target.kind == "metric" and target.owner != data.name
                    ):
                        self._no(term, f"{term} is no field of {data.name}")
                        return None
                    found = self._reads(data, target, keys, seen)
                    if found is None:
                        return None
                    reads.update(found)
            elif term not in {
                "(",
                ")",
                ":",
                ",",
                "=",
                "!",
                "<",
                ">",
                "+",
                "-",
                "/",
                "*",
            } and not (term[0].isdigit() or term.startswith(("'", '"'))):
                self._no(term, f"the check cannot read {term} in a metric")
                return None
        return reads
