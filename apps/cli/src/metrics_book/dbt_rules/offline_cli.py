"""dbt's CLI for a compile with no warehouse (`dialect.offline_compile`).

Under --no-introspect dbt opens no connection, so `adapter.get_relation` raised
"connection never acquired" and every model calling `is_incremental()` failed
the compile. Here a lookup answers without one: no relation, or, when
MB_OFFLINE_RELATIONS is `exists`, a table, which renders the incremental branch.
"""

import os
from typing import Any

from dbt.cli.main import cli
from dbt.context.providers import RuntimeDatabaseWrapper

RELATIONS_ENV = "MB_OFFLINE_RELATIONS"


def _get_relation(self: Any, database: str, schema: str, identifier: str) -> Any:
    if os.environ.get(RELATIONS_ENV) != "exists":
        return None
    return self.Relation.create(
        database=database, schema=schema, identifier=identifier, type="table"
    )


def main() -> None:
    # The wrapper is what a model's `adapter` is while dbt compiles it.
    setattr(RuntimeDatabaseWrapper, "get_relation", _get_relation)  # noqa: B010
    cli()


if __name__ == "__main__":
    main()
