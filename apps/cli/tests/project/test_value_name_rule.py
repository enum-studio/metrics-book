import json
from pathlib import Path

from metrics_book.project.value_names import value_name

CASES = json.loads(
    (
        Path(__file__).parents[4] / "packages/charts/src/value-name-cases.json"
    ).read_text()
)


def test_a_message_names_a_value_as_a_page_does() -> None:
    field, names = CASES["field"], {CASES["field"]: {"names": CASES["names"]}}
    for value, name in CASES["codes"]:
        assert value_name(value, field, {}) == name
    for value, name in CASES["named"]:
        assert value_name(value, field, names) == name
    for value, name in CASES["key_values"]:
        assert value_name(value, field, {field: {"key": True}}) == name
    for id_field in CASES["id_fields"]:
        assert value_name("cus_a1b2", id_field, {}) == "cus_a1b2"
