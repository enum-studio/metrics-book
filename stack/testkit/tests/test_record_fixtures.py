"""Published example records enter the same cache key as other definitions."""

from pathlib import Path

import pytest
import testkit
from testkit import cache
from testkit.records import (
    CUSTOMER_NOTES,
    install_customer_notes,
    remove_customer_notes,
)

from metrics_book.definition_digest import definition_digest


def test_every_customer_note_fixture_file_changes_the_project_cache_key(
    tmp_path: Path,
) -> None:
    root = testkit.example(tmp_path / "records")
    original = definition_digest(root)
    install_customer_notes(root)
    before = definition_digest(root)
    fixture = cache.CHECKOUT / "stack/testkit/fixtures/customer_notes"
    for source in fixture.rglob("*"):
        if not source.is_file():
            continue
        target = root / source.relative_to(fixture)
        assert target.read_bytes() == source.read_bytes()
        target.write_bytes(source.read_bytes() + b"\n")
        assert definition_digest(root) != before, source
        target.write_bytes(source.read_bytes())
    remove_customer_notes(root)
    assert definition_digest(root) == original


def test_removing_customer_note_models_preserves_publication(tmp_path: Path) -> None:
    install_customer_notes(tmp_path)
    declared = tmp_path / "records/customer_note.yml"
    before = declared.read_bytes()
    models = list((tmp_path / "transform/models").rglob("*.sql"))
    assert models
    models[0].write_bytes(models[0].read_bytes() + b"\n")

    with pytest.raises(ValueError, match="Customer note fixture was modified"):
        remove_customer_notes(tmp_path, models_only=True)

    assert all(model.is_file() for model in models)
    relative = models[0].relative_to(tmp_path)
    models[0].write_bytes((CUSTOMER_NOTES / relative).read_bytes())
    remove_customer_notes(tmp_path, models_only=True)
    assert not any(
        path.is_file() for path in (tmp_path / "transform/models").rglob("*")
    )
    assert declared.read_bytes() == before
