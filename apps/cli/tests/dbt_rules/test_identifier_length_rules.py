"""The rule that refuses a name Postgres would cut or refuse: over 63 bytes."""

import pytest
from dbt_rules_support import write_project

from metrics_book.dbt_rules.modes import parse_failures
from metrics_book.dbt_rules.rules import Failure

SELECT = "select 1 as event_id\n"
OF_63 = "a" * 63
OF_64 = "b" * 64
# 31 two-byte letters and one ASCII one: 32 characters, 63 bytes.
MULTIBYTE_OF_63 = "é" * 31 + "a"
# 32 two-byte letters: 32 characters, 64 bytes.
MULTIBYTE_OF_64 = "é" * 32

PROJECT = {
    "models/acme/staging/stg_acme__events.sql": SELECT,
    "models/acme/staging/staging.yml": f"""\
models:
  - name: stg_acme__events
    columns:
      - name: event_id
        data_tests:
          - not_null:
              name: {OF_64}
          - unique:
              name: {OF_63}
      - {{name: {OF_63}, data_type: varchar}}
      - {{name: {OF_64}, data_type: varchar}}
      - {{name: {MULTIBYTE_OF_63}, data_type: varchar}}
      - {{name: {MULTIBYTE_OF_64}, data_type: varchar}}
unit_tests:
  - name: {OF_63}
    model: stg_acme__events
    given: []
    expect:
      rows:
        - {{event_id: 1}}
  - name: {OF_64}
    model: stg_acme__events
    given: []
    expect:
      rows:
        - {{event_id: 1}}
  - name: {MULTIBYTE_OF_64}
    model: stg_acme__events
    given: []
    expect:
      rows:
        - {{event_id: 1}}
""",
    "models/acme/staging/stg_acme__long_relation.sql": SELECT,
    "models/acme/staging/long_relation.yml": f"""\
models:
  - name: stg_acme__long_relation
    config:
      alias: {OF_64}
""",
}


@pytest.fixture(scope="module")
def too_long(tmp_path_factory: pytest.TempPathFactory) -> list[Failure]:
    project = write_project(tmp_path_factory.mktemp("long") / "acme", PROJECT)
    return [f for f in parse_failures(project) if "bytes" in f.message]


def named(failures: list[Failure], kind: str) -> dict[str, Failure]:
    return {f.subject: f for f in failures if f.message.startswith(f"{kind} name")}


def test_a_unit_test_name_of_64_bytes_fails_and_one_of_63_does_not(
    too_long: list[Failure],
) -> None:
    unit_tests = named(too_long, "unit test")

    assert set(unit_tests) == {OF_64, MULTIBYTE_OF_64}
    failure = unit_tests[OF_64]
    assert failure.file.endswith("models/acme/staging/staging.yml")
    assert failure.message == (
        f"unit test name {OF_64} is 64 bytes, over 63; shorten to 63 bytes or fewer"
    )


def test_a_name_is_measured_in_utf_8_bytes_not_characters(
    too_long: list[Failure],
) -> None:
    columns = named(too_long, "column")

    assert len(MULTIBYTE_OF_64) == 32
    assert f"stg_acme__events.{MULTIBYTE_OF_64}" in columns
    assert f"stg_acme__events.{MULTIBYTE_OF_63}" not in columns
    assert "is 64 bytes" in columns[f"stg_acme__events.{MULTIBYTE_OF_64}"].message


def test_a_column_of_64_bytes_fails_and_one_of_63_does_not(
    too_long: list[Failure],
) -> None:
    columns = named(too_long, "column")

    assert f"stg_acme__events.{OF_64}" in columns
    assert f"stg_acme__events.{OF_63}" not in columns


def test_a_data_test_name_of_64_bytes_fails_and_one_of_63_does_not(
    too_long: list[Failure],
) -> None:
    data_tests = named(too_long, "data test")

    assert set(data_tests) == {OF_64}
    assert data_tests[OF_64].file.endswith("models/acme/staging/staging.yml")


def test_a_relation_name_of_64_bytes_fails_naming_the_models_yml(
    too_long: list[Failure],
) -> None:
    relations = named(too_long, "relation")

    assert set(relations) == {"stg_acme__long_relation"}
    assert relations["stg_acme__long_relation"].file.endswith(
        "models/acme/staging/long_relation.yml"
    )


def test_a_project_of_short_names_passes(too_long: list[Failure]) -> None:
    # Every name of 63 bytes or fewer in the shared project passes: each failure
    # names a 64-byte name or the relation its 64-byte alias makes.
    assert too_long
    assert all(
        OF_64 in f.subject
        or MULTIBYTE_OF_64 in f.subject
        or f.subject == "stg_acme__long_relation"
        for f in too_long
    ), too_long
