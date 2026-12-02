from pathlib import Path
from types import SimpleNamespace
from typing import cast

from metrics_book.templates.drops import ObjectNames, checked_objects
from metrics_book.templates.library import Template


def test_published_record_type_names_its_raw_records_table(tmp_path: Path) -> None:
    published = tmp_path / "budget.yml"
    published.write_text("publish: true\n")
    private = tmp_path / "order_note.yml"
    private.write_text("publish: false\n")
    unset = tmp_path / "annotation.yml"
    unset.write_text("name: annotation\n")
    template = SimpleNamespace(
        files=lambda: {
            "records/budget.yml": published,
            "records/order_note.yml": private,
            "records/annotation.yml": unset,
        }
    )

    expected: dict[str, ObjectNames] = {
        "records/budget.yml": {
            "schemas": [],
            "relations": [{"schema": "raw_records", "name": "budget"}],
        }
    }
    assert checked_objects(cast(Template, template)) == expected
