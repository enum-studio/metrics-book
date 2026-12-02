from pathlib import Path
from types import ModuleType

import pytest

from metrics_book.project import WarehouseConfig
from metrics_book_runner import warehouses


def test_image_data_source_refuses_a_writer_without_a_builder(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    module = ModuleType("writer_only")

    def write(config: WarehouseConfig, out_dir: Path) -> None:
        pytest.fail("the image builder must not call the writer")

    monkeypatch.setattr(module, "write_image_data_source", write, raising=False)
    monkeypatch.setattr(warehouses, "warehouse_module", lambda config: module)
    with pytest.raises(warehouses.WarehouseError) as refused:
        warehouses.image_data_source(WarehouseConfig("duckdb", {}))
    assert str(refused.value) == (
        "the duckdb warehouse cannot bake a data source into an image"
    )
