import re

import pytest

from metrics_book.project import WarehouseConfig
from metrics_book_runner.warehouses import (
    SUPPORT_MODULES,
    WarehouseError,
    warehouse_module,
)
from metrics_book_runner.warehouses import run_schemas as runs


def test_schema_names_and_support_modules() -> None:
    run_id = "0f8fad5b-d9cb-469f-a165-70867728950e"
    assert runs.run_schema(run_id) == "marts__0f8fad5bd9cb"
    assert re.fullmatch(runs.RUN_SCHEMA, runs.run_schema(run_id))
    assert re.match(runs.RUN_SCHEMA, runs.run_schema(run_id) + "\n") is None
    with pytest.raises(WarehouseError):
        runs.run_schema("../unsafe")
    for name in ("run_schemas", "cloud_sql"):
        assert name in SUPPORT_MODULES
        with pytest.raises(WarehouseError, match="has no module"):
            warehouse_module(WarehouseConfig(name, {}))
