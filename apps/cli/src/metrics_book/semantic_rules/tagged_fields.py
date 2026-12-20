"""Which mart columns a semantic field reads, how it reads them, and the policy
tags they bring, as the files alone tell it.

The catalog sync tags fields for masking and fails closed (`catalog/policy_tags.py`
in the runner). This reader serves `mb check`'s warnings about a tag, so it also
says whether a column gives a field its value, filters it or is only counted.
It does not know a `type: 'query'` model's columns or a column no dbt YAML
declares.
"""

import re
from collections.abc import Callable, Collection, Iterable, Iterator
from dataclasses import dataclass, replace
from typing import Literal

from metrics_book.project.policy_tags import TEMPORAL, TEXT, DbtColumn, aml_tags
from metrics_book.semantic_rules.aml import TOKEN, AmlBlock, AmlField

# The mart an AML model reads, as its table_name names it.
MART_TABLE = re.compile(r'"marts"\."([^"]+)"|marts\.([A-Za-z0-9_]+)')
# A column a semantic field reads from its model's table.
SOURCE_COLUMN = re.compile(r'#SOURCE\."?(\w+)')
QUOTED = re.compile(r'"(\w+(?:\.\w+)*)"')
TEMPLATE = re.compile(r"\{\{(.*?)\}\}", re.DOTALL)
SOURCE = "SOURCE."
Aggregate = Literal["", "count", "total"]
COUNTS = frozenset({"count", "count_distinct"})
TOTALS = frozenset({"sum", "avg", "average", "min", "max"})
FILTERS = frozenset({"where", "filter"})
# The types of a dimension that names or dates a value, never is one.
NOT_AMOUNTS = frozenset({"text", "date", "datetime", "timestamp", "truefalse"})

# What a definition uses a name for: its value, a filter over rows, or neither,
# such as a divisor or a case's `when:`.
Use = Literal["value", "filter", "other"]


@dataclass(frozen=True)
class Reference:
    """A name a definition reads: `model.field`, `field` or `#SOURCE.column`."""

    name: str
    use: Use
    # Inside a count, at any depth.
    counted: bool
    # The aggregate whose whole argument the name is, as in `sum(a.b)`.
    aggregate: Aggregate
    # The name is the whole definition.
    whole: bool


@dataclass(frozen=True)
class Read:
    """What a field reads, through every field it names: a mart column, as
    `<mart>.<column>`, `<mart>.*` where the column cannot be told, or "" for a
    tag a field on the way declares itself."""

    column: str
    tags: frozenset[str]
    use: Use = "value"
    counted: bool = False
    # The column as it is stored, under no expression and no aggregate yet.
    bare: bool = False
    # What an aggregate made of the bare column. "" when an expression came
    # first: the API refuses that for a masked column, whatever its tag allows.
    aggregate: Aggregate = ""


@dataclass
class _Call:
    name: str
    use: Use
    counted: bool
    when: bool = False
    arguments: int = 1


def references(definition: str) -> Iterator[Reference]:
    """Every name a definition reads, in order. A function and the label of an
    argument are no reads."""
    plain = TEMPLATE.sub(r" \1 ", QUOTED.sub(r"\1", definition))
    tokens = [token for token in TOKEN.finditer(plain) if token.lastgroup != "skip"]
    calls = [_Call("", "value", counted=False)]

    def text(index: int) -> str:
        return tokens[index][0].lower() if 0 <= index < len(tokens) else ""

    for index, token in enumerate(tokens):
        call, word = calls[-1], token[0]
        if word == "(":
            named = index > 0 and tokens[index - 1].lastgroup == "word"
            name = text(index - 1) if named else ""
            before = text(index - 2 if named else index - 1)
            # `x | where(...)` holds conditions alone, `where(x, ...)` its value
            # first. SQL writes `sum(x) filter (...)`.
            piped = name in FILTERS and before in ("|", ")")
            calls.append(
                _Call(
                    name,
                    "filter" if piped else _use(call, before),
                    counted=call.counted or name in COUNTS,
                )
            )
        elif word == ")" and len(calls) > 1:
            calls.pop()
        elif word == ",":
            call.when = False
            call.arguments += 1
            if call.name in FILTERS:
                call.use = "filter"
        elif token.lastgroup != "word" or word.strip(".")[:1].isdigit():
            continue
        elif text(index + 1) == ":" and text(index + 2) != ":":
            call.when = call.name == "case" and word.lower() == "when"
        elif text(index + 1) != "(":
            start = index - 1 if text(index - 1) == "#" else index
            before, after = text(start - 1), text(index + 1)
            if before == "distinct":
                before = text(start - 2)
            alone = before in ("(", ",") and after in (")", ",")
            yield Reference(
                f"#{word}" if start < index else word,
                _use(call, before),
                call.counted,
                _aggregate(call.name) if alone else "",
                whole=before == after == "",
            )


