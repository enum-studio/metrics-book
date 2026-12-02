import os
import stat
from pathlib import Path

import pytest

from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses.run_schemas import write_outbound_hosts


def test_allowlist_directory_is_never_group_writable(tmp_path: Path) -> None:
    previous = os.umask(0o002)
    try:
        write_outbound_hosts(tmp_path, ["listed.example"])
    finally:
        os.umask(previous)
    assert stat.S_IMODE((tmp_path / "gateway").stat().st_mode) == 0o750
    (tmp_path / "gateway").chmod(0o775)
    with pytest.raises(WarehouseError, match="serving_directory_unsafe"):
        write_outbound_hosts(tmp_path, ["changed.example"])
    assert (
        tmp_path / "gateway/outbound_hosts.json"
    ).read_text() == '["listed.example"]\n'
