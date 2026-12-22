"""Columns that hold an entity page's key under another name.

A table links its rows to an entity page through a dimension named like the
page's parameter, and one project has one dimension of that name. A list whose
column holds the same key under another name says so in
`semantic/metric_values.yml`, as `entity_keys: {<model>.<field>: <parameter>}`.
"""

from collections.abc import Mapping
from typing import Any

# The key in metric_values.yml.
KEY = "entity_keys"


def names_entity(dimension: str, parameter: str, values: Mapping[str, Any]) -> bool:
    """Whether a dimension holds the key of a page read for `parameter`: by its
    own name, or because metric_values.yml declares it."""
    declared = values.get(KEY)
    return dimension.split(".")[-1] == parameter or (
        isinstance(declared, Mapping) and declared.get(dimension) == parameter
    )
