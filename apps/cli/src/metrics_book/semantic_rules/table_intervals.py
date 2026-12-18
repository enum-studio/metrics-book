"""Prove calendar snapshots and day-by-day totals over declared date intervals."""

import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, replace

from metrics_book.semantic_rules.aml import TOKEN, AmlBlock, AmlField
from metrics_book.semantic_rules.breakdown_metric import grouped_expression
from metrics_book.semantic_rules.unique_source import unique_listing_paths

_NAME = r"[A-Za-z_]\w*"
_FIELD = rf"{_NAME}\.{_NAME}"
_SOURCE = re.compile(rf'\{{\{{\s*#SOURCE\.(?:{_NAME}|"{_NAME}")\s*\}}\}}')
_SNAPSHOT = re.compile(
    rf"(?P<date>{_FIELD}) = = \( max \( (?P=date) \) "
    rf"\| where \( (?P<flag>{_FIELD}) \) \)"
)
_INTERVAL = re.compile(
    rf"\s*(?P<start>{_FIELD})\s*<=\s*(?P<day>{_FIELD})\s+and\s+"
    rf"(?:(?P<end>{_FIELD})|coalesce\(\s*(?P<open_end>{_FIELD})\s*,\s*@\d{{4}}-\d{{2}}-\d{{2}}\s*\))"
    r"\s*>\s*(?P=day)\s*"
)
_LAST = re.compile(rf"(?P<date>{_FIELD}) = = max \( (?P=date) \)")
_NAMED_OFF = re.compile(rf"relationship \( '(?P<name>{_NAME})' , false \)")
_SWITCH = re.compile(
    rf"relationship \( (?P<left>{_FIELD}) > (?P<right>{_FIELD}) , "
    r"(?P<state>true|false) , 'one_way' \)"
)

# A calendar's first or last day passing a row filter of that calendar, kept at
# the calendar's own grains: no other grouping or filter reaches it.
_BOUND = re.compile(
    rf"(?P<date>(?P<calendar>{_NAME})\.{_NAME}) = = \( (?:max|min) \( (?P=calendar) "
    rf"\| filter \( (?P<flag>.+) \) , (?P=date) \) "
    rf"\| keep_grains \( (?P=calendar) \) \)"
)
_ROW_WORDS = {"true", "false", "null", "and", "or", "is", "not", "in", "between"}
# SQL as a row-local dimension may write it. A text literal holds no backslash,
# since warehouses disagree on whether one escapes the closing quote. A comment
# is refused where it opens: a quote inside one would otherwise read as the
# start of a literal and hide the code after it.
_SQL = re.compile(
    r"""(?P<skip>\s+)
    |(?P<string>'(?:[^'\\]|'')*')
    |(?P<number>\d+(?:\.\d+)?(?![\w.]))
    |(?P<word>[A-Za-z_]\w*)
    |(?P<comment>--|/\*|\*/|//)
    |(?P<punct>[()\[\],!=<>+\-*/])
    |(?P<other>.)""",
    re.DOTALL | re.VERBOSE,
)
_SQL_WORDS = _ROW_WORDS | {"case", "when", "then", "else", "end"}
ROW_SQL = (
    "{{ #SOURCE.<column> }}, text and number literals, comparisons, arithmetic, "
    "and, or, not, is, in, between, coalesce and case when then else end"
)


@dataclass(frozen=True)
class Stop:
    """Where a proof stopped: the construct, why, and what would pass."""

    value: str
    reason: str
    suggestion: str


def show(condition: str) -> str:
    """A filter as its author wrote it, from the spaced tokens it is kept as."""
    text = re.sub(r"(\w) \( ", r"\1(", condition).replace("( ", "(")
    text = re.sub(r" ([),])", r"\1", text)
    return re.sub(r"([=!<>]) =", r"\1=", text)


def _predicate(condition: str) -> tuple[set[str], str | None]:
    """The fields a row predicate names, and the first token that is no part of
    one: an aggregate, a grouping modifier or another function."""
    tokens = [m for m in TOKEN.finditer(condition) if m.lastgroup != "skip"]
    fields: set[str] = set()
    for i, token in enumerate(tokens):
        word = token[0]
        if token.lastgroup == "word":
            if i + 1 < len(tokens) and tokens[i + 1][0] == "(":
                if word not in {"coalesce", "and", "or", "not", "in"}:
                    return fields, f"{word}("
            elif re.fullmatch(_FIELD, word):
                fields.add(word)
            elif word not in _ROW_WORDS and not re.fullmatch(r"\d+(?:\.\d+)?", word):
                return fields, word
        elif token.lastgroup != "string" and word not in "()[],!=<>+-*/@":
            return fields, word
    return fields, None


