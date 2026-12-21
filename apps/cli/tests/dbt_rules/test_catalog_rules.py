"""The column rules over what a build made, so a column the yml never declared is
checked too. The project is built for real, on a throwaway DuckDB."""

from pathlib import Path
from typing import Any

import pytest
from dbt_rules_support import write_project

from metrics_book.dbt_rules.harness import Harness, HarnessError, dev_harness
from metrics_book.dbt_rules.modes import _read, catalog_failures_after_build
from metrics_book.dbt_rules.rules import Failure

# A stand-in for the template's loader, which takes the same arguments.
LOADER = """\
import argparse

import duckdb

parser = argparse.ArgumentParser()
parser.add_argument("--warehouse", required=True)
parser.add_argument("--duckdb-path", required=True)
parser.add_argument("--scale", required=True)
parser.add_argument("--end-date", required=True)
parser.add_argument("--pipelines-dir", required=True)
arguments = parser.parse_args()
with duckdb.connect(arguments.duckdb_path) as connection:
    connection.execute("create schema raw")
    connection.execute("create table raw.events as select 1 as event_id, true as paid")
"""


# own_source is loaded by the project's loader and declares no columns, so the
# build fails unless the loader ran first. declared_source is never loaded; the
# build makes it empty from its declared columns.
SOURCES = """\
sources:
  - name: own_source
    schema: raw
    tables:
      - {name: events_alias, identifier: events}
  - name: declared_source
    schema: declared
    tables:
      - name: events_alias
        identifier: events
        columns:
          - {name: event_id, data_type: bigint}
          - {name: paid, data_type: boolean}
"""


@pytest.fixture(scope="module")
def built(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, list[Failure]]:
    project = write_project(
        tmp_path_factory.mktemp("built") / "acme",
        {
            "scripts/load_sample_data.py": LOADER,
            "models/sources.yml": SOURCES,
            "models/stg_acme__events.sql": (
                'select 1 as "EventId", true as paid, now() as created, '
                "current_date as shipped, true as is_paid, "
                "now() as paid_timestamp, current_date as paid_date\n"
            ),
            "models/stg_acme__tags.sql": "select 1 as tag_id\n",
            "models/stg_acme__loaded.sql": "select event_id, paid from raw.events\n",
            "models/stg_acme__sourced.sql": (
                "select event_id, paid as is_paid "
                "from {{ source('own_source', 'events_alias') }}\n"
            ),
            "models/stg_acme__declared.sql": (
                "select event_id, paid as is_paid "
                "from {{ source('declared_source', 'events_alias') }}\n"
            ),
        },
    )
    return project, catalog_failures_after_build(project)


def test_columns_a_build_made_follow_the_rules_declared_or_not(
    built: tuple[Path, list[Failure]],
) -> None:
    project, failures = built
    events = [f for f in failures if f.subject.startswith("stg_acme__events.")]
    assert {failure.subject for failure in events} == {
        "stg_acme__events.EventId",
        "stg_acme__events.paid",
        "stg_acme__events.created",
        "stg_acme__events.shipped",
    }
    assert all(
        failure.file == (project / "models/stg_acme__events.sql").as_posix()
        for failure in events
    )
    # stg_acme__declared builds from a declared source that has no data.
    assert {f.subject.partition(".")[0] for f in failures} == {
        "stg_acme__events",
        "stg_acme__loaded",
    }


def test_the_projects_own_sample_loader_runs_before_the_build(
    built: tuple[Path, list[Failure]],
) -> None:
    _, failures = built
    # The loaded table is kept: stg_acme__sourced reads it and has no finding.
    assert [
        f.subject for f in failures if not f.subject.startswith("stg_acme__events.")
    ] == ["stg_acme__loaded.paid"]


def test_a_model_that_does_not_build_fails_with_dbts_own_words(tmp_path: Path) -> None:
    project = write_project(
        tmp_path / "acme",
        {"models/stg_acme__events.sql": "select event_id from raw.nowhere\n"},
    )

    with pytest.raises(HarnessError, match=r"dbt run failed:[\s\S]*raw\.nowhere"):
        catalog_failures_after_build(project)


@pytest.mark.parametrize("columns", ["[]", "[{name: event_id}]"])
def test_missing_sources_need_declared_column_types(
    tmp_path: Path, columns: str
) -> None:
    project = write_project(
        tmp_path / "acme",
        {
            "models/sources.yml": (
                "sources:\n  - name: own_source\n    schema: raw\n    tables:\n"
                f"      - name: events\n        columns: {columns}\n"
            )
        },
    )
    with dev_harness(project) as harness:
        harness.dbt("parse")
        with pytest.raises(HarnessError) as error:
            harness.create_empty_sources(_read(harness.target / "manifest.json"))

    assert "own_source.events" in str(error.value)
    assert ("event_id" if columns != "[]" else "columns") in str(error.value)
    assert "declare the column with data_type in sources.yml" in str(error.value)


@pytest.mark.parametrize("database", ["raw_lake", "RAW_LAKE"])
def test_a_model_over_a_source_in_the_raw_lake_builds_without_one(
    tmp_path: Path, database: str
) -> None:
    project = write_project(
        tmp_path / "acme",
        {
            "models/sources.yml": (
                f"sources:\n  - name: raw_shop\n    database: {database}\n    tables:\n"
                "      - name: documents\n        columns:\n"
                "          - {name: document, data_type: json}\n"
            ),
            "models/stg_shop__documents.sql": (
                "select document->>'id' as document_id "
                "from {{ source('raw_shop', 'documents') }}\n"
            ),
        },
    )

    failures = catalog_failures_after_build(project)

    assert "stg_shop__documents" not in {f.subject for f in failures}


@pytest.mark.parametrize("seeded", [True, False])
def test_dbt_seed_runs_only_for_a_project_with_seeds_of_its_own(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, seeded: bool
) -> None:
    files = (
        {
            "seeds/country_codes.csv": "code,name\nDK,Denmark\nSE,Sweden\n",
            "models/stg_acme__countries.sql": (
                "select code, name from {{ ref('country_codes') }}\n"
            ),
        }
        if seeded
        else {"models/stg_acme__countries.sql": "select 'DK' as code\n"}
    )
    project = write_project(tmp_path / "acme", files)
    commands: list[str] = []
    real = Harness.dbt

    def dbt(self: Harness, *arguments: str, **options: Any) -> Any:
        commands.append(arguments[0])
        return real(self, *arguments, **options)

    monkeypatch.setattr(Harness, "dbt", dbt)

    failures = catalog_failures_after_build(project)

    assert ("seed" in commands) is seeded
    assert "run" in commands
    assert not [f for f in failures if f.subject.startswith("stg_acme__countries.")]
