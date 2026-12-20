"""Which dimensions have value descriptions, and from where.

A model's dimension that passes a mart column through reads the descriptions
that column's dbt YAML declares (`project/value_descriptions.py`). The
descriptions of a dimension that is worked out come from
`semantic/metric_values.yml`. A hidden dimension, and one that carries a policy
tag, has none: its values never show.
"""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from metrics_book.project.value_descriptions import (
    KEY,
    as_stored,
    meta_value_descriptions,
    passes_through,
    usable,
)
from metrics_book.semantic_rules.aml import AmlBlock
from metrics_book.semantic_rules.tagged_fields import TaggedFields


@dataclass(frozen=True)
class Described:
    """A dimension's descriptions by stored value, and where they are written."""

    descriptions: dict[str, str]
    # "dbt" for a column it passes through, "semantic" for metric_values.yml.
    source: str


def inherited_raw(
    block: AmlBlock, name: str, fields: TaggedFields
) -> tuple[dict[str, str], list[str], str] | None:
    """The descriptions a model's dimension takes from the mart column it passes
    through, with that column's address; None when it is worked out, reads no
    declared column or the column describes nothing."""
    field = next((f for f in block.fields if f.name == name), None)
    if field is None or field.kind != "dimension" or field.aql:
        return None
    # A dimension a dataset writes stands for a column of the model it names.
    model = field.model or block.name
    if block.kind != "model" and field.model is None:
        return None
    reads = passes_through(field.definition, field.name)
    if reads is None:
        return None
    column = fields.column_of(model, reads[0])
    if column is None:
        return None
    declared = usable(meta_value_descriptions(column.meta))
    if not declared:
        return None
    return declared, reads[1], column.address


def inherited(
    block: AmlBlock, name: str, fields: TaggedFields
) -> tuple[dict[str, str], str] | None:
    """`inherited_raw`, keyed by the values the dimension stores."""
    raw = inherited_raw(block, name, fields)
    if raw is None:
        return None
    return as_stored(raw[0], raw[1]), raw[2]


def described_fields(
    values: Mapping[str, Any], blocks: Sequence[AmlBlock], fields: TaggedFields
) -> dict[str, Described]:
    """Every dimension, as `model.field`, with descriptions this reader's side
    may show: none for a hidden dimension or one a policy tag touches."""
    own = values.get(KEY, {})
    found: dict[str, Described] = {}
    for block in blocks:
        for field in block.fields:
            if field.kind != "dimension" or field.hidden:
                continue
            name = f"{field.model or block.name}.{field.name}"
            if fields.dimension_tags(name):
                continue
            taken = inherited(block, field.name, fields)
            if taken is not None:
                found[name] = Described(taken[0], "dbt")
            elif isinstance(own, Mapping) and (text := usable(own.get(name))):
                found[name] = Described(text, "semantic")
    return found
