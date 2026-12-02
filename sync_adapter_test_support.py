"""One synthetic adapter registry for host, subprocess and image tests."""

from dataclasses import replace
from pathlib import Path

import pytest

from metrics_book.project import sync_adapters
from metrics_book.project.sync_adapters import AdapterDescriptor

TEST_ADAPTER = AdapterDescriptor(
    name="test_contacts",
    revision="a" * 40,
    method="PUT",
    path="/contacts/{key}",
    auth_header="Authorization",
    scalar_encodings=tuple(AdapterDescriptor.encodings.items()),
    replay="idempotent",
    acknowledgement="all_rows_or_raise",
)


def register_sync_adapter(
    patch: pytest.MonkeyPatch, name: str = TEST_ADAPTER.name
) -> None:
    adapter = replace(TEST_ADAPTER, name=name)
    patch.setattr(sync_adapters, "ADAPTERS", (adapter,))


def adapter_prelude(adapter: AdapterDescriptor = TEST_ADAPTER) -> str:
    return (
        "from metrics_book.project import sync_adapters\n"
        "from metrics_book.project.sync_adapters import AdapterDescriptor\n"
        f"sync_adapters.ADAPTERS = ({adapter!r},)\n"
    )


def write_adapter_registry(
    path: Path, adapter: AdapterDescriptor = TEST_ADAPTER
) -> Path:
    path.write_text(
        Path(sync_adapters.__file__).read_text() + f"\nADAPTERS = ({adapter!r},)\n"
    )
    return path


def adapter_mount(root: Path, adapter: AdapterDescriptor = TEST_ADAPTER) -> str:
    path = write_adapter_registry(root / "sync_adapters.py", adapter)
    return (
        f"--volume={path}:/app/.venv/lib/python3.13/site-packages/"
        "metrics_book/project/sync_adapters.py:ro"
    )