def _predicate_fields(condition: str) -> set[str] | None:
    """Names used by a row predicate with no aggregates or grouping modifiers."""
    fields, stop = _predicate(condition)
    return fields if stop is None else None


def _row_sql_stop(expression: str) -> str | None:
    """The first token of a dimension's SQL that could read beyond its own row.

    Every token is a literal, an operator, a null standing for one of the row's
    own columns, or a keyword of and, or, not, is, in, between, coalesce and
    case. A comment is no such token: --, /* and // stop the proof, so what the
    tokens say is what the warehouse runs. No expression built from those tokens
    alone, however it is bracketed, can name another table, a subquery, a
    window, an aggregate or a function whose answer changes between calls. So
    its value depends on its row alone, and grouping by it is grouping by a
    stored column."""
    tokens = [m for m in _SQL.finditer(expression) if m.lastgroup != "skip"]
    for i, token in enumerate(tokens):
        text = token[0]
        if token.lastgroup in ("other", "comment"):
            return text
        if token.lastgroup == "word":
            word = text.lower()
            called = i + 1 < len(tokens) and tokens[i + 1][0] == "("
            if word == "coalesce" and called:
                continue
            if word not in _SQL_WORDS:
                return f"{text}(" if called else text
    return None


def _split(tokens: tuple[str, ...]) -> list[tuple[str, ...]]:
    """The arguments between a call's brackets, split at its own commas."""
    parts: list[tuple[str, ...]] = []
    start = depth = 0
    for i, token in enumerate(tokens):
        if token == "," and not depth:
            parts.append(tokens[start:i])
            start = i + 1
        depth += (token == "(") - (token == ")")
    return [*parts, tokens[start:]]


