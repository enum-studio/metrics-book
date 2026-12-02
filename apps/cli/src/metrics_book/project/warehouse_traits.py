from collections.abc import Mapping
from dataclasses import dataclass
from functools import cache
from importlib.resources import files
from types import MappingProxyType

from metrics_book.project import ProjectError, parse_yaml


@dataclass(frozen=True)
class WarehouseTraits:
    gateway: bool = False
    fixed_environment_names: tuple[str, ...] = ()
    dbt_secret_names: tuple[str, ...] = ()


@cache
def warehouse_traits() -> Mapping[str, WarehouseTraits]:
    name = "warehouse_traits.yml"
    traits = parse_yaml(name, (files(__package__) / name).read_text())
    keys = {"gateway", "fixed_environment_names", "dbt_secret_names"}
    if not isinstance(traits, dict) or not traits:
        raise ProjectError(f"{name}: expected a nonempty mapping")
    for warehouse, entry in traits.items():
        if not isinstance(entry, dict) or set(entry) != keys:
            raise ProjectError(f"{name}: {warehouse}: expected exactly {sorted(keys)}")
        if not isinstance(entry["gateway"], bool):
            raise ProjectError(f"{name}: {warehouse}.gateway: expected a bool")
        for key in keys - {"gateway"}:
            names = entry[key]
            if (
                not isinstance(names, list)
                or not all(isinstance(value, str) for value in names)
                or (not names and key == "dbt_secret_names")
            ):
                raise ProjectError(f"{name}: {warehouse}.{key}: expected a name list")
    return MappingProxyType(
        {
            warehouse: WarehouseTraits(
                gateway=entry["gateway"],
                fixed_environment_names=tuple(entry["fixed_environment_names"]),
                dbt_secret_names=tuple(entry["dbt_secret_names"]),
            )
            for warehouse, entry in traits.items()
        }
    )


def warehouse_gateway(warehouse_type: str) -> bool:
    return warehouse_traits().get(warehouse_type, WarehouseTraits()).gateway