def _aggregate(function: str) -> Aggregate:
    if function in COUNTS:
        return "count"
    return "total" if function in TOTALS else ""


def _use(call: _Call, before: str) -> Use:
    """What a name or a call is used for inside `call`, after the token
    `before`."""
    if call.use != "value":
        return call.use
    divides = before == "/" or (call.name == "safe_divide" and call.arguments > 1)
    return "other" if divides or call.when else "value"


def _through(reference: Reference, read: Read) -> Read:
    """What a field reads through a name it holds. A filter stays one, and so
    does what an aggregate made."""
    use = read.use if reference.use == "value" else reference.use
    return replace(
        read,
        use="filter" if read.use == "filter" else use,
        counted=read.counted or reference.counted,
        bare=read.bare and reference.whole,
        aggregate=read.aggregate or (reference.aggregate if read.bare else ""),
    )


class TaggedFields:
    """Reads the fields of a project's AML over the columns its dbt YAML
    declares. `carried` gives the policy tags of a declared column."""

    def __init__(
        self,
        names: Collection[str],
        columns: Iterable[DbtColumn],
        blocks: Iterable[AmlBlock],
        carried: Callable[[DbtColumn], set[str]],
    ) -> None:
        self.names = names
        self.carried = carried
        self.blocks = list(blocks)
        models = [block for block in self.blocks if block.kind == "model"]
        # By exact name first: two models may differ by case alone.
        self.models = {block.name.lower(): block for block in models}
        self.models |= {block.name: block for block in models}
        # A dimension written in a dataset goes by its model's name, and by the
        # dataset's where metric_values.yml gives a bare one. Two datasets may
        # each write one of the same name, so a name stands for them all.
        self.fields: dict[str, list[tuple[AmlField, AmlBlock]]] = {}
        for block in self.blocks:
            for field in block.fields:
                for owner in {block.name, field.model or block.name}:
                    key = f"{owner}.{field.name}".lower()
                    self.fields.setdefault(key, []).append((field, block))
        self.marts: dict[str, dict[str, DbtColumn]] = {}
        for column in columns:
            if column.kind == "model":
                owned = self.marts.setdefault(column.owner, {})
                owned[column.name.lower()] = column
        self._reads: dict[AmlField, frozenset[Read]] = {}

    def metrics(self, name: str) -> list[tuple[AmlField, AmlBlock]]:
        """Every dataset's metric of a bare name."""
        return [
            (field, block)
            for block in self.blocks
            for field in block.fields
            if field.kind == "metric" and field.name == name
        ]

    def dimension_tags(self, dimension: str) -> set[str]:
        """A dimension's policy tags: its own `policy:` tag, or one a column it
        reads declares or inherits and does not declassify. A dimension no
        #SOURCE reference ties to a column takes every tag of its mart, and one
        a dataset writes in @aql also the tags of the fields it names, such as
        its metrics."""
        found: set[str] = set()
        for field, block in self.fields.get(dimension.lower(), ()):
            if field.kind != "dimension":
                continue
            model = field.model or block.name
            named = SOURCE_COLUMN.findall(field.definition or "")
            if field.definition is None:
                named = [field.name]
            found.update(tag for tag in aml_tags(field.tags) if tag in self.names)
            for read in [self._column(model, name) for name in named] or [
                self._every_column(model)
            ]:
                found |= read.tags
            if field.aql and block.kind == "dataset":
                for read in self.reads(field, block):
                    found |= read.tags
        return found

    def reads(self, field: AmlField, block: AmlBlock) -> frozenset[Read]:
        """Every column a field reads, its own and those of the fields it names."""
        if field in self._reads:
            return self._reads[field]
        # A field that names itself through others reads nothing more there.
        self._reads[field] = frozenset()
        dimension = field.kind == "dimension"
        model = field.model or (block.name if block.kind == "model" else None)
        found: set[Read] = set()
        unresolved = []
        for reference in (
            [Reference(f"#{SOURCE}{field.name}", "value", False, "", whole=True)]
            if dimension and field.definition is None
            else references(field.definition or "")
        ):
            hits = self._find_hits(reference.name, field, block, model)
            unresolved.append(hits is None)
            for hit in hits or ():
                below = {hit} if isinstance(hit, Read) else self.reads(*hit)
                found |= {_through(reference, read) for read in below}
        if model is not None and all(unresolved) and (unresolved or dimension):
            found.add(self._every_column(model))
        own = frozenset(tag for tag in aml_tags(field.tags) if tag in self.names)
        if own:
            # A field's own tag sits on what it gives: a dimension's column, or
            # a total.
            bare = dimension and all(read.bare for read in found)
            found.add(Read("", own, bare=bare, aggregate="" if dimension else "total"))
        if dimension and (field.type or "").lower() in NOT_AMOUNTS:
            found = {
                replace(read, use="other") if read.use == "value" else read
                for read in found
            }
        self._reads[field] = frozenset(found)
        return self._reads[field]

    def _find_hits(
        self, name: str, field: AmlField, block: AmlBlock, model: str | None
    ) -> list[tuple[AmlField, AmlBlock] | Read] | None:
        """What a name stands for; None for a word that names nothing here."""
        if name.startswith(f"#{SOURCE}"):
            return [self._column(model or block.name, name.removeprefix(f"#{SOURCE}"))]
        owner, _, bare = name.rpartition(".")
        metrics: list[tuple[AmlField, AmlBlock] | Read] = []
        if not owner:
            if field.kind == "dimension" and field.aql and block.kind == "dataset":
                # Beside a field or column of the model so named, as the catalog
                # sync reads it.
                metrics += [
                    hit
                    for hit in self.fields.get(f"{block.name}.{bare}".lower(), ())
                    if hit[0].kind == "metric"
                ]
            if self._model(name):
                return metrics  # A model named whole reads its rows, not a column.
            owner = model or block.name
        hits = [
            hit
            for hit in self.fields.get(f"{owner}.{bare}".lower(), ())
            if hit[0] != field
        ]
        if hits:
            return [*metrics, *hits]
        if self._model(owner):
            if bare.lower() in self.marts.get(self._mart(owner), {}):
                return [*metrics, self._column(owner, bare)]
            if "." in name:
                return [self._every_column(owner)]
        return metrics or None

    def column_of(self, model: str, name: str) -> DbtColumn | None:
        """The dbt column a model's mart declares by that name, or None."""
        return self.marts.get(self._mart(model), {}).get(name.lower())

    def _model(self, name: str) -> AmlBlock | None:
        return self.models.get(name) or self.models.get(name.lower())

    def _mart(self, model: str) -> str:
        block = self._model(model)
        table = MART_TABLE.search(block.table_name or "") if block else None
        return (table.group(1) or table.group(2)) if table else model

    def _column(self, model: str, name: str) -> Read:
        """One column of a model's mart. One the dbt YAML does not declare
        carries no tag."""
        mart = self._mart(model)
        column = self.marts.get(mart, {}).get(name.lower())
        tags = frozenset(self.carried(column)) if column else frozenset[str]()
        # A column of text or dates names or dates a value, never is one. Any
        # other type may hold one, such as a template's Jinja.
        written = (column.data_type or "").strip().lower() if column else ""
        named = TEXT.match(written) or TEMPORAL.match(written)
        return Read(
            f"{mart}.{column.name if column else name}",
            tags,
            use="other" if named else "value",
            bare=True,
        )

    def _every_column(self, model: str) -> Read:
        mart = self._mart(model)
        tags = frozenset(
            tag
            for column in self.marts.get(mart, {}).values()
            for tag in self.carried(column)
        )
        return Read(f"{mart}.*", tags)
