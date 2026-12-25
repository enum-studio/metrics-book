"""The dbt adapter traits mb check's dbt rules read, from adapter_traits.yml."""

from collections.abc import Mapping
from functools import cache
from importlib.resources import files
from types import MappingProxyType

from metrics_book.project import ProjectError, parse_yaml

FILE = "adapter_traits.yml"
TRAITS = frozenset({"lake_marts"})


@cache
def adapter_traits() -> Mapping[str, Mapping[str, bool]]:
    traits = parse_yaml(FILE, (files(__package__) / FILE).read_text())
    if not isinstance(traits, dict) or not traits:
        raise ProjectError(f"{FILE}: expected a nonempty mapping")
    for adapter, entry in traits.items():
        if (
            not isinstance(adapter, str)
            or not isinstance(entry, dict)
            or set(entry) != TRAITS
            or not all(isinstance(value, bool) for value in entry.values())
        ):
            raise ProjectError(
                f"{FILE}: {adapter}: expected exactly {sorted(TRAITS)}, each a bool"
            )
    return MappingProxyType(
        {adapter: MappingProxyType(dict(entry)) for adapter, entry in traits.items()}
    )


def lake_marts(adapter: object) -> bool:
    """Whether dbt builds a mart with this adapter as a DuckLake table."""
    entry = adapter_traits().get(adapter) if isinstance(adapter, str) else None
    return bool(entry and entry["lake_marts"])
