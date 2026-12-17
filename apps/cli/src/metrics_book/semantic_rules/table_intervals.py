"""Prove calendar snapshots and day-by-day totals over declared date intervals."""

import re
from collections.abc import Iterable, Sequence
from dataclasses import replace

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


def _predicate_fields(condition: str) -> set[str] | None:
    """Names used by a row predicate with no aggregates or grouping modifiers."""
    tokens = [m for m in TOKEN.finditer(condition) if m.lastgroup != "skip"]
    fields: set[str] = set()
    for i, token in enumerate(tokens):
        word = token[0]
        if token.lastgroup == "word":
            if i + 1 < len(tokens) and tokens[i + 1][0] == "(":
                if word not in {"coalesce", "and", "or", "not", "in"}:
                    return None
            elif re.fullmatch(_FIELD, word):
                fields.add(word)
            elif word not in {
                "true",
                "false",
                "null",
                "and",
                "or",
                "is",
                "not",
                "in",
                "between",
            } and not re.fullmatch(r"\d+(?:\.\d+)?", word):
                return None
        elif token.lastgroup != "string" and word not in "()[],!=<>+-*/@":
            return None
    return fields


class TableIntervals:
    def __init__(self, fields: dict[str, AmlField]) -> None:
        self.fields = fields

    @staticmethod
    def row_local(field: AmlField) -> bool:
        if field.kind != "dimension" or field.model is not None or field.aql:
            return False
        if field.bare:
            return True
        # A row-local SQL expression can compare its own physical columns.
        # After removing those references, only literals and row operators remain.
        expression, columns = _SOURCE.subn("null", field.definition or "")
        return columns > 0 and _predicate_fields(expression) == set()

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
