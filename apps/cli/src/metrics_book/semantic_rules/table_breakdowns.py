"""Prove that each fact in a grouped table metric can be grouped by its row field."""

from collections.abc import Sequence

from metrics_book.semantic_rules.aml import AmlBlock, AmlField
from metrics_book.semantic_rules.breakdown_metric import grouped_expression
from metrics_book.semantic_rules.table_intervals import TableIntervals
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


class TableBreakdowns:
    def __init__(self, blocks: Sequence[AmlBlock]) -> None:
        self.datasets = {b.name: b for b in blocks if b.kind == "dataset"}
        self.fields = {f"{b.name}.{f.name}": f for b in blocks for f in b.fields}
        self.intervals = TableIntervals(self.fields)
        self.sources: dict[tuple[str, str, tuple[bool, ...]], set[str]] = {}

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

    def splits(self, dataset: str, metric: str, rows: str) -> bool:
        data = self.datasets[dataset]
        group = self._dimension(data, rows)
        field = self.fields.get(f"{dataset}.{metric}")
        if group is None or field is None:
            return False
        return bool(self._reads(data, field, {group}, set()))

    def _reads(
        self, data: AmlBlock, field: AmlField, keys: set[str], seen: set[AmlField]
    ) -> set[str] | None:
        if field.kind == "dimension":
            source = field.model or field.owner
            return (
                {source}
                if self.intervals.row_local(field)
                and all(source in self._sources(data, key) for key in keys)
                else None
            )
        if field in seen or not field.definition or not field.aql:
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
            if scoped is None:
                return None
            scope, measure = scoped
            reached = {
                model
                for model in scope.models
                if measure.owner in self._sources(scope, model)
            }
            if (
                not self.intervals.direct_aggregate(measure, reached)
                or not keys <= reached
            ):
                return None
            return {measure.owner}
        head, *tail = stages
        if (
            _call(head, {"unique"})
            and len(head) == 4
            and len(tail) == 3
            and _call(tail[-1], {"with_relationships"})
        ):
            return self.intervals.daily_total(
                data,
                head[2],
                keys,
                _parts(tail[-1][2:-1], ","),
                tail[0],
                tail[1],
                reading.filters,
            )
        if head[:1] == ("unique",) or any(stage[:1] == ("group",) for stage in tail):
            reads = self._pipeline(data, field, stages, keys, seen)
        else:
            reads = self._scalar(data, field, terms, keys, seen, {})
        if not reads:
            return None
        # A where on one operand of a multi-fact expression must be proved
        # from that operand, even when a sibling reads the predicate's model.
        for end, condition in reading.filter_ends:
            receiver = _receiver(terms, end)
            sources: set[str] | None
            if receiver == reading.rest:
                sources = reads
            elif len(receiver) == 1 and receiver[0] in data.models:
                sources = {receiver[0]}
            elif _call(receiver, {"unique"}) and len(receiver) == 4:
                group = self._dimension(data, receiver[2])
                sources = {group} if group and group in reads else None
            else:
                sources = self._scalar(data, field, receiver, keys, seen, {})
            if not sources or not self._filter_applies(data, condition, sources):
                return None
        return reads

    def _filter_applies(
        self, data: AmlBlock, condition: str, sources: set[str]
    ) -> bool:
        if date := self.intervals.snapshot(data, condition):
            return sources <= self._sources(
                data, date.partition(".")[0]
            ) | self.intervals.snapshot_sources(data, date)
        if fact := self.intervals.own_latest_date(data, condition):
            return sources == {fact}
        models = self.intervals.predicate_models(condition)
        return models is not None and all(
            sources <= self._sources(data, model) for model in models
        )

    def _dimension(self, data: AmlBlock, name: str) -> str | None:
        field = self.fields.get(name)
        if field is None or not self.intervals.row_local(field):
            return None
        model = field.model or field.owner
        return model if model in data.models else None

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
        unique = _call(head, {"unique"}) and len(head) == 4
        if unique:
            group = self._dimension(data, head[2])
            if group is None:
                return None
            source = unique_listing_model(data, group, keys)
            if source is None or source != group:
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
            i += 1
            following = terms[i : i + 1]
            if term == "|" and terms[i : i + 1] != ("of_all",):
                if (
                    not following
                    or following[0] not in _GROUPED
                    or terms[i + 1 : i + 2] != ("(",)
                ):
                    return None
            elif term == "|":
                # Excluding one unrelated dimension leaves the outer split and
                # any inner group keys intact. Whole-model overrides are opaque.
                if terms[i : i + 2] != ("of_all", "(") or terms[i + 3 : i + 4] != (
                    ")",
                ):
                    return None
                excluded = self._dimension(data, terms[i + 2])
                if excluded is None or excluded in keys:
                    return None
                i += 4
            elif term[0].isalpha() or term.startswith("_"):
                if following == ("(",):
                    if term not in _GROUPED:
                        return None
                elif following == (":",):
                    if term not in {"when", "then", "else"}:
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
                return None
        return reads
