"""The rules that run in `mb check` over a parsed project: unit tests, column
names, contracts and the length of a relation name."""

from pathlib import Path

import pytest
from dbt_rules_support import local_package, requires_local, write_project

from metrics_book.dbt_rules.modes import parse_failures
from metrics_book.dbt_rules.rules import Failure

SELECT = "select 1 as event_id\n"
NAME_OF_51 = "stg_acme__" + "a" * 41
NAME_OF_52 = NAME_OF_51 + "a"
LONG_NAME_WITH_ALIAS = "stg_acme__" + "b" * 50

BROKEN = {
    "models/acme/staging/stg_acme__events.sql": SELECT,
    f"models/acme/staging/{NAME_OF_51}.sql": SELECT,
    f"models/acme/staging/{NAME_OF_52}.sql": SELECT,
    f"models/acme/staging/{LONG_NAME_WITH_ALIAS}.sql": SELECT,
    "models/acme/staging/staging.yml": f"""\
models:
  - name: {LONG_NAME_WITH_ALIAS}
    config:
      alias: stg_acme__renamed
""",
    "models/acme/intermediate/int_acme__merge_events.sql": SELECT,
    "models/acme/intermediate/int_acme__find_first_events.sql": SELECT,
    "models/acme/intermediate/int_acme__clean_events.sql": SELECT,
    "models/acme/intermediate/intermediate.yml": """\
models:
  - name: int_acme__merge_events
  - name: int_acme__find_first_events
  - name: int_acme__clean_events
    config:
      tags: [no_logic]
unit_tests:
  - name: first_event_is_kept
    model: int_acme__find_first_events
    given: []
    expect:
      rows:
        - {event_id: 1}
""",
    "models/acme/marts/fct_acme__events.sql": 'select 1 as "EventId"\n',
    "models/acme/marts/dim_acme__customers.sql": "select 1 as customer_id\n",
    "models/acme/marts/marts.yml": """\
models:
  - name: fct_acme__events
    columns:
      - {name: EventId, data_type: varchar}
      - {name: paid, data_type: boolean}
      - {name: is_shipped, data_type: boolean}
      - {name: created, data_type: timestamp with time zone}
      - {name: created_timestamp, data_type: timestamp}
      - {name: shipped, data_type: date}
      - {name: shipped_date, data_type: date}
      - {name: note}
  - name: dim_acme__customers
    config:
      tags: [no_logic]
      contract: {enforced: true}
    columns:
      - {name: customer_id, data_type: varchar}
      - {name: segment}
unit_tests:
  - name: events_are_listed
    model: fct_acme__events
    given: []
    expect:
      rows:
        - {EventId: 1}
""",
}


def parse(project: Path) -> list[Failure]:
    return parse_failures(project)


def subjects(failures: list[Failure], *, containing: str) -> set[str]:
    return {failure.subject for failure in failures if containing in failure.message}


@pytest.fixture(scope="module")
def broken(tmp_path_factory: pytest.TempPathFactory) -> list[Failure]:
    return parse(write_project(tmp_path_factory.mktemp("broken") / "acme", BROKEN))


def test_an_int_model_with_neither_a_unit_test_nor_no_logic_fails_by_name(
    broken: list[Failure],
) -> None:
    (failure,) = [f for f in broken if f.subject == "int_acme__merge_events"]

    assert failure.file.endswith("models/acme/intermediate/intermediate.yml")
    assert "unit_tests" in failure.message
    assert "no_logic" in failure.message


def test_a_unit_test_or_the_no_logic_tag_is_enough_and_staging_needs_neither(
    broken: list[Failure],
) -> None:
    flagged = subjects(broken, containing="unit test")

    assert flagged == {"int_acme__merge_events"}


UNLISTED = {
    "models/acme/intermediate/int_acme__merge_events.sql": SELECT,
    "models/acme/staging/stg_acme__events.SQL": SELECT,
    "models/acme/staging/stg_acme__orders.Sql": SELECT,
}


@pytest.fixture(scope="module")
def unlisted(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, list[Failure]]:
    """Models no yml lists, each with its own failure, parsed once."""
    project = write_project(tmp_path_factory.mktemp("unlisted") / "acme", UNLISTED)
    failures = parse(project)
    assert len(failures) == len(UNLISTED), failures
    return project, failures


def test_a_model_without_a_yml_is_named_by_its_sql_file(
    unlisted: tuple[Path, list[Failure]],
) -> None:
    project, failures = unlisted
    (failure,) = [f for f in failures if "int_acme__merge_events" in f.file]

    assert (
        failure.file
        == (project / "models/acme/intermediate/int_acme__merge_events.sql").as_posix()
    )


def test_a_column_name_breaks_the_rule_for_its_type(broken: list[Failure]) -> None:
    columns = {
        failure.subject: failure.message
        for failure in broken
        if failure.subject.startswith("fct_acme__events.")
        and failure.message.endswith("rename it")
    }

    assert set(columns) == {
        "fct_acme__events.EventId",
        "fct_acme__events.paid",
        "fct_acme__events.created",
        "fct_acme__events.shipped",
    }
    assert "snake_case" in columns["fct_acme__events.EventId"]
    assert "is_ or has_" in columns["fct_acme__events.paid"]
    assert "_timestamp" in columns["fct_acme__events.created"]
    assert "_date" in columns["fct_acme__events.shipped"]


def test_a_mart_needs_an_enforced_contract_and_a_type_on_every_column(
    broken: list[Failure],
) -> None:
    contract_failures = subjects(broken, containing="enforced contract")
    untyped = subjects(broken, containing="data_type")

    assert contract_failures == {"fct_acme__events"}
    assert untyped == {"fct_acme__events.note", "dim_acme__customers.segment"}


def test_a_relation_name_over_51_characters_fails_and_says_to_rename(
    broken: list[Failure],
) -> None:
    (failure,) = [f for f in broken if "relation name" in f.message]

    assert failure.subject == NAME_OF_52
    assert "52 characters" in failure.message
    assert "set no `alias:`" in failure.message


def test_an_alias_is_refused_with_the_rename_that_would_pass(
    broken: list[Failure],
) -> None:
    (failure,) = [f for f in broken if f.rule_id == "models.one_name"]

    assert failure.subject == LONG_NAME_WITH_ALIAS
    assert failure.file.endswith("models/acme/staging/staging.yml")
    assert failure.message.startswith("config.alias is stg_acme__renamed,")
    assert "its file to stg_acme__renamed.sql" in failure.message
    assert "delete the `alias:`" in failure.message


def test_models_of_other_packages_are_not_held_to_the_rules(tmp_path: Path) -> None:
    vendor = local_package(
        tmp_path / "vendor",
        "vendor",
        {
            "models/int_vendor__unchecked.sql": SELECT,
            "models/fct_vendor__unchecked.sql": 'select 1 as "Bad"\n',
        },
    )
    project = write_project(
        tmp_path / "acme",
        {
            "packages.yml": requires_local(vendor),
            "models/acme/staging/stg_acme__ok.sql": SELECT,
        },
    )

    assert parse(project) == []


@pytest.mark.parametrize("suffix", ["SQL", "Sql"])
def test_model_extensions_are_lowercase(
    unlisted: tuple[Path, list[Failure]], suffix: str
) -> None:
    _, failures = unlisted
    (failure,) = [f for f in failures if f.file.endswith("." + suffix)]
    assert "rename" in failure.message
