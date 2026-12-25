"""anfra 0.25.0 expands ${NAME} in data_sources.yml from its own environment,
so no value the runner writes there may hold `${`."""

from pathlib import Path

import pytest

from metrics_book.output.codes import DATA_SOURCE_ENVIRONMENT_REFERENCE
from metrics_book_runner.warehouses import WarehouseRefusal, write_data_sources


@pytest.mark.parametrize(
    ("connection", "field"),
    [
        ({"dbname": "a${PGPASSWORD}b"}, "data_sources.serve.connection.dbname"),
        ({"user": "$${HOME}"}, "data_sources.serve.connection.user"),
        ({"options": ["x", "${READER"]}, "data_sources.serve.connection.options[1]"),
        ({"options": ("x", "${READER")}, "data_sources.serve.connection.options[1]"),
        ({"${KEY}": "x"}, "data_sources.serve.connection.${KEY}"),
    ],
)
def test_a_value_holding_an_environment_reference_is_refused_unwritten(
    tmp_path: Path, connection: dict[str, object], field: str
) -> None:
    with pytest.raises(WarehouseRefusal) as refused:
        write_data_sources(
            tmp_path / "out", {"type": "postgresql", "connection": connection}
        )
    assert refused.value.code == DATA_SOURCE_ENVIRONMENT_REFERENCE
    assert refused.value.field == field
    # The value may come from a connection URL: the refusal never quotes it.
    assert "PGPASSWORD" not in str(refused.value)
    assert "READER" not in str(refused.value)
    assert not (tmp_path / "out").exists()
