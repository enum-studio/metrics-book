from collections.abc import Mapping
from dataclasses import dataclass
from functools import cache
from importlib.resources import files
from types import MappingProxyType

from metrics_book.project import ProjectError, parse_yaml


@dataclass(frozen=True)
class WarehouseTraits:
    gateway: bool = False
    sync_reader_role: bool = False
    railway_target: bool = False
    builds_in_stack_postgres: bool = False
    fixed_environment_names: tuple[str, ...] = ()
    dbt_secret_names: tuple[str, ...] = ()


@cache
def warehouse_traits() -> Mapping[str, WarehouseTraits]:
    name = "warehouse_traits.yml"
    traits = parse_yaml(name, (files(__package__) / name).read_text())
    keys = {
        "gateway",
        "sync_reader_role",
        "railway_target",
        "builds_in_stack_postgres",
        "fixed_environment_names",
        "dbt_secret_names",
    }
    if not isinstance(traits, dict) or not traits:
        raise ProjectError(f"{name}: expected a nonempty mapping")
    for warehouse, entry in traits.items():
        if not isinstance(entry, dict) or set(entry) != keys:
            raise ProjectError(f"{name}: {warehouse}: expected exactly {sorted(keys)}")
        flags = (
            "gateway",
            "sync_reader_role",
            "railway_target",
            "builds_in_stack_postgres",
        )
        for flag in flags:
            if not isinstance(entry[flag], bool):
                raise ProjectError(f"{name}: {warehouse}.{flag}: expected a bool")
        for key in keys - set(flags):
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
                sync_reader_role=entry["sync_reader_role"],
                railway_target=entry["railway_target"],
                builds_in_stack_postgres=entry["builds_in_stack_postgres"],
                fixed_environment_names=tuple(entry["fixed_environment_names"]),
                dbt_secret_names=tuple(entry["dbt_secret_names"]),
            )
            for warehouse, entry in traits.items()
        }
    )


def warehouse_gateway(warehouse_type: str) -> bool:
    return warehouse_traits().get(warehouse_type, WarehouseTraits()).gateway


def warehouse_has_sync_reader_role(warehouse_type: str) -> bool:
    """Whether syncs read from the warehouse database itself, through a role of
    its own."""
    return warehouse_traits().get(warehouse_type, WarehouseTraits()).sync_reader_role


def warehouse_railway_target(warehouse_type: str) -> bool:
    """Whether the Railway build target can deploy this warehouse."""
    return warehouse_traits().get(warehouse_type, WarehouseTraits()).railway_target


def warehouse_builds_in_stack_postgres(warehouse_type: str) -> bool:
    """Whether builds and queries run in the stack's own Postgres."""
    traits = warehouse_traits().get(warehouse_type, WarehouseTraits())
    return traits.builds_in_stack_postgres