class TableIntervals:
    def __init__(self, fields: dict[str, AmlField]) -> None:
        self.fields = fields

    @staticmethod
    def row_local(field: AmlField) -> bool:
        return TableIntervals.row_stop(field) is None

    @staticmethod
    def row_stop(field: AmlField) -> str | None:
        """What stops a field from being a dimension of its own row, if anything."""
        if field.kind != "dimension":
            return f"a {field.kind}"
        if field.model is not None:
            return "a dimension a dataset declares"
        if field.aql:
            return "@aql"
        if field.bare:
            return None
        # A row-local SQL expression can compare its own physical columns.
        # After removing those references, only literals and row operators remain.
        expression, columns = _SOURCE.subn("null", field.definition or "")
        if not columns:
            return "no {{ #SOURCE.<column> }}"
        if _predicate_fields(expression) == set():
            return None
        # The same proof with case. Its keywords are SQL's alone, so only a
        # dimension's SQL is read this way, never an AQL filter.
        return _row_sql_stop(expression)

    def _dimension(self, name: str, model: str, kind: str) -> bool:
        field = self.fields.get(name)
        return bool(
            field
            and self.row_local(field)
            and field.owner == model
            and field.type == kind
        )

    def snapshot(self, data: AmlBlock, condition: str) -> str | None:
        """A date compared to the last date passing a flag on that calendar."""
        match = _SNAPSHOT.fullmatch(condition)
        if match:
            name = match["date"]
            model = name.partition(".")[0]
            if (
                model in data.models
                and self._dimension(name, model, "date")
                and self._dimension(match["flag"], model, "truefalse")
            ):
                return name
        return None

    def _bridges(self, data: AmlBlock, day: str) -> dict[int, str]:
        """A single fact row's half-open interval, covering this calendar's days."""
        calendar = day.partition(".")[0]
        field = self.fields.get(day)
        if (
            not self._dimension(day, calendar, "date")
            or not field
            or not field.primary_key
        ):
            return {}
        found = {}
        for detail in data.join_details:
            fact, _, model, key, active, _, operator = data.relationships[detail.index]
            if (
                not active
                or operator != "many_to_many"
                or f"{model}.{key}" != day
                or detail.pairs
                or not detail.match
            ):
                continue
            match = _INTERVAL.fullmatch(detail.match)
            if (
                match
                and match["day"] == day
                and self._dimension(match["start"], fact, "date")
                and self._dimension(match["end"] or match["open_end"], fact, "date")
            ):
                found[detail.index] = fact
        return found

    def snapshot_sources(self, data: AmlBlock, day: str) -> set[str]:
        return set(self._bridges(data, day).values())

    def own_latest_date(self, data: AmlBlock, condition: str) -> str | None:
        """An unpinned maximum must read the filtered fact's own date."""
        match = _LAST.fullmatch(condition)
        if match:
            name = match["date"]
            model = name.partition(".")[0]
            if model in data.models and self._dimension(name, model, "date"):
                return model
        return None

    def predicate_models(self, condition: str) -> set[str] | None:
        fields = _predicate_fields(condition)
        if fields is None:
            return None
        models = set()
        for name in fields:
            field = self.fields.get(name)
            if field is None or not self.row_local(field):
                return None
            models.add(field.owner)
        return models

    def predicate_stop(self, condition: str) -> str:
        """The part of a filter that is no row predicate on governed columns."""
        fields, stop = _predicate(condition)
        if stop is not None:
            return stop
        return next(
            (
                name
                for name in sorted(fields)
                if (field := self.fields.get(name)) is None or not self.row_local(field)
            ),
            condition,
        )

    def calendar_bound(self, data: AmlBlock, condition: str) -> str | None:
        """The calendar whose first or last day passing its own row filter a
        value is read on: <date> == (max(<calendar> | filter(<row filter>),
        <date>) | keep_grains(<calendar>)).

        The day is worked out over the calendar's rows alone. keep_grains drops
        every grouping and filter on another model, so a split by a field
        outside the calendar reads one day for every group, and the same day
        when the answer is narrowed to one group. The calendar's own filters
        stay: a period on its date moves the day into that period."""
        match = _BOUND.fullmatch(condition)
        if not match:
            return None
        calendar, flag = match["calendar"], match["flag"]
        depth = 0
        for token in flag.split(" "):
            depth += (token == "(") - (token == ")")
            if depth < 0 or (token == "," and not depth):
                return None
        if (
            depth
            or calendar not in data.models
            or not self._dimension(match["date"], calendar, "date")
            or self.predicate_models(flag) != {calendar}
        ):
            return None
        return calendar

    def pinned_scope(
        self, data: AmlBlock, pins: Sequence[tuple[str, ...]]
    ) -> AmlBlock | Stop:
        """The dataset as with_relationships(pins) leaves it for its receiver.

        Each pin names one join the dataset declares and sets whether it is in
        force. Switching a join off only removes routes. Switching one on is
        read only for one column equal to one column, many-to-one or one-to-one
        as declared: any other join could repeat a fact's rows."""
        joins = list(data.relationships)
        supported = set(data.equality_joins())
        named = {detail.name: detail.index for detail in data.join_details}
        touched: set[int] = set()
        for pin in pins:
            written = show(" ".join(pin))

            def stop(reason: str, written: str = written) -> Stop:
                return Stop(
                    f"with_relationships({written})",
                    f"the pin {reason}",
                    "Write each pin as relationship(<from> > <to>, true) or "
                    "relationship(<from> > <to>, false) for a join in the "
                    "dataset's relationships",
                )

            entry, options = pin, ["true"]
            if pin[:2] == ("relationship", "(") and pin[-1:] == (")",):
                entry, *rest = _split(pin[2:-1])
                if any(len(option) != 1 for option in rest):
                    return stop("has options the check does not read")
                options = [option[0] for option in rest] or ["true"]
            if options[0] not in ("true", "false") or options[1:] not in (
                [],
                ["'one_way'"],
                ["'two_way'"],
            ):
                return stop("has options the check does not read")
            active = options[0] == "true"
            operator = entry[1] if len(entry) == 3 else ""
            if len(entry) == 1 and re.fullmatch(rf"'{_NAME}'", entry[0]):
                found = [named[entry[0][1:-1]]] if entry[0][1:-1] in named else []
                if active:
                    return stop("switches on a named Relationship block")
            elif operator in (">", "-") and all(
                re.fullmatch(_FIELD, side) for side in entry[::2]
            ):
                ends = (entry[0], entry[2])
                found = [
                    i
                    for i, j in enumerate(joins)
                    if (f"{j[0]}.{j[1]}", f"{j[2]}.{j[3]}")
                    in (ends, ends[::-1] if operator == "-" else ends)
                ]
            else:
                return stop("is written in a form the check does not read")
            if len(found) != 1:
                return stop("is not one relationship the dataset declares")
            index = found[0]
            join = joins[index]
            if active and (join not in supported or join[6] != operator):
                return stop(
                    "switches on a join the dataset does not declare as this one "
                    "column equal to one column"
                )
            if index in touched:
                return stop("names a join a second time")
            touched.add(index)
            direction = options[1][1:-1] if len(options) > 1 else join[5]
            joins[index] = (*join[:4], active, direction, join[6])
        return replace(data, relationships=tuple(joins))

    def _filters(self, conditions: Iterable[str], models: set[str]) -> bool:
        return all(
            (used := self.predicate_models(condition)) is not None and used <= models
            for condition in conditions
        )

    def _pinned(
        self,
        data: AmlBlock,
        pins: Sequence[tuple[str, ...]],
        day: str,
        activate: str | None = None,
    ) -> AmlBlock | None:
        """Apply exact date joins and disable named intervals."""
        joins = list(data.relationships)
        supported = set(data.equality_joins())
        bridges = self._bridges(data, day)
        touched: set[int] = set()
        for pin in pins:
            written = " ".join(pin)
            switch = _SWITCH.fullmatch(written)
            if switch and switch["right"] == day:
                active = switch["state"] == "true"
                if active and activate != switch["left"]:
                    return None
                candidates = [
                    i
                    for i, j in enumerate(joins)
                    if (f"{j[0]}.{j[1]}", f"{j[2]}.{j[3]}") == (switch["left"], day)
                ]
                if len(candidates) != 1:
                    return None
                index = candidates[0]
                if joins[index] not in supported or joins[index][5:] != (
                    "one_way",
                    ">",
                ):
                    return None
            elif named := _NAMED_OFF.fullmatch(written):
                found = [d.index for d in data.join_details if d.name == named["name"]]
                if len(found) != 1 or found[0] not in bridges:
                    return None
                index, active = found[0], False
            else:
                return None
            join = data.relationships[index]
            if index in touched or join[4] == active:
                return None
            joined = (*join[:4], active, *join[5:])
            joins[index] = joined
            touched.add(index)
        return replace(data, relationships=tuple(joins))

    def balance_snapshot(
        self,
        data: AmlBlock,
        name: str,
        conditions: Iterable[str],
        pins: Sequence[tuple[str, ...]],
    ) -> tuple[AmlBlock, AmlField] | None:
        """A fact at its latest date, using its own join to the calendar."""
        filters = list(conditions)
        last = _LAST.fullmatch(filters[0]) if len(filters) == 1 else None
        measure = self.fields.get(name)
        if (
            not last
            or not measure
            or measure.kind != "measure"
            or not self._dimension(last["date"], measure.owner, "date")
        ):
            return None
        enabled = [
            m
            for pin in pins
            if (m := _SWITCH.fullmatch(" ".join(pin))) and m["state"] == "true"
        ]
        if len(enabled) != 1 or enabled[0]["left"] != last["date"]:
            return None
        day = enabled[0]["right"]
        field = self.fields.get(day)
        if (
            not field
            or not field.primary_key
            or not self._dimension(day, day.partition(".")[0], "date")
        ):
            return None
        scoped = self._pinned(data, pins, day, last["date"])
        return (scoped, measure) if scoped else None

    def direct_aggregate(self, measure: AmlField, filter_models: set[str]) -> bool:
        """One reducer on the measure's own field, filtered by reachable dimensions."""
        if not measure.definition or not measure.aql:
            return False
        reading = grouped_expression(measure.definition)
        terms = reading.rest
        if (
            len(terms) != 4
            or terms[0] not in {"sum", "count", "count_distinct", "avg", "min", "max"}
            or terms[1] != "("
            or terms[3] != ")"
            or not self._filters(reading.filters, filter_models)
        ):
            return False
        operand = self.fields.get(terms[2])
        return bool(
            operand and self.row_local(operand) and operand.owner == measure.owner
        )

    def daily_total(
        self,
        data: AmlBlock,
        day: str,
        groups: set[str],
        pins: Sequence[tuple[str, ...]],
        projection: tuple[str, ...],
        reducer: tuple[str, ...],
        filters: Iterable[str],
    ) -> set[str] | None:
        """A per-day measure, summed after the declared date joins are disabled."""
        if (
            len(projection) != 6
            or projection[:2] != ("select", "(")
            or projection[3] != ":"
            or projection[-1] != ")"
            or not projection[2].isidentifier()
            or reducer != ("sum", "(", projection[2], ")")
        ):
            return None
        measure = self.fields.get(projection[4])
        if (
            not measure
            or measure.kind != "measure"
            or not measure.aql
            or not measure.definition
        ):
            return None
        fact = measure.owner
        calendar = day.partition(".")[0]
        if fact == calendar or not self._filters(filters, {fact, calendar}):
            return None
        if not self.direct_aggregate(measure, {fact}):
            return None
        scope = self._pinned(data, pins, day)
        if scope is None:
            return None
        supported = set(scope.equality_joins())
        listing = unique_listing_paths(scope, calendar, groups)
        if listing is None or listing[0] != calendar:
            return None
        bridges = self._bridges(scope, day)
        # The chosen route from the calendar to every outer group crosses
        # exactly the measured fact's interval before following its equality joins.
        for group in groups:
            path = listing[1][group]
            other = [i for i in path if scope.relationships[i] not in supported]
            if len(other) != 1 or bridges.get(other[0]) != fact:
                return None
        return {fact}
