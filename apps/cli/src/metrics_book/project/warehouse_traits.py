from collections.abc import Mapping
from dataclasses import dataclass
from functools import cache
from importlib.resources import files
from types import MappingProxyType
from typing import Final

from metrics_book.project import ProjectError, parse_yaml

# Where anfra reads, on every project: warehouse.type says only where dbt builds
# (docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md, D1).
SERVING_WAREHOUSE: Final = "duckdb"


@dataclass(frozen=True)
class WarehouseTraits:
    local_file: bool = False
    builds: bool = False
    fixed_environment_names: tuple[str, ...] = ()
    dbt_secret_names: tuple[str, ...] = ()


@cache
def warehouse_traits() -> Mapping[str, WarehouseTraits]:
    name = "warehouse_traits.yml"
    traits = parse_yaml(name, (files(__package__) / name).read_text())
    keys = {"fixed_environment_names", "dbt_secret_names"}
    if not isinstance(traits, dict) or not traits:
        raise ProjectError(f"{name}: expected a nonempty mapping")
    for warehouse, entry in traits.items():
        if not isinstance(entry, dict) or set(entry) - {"local_file", "builds"} != keys:
            raise ProjectError(f"{name}: {warehouse}: expected exactly {sorted(keys)}")
        for key in ("local_file", "builds"):
            if not isinstance(entry.get(key, False), bool):
                raise ProjectError(f"{name}: {warehouse}.{key}: expected a bool")
        local_file = entry.get("local_file", False)
        for key in keys:
            names = entry[key]
            if (
                not isinstance(names, list)
                or not all(isinstance(value, str) for value in names)
                # Only a warehouse with no server has no dbt secret.
                or (not names and key == "dbt_secret_names" and not local_file)
            ):
                raise ProjectError(f"{name}: {warehouse}.{key}: expected a name list")
    return MappingProxyType(
        {
            warehouse: WarehouseTraits(
                local_file=entry.get("local_file", False),
                builds=entry.get("builds", False),
                fixed_environment_names=tuple(entry["fixed_environment_names"]),
                dbt_secret_names=tuple(entry["dbt_secret_names"]),
            )
            for warehouse, entry in traits.items()
        }
    )


def warehouse_keeps_raw_lake(warehouse_type: str) -> bool:
    """Whether pipelines may load into a raw lake beside the build file, which
    only a warehouse that is a file on the build volume has."""
    return warehouse_traits().get(warehouse_type, WarehouseTraits()).local_file
