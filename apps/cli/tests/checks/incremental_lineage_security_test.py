"""mb check judges the SQL a deployment's later runs of an incremental model
build, not only its first build (docs/specs/2026-11-28-column-policy-tags-and-
masking.md, decision 1). dbt compiles each project here for real."""

from pathlib import Path

from metrics_book.checks import policy_tags
from metrics_book.output import codes

TAGS = """\
tags:
  pii:
    description: A person.
    applies_when: A column names a person.
    examples: [email]
    mask: sha256
    aggregates: count_only
  salary:
    description: Pay.
    applies_when: A column holds pay.
    examples: [base_salary]
    mask: deny
    aggregates: deny
"""
MODELS = """\
version: 2
sources:
  - name: raw
    tables:
      - name: people
        columns:
          - name: id
          - name: email
            meta: { policy_tags: [pii] }
models:
  - name: events
    config: { contract: { enforced: true } }
    columns:
      - name: id
        data_type: integer
        meta: { declassify: { pii: A row number } }
"""
BUILD = (
    "{{ config(materialized='incremental', unique_key='id', "
    "on_schema_change='fail') }}\n"
)
# Hides the later run's SQL from dbt compile, as a project does that asks the
# warehouse a question in it.
GUARD = "{% if is_incremental() and flags.WHICH != 'compile' %}"
OWN_ROWS = " where id > (select max(id) from {{ this }})"


def project(tmp_path: Path, sql: str) -> Path:
    root = tmp_path / "project"
    (root / "access").mkdir(parents=True)
    (root / "access/policy_tags.yml").write_text(TAGS)
    models = root / "transform/models"
    models.mkdir(parents=True)
    (root / "transform/dbt_project.yml").write_text(
        "name: probe\nprofile: metrics_book\n"
    )
    (models / "models.yml").write_text(MODELS)
    (models / "events.sql").write_text(BUILD + sql)
    return root


def found(root: Path) -> dict[str, list[dict[str, object]]]:
    by_code: dict[str, list[dict[str, object]]] = {}
    for finding in policy_tags.findings(root):
        by_code.setdefault(str(finding["code"]), []).append(finding)
    return by_code


def test_a_later_run_reading_only_its_own_table_passes(tmp_path: Path) -> None:
    """15 December 2026: mb check passed and the server locked every column
    with `salary`, which nothing above the model carries."""
    people = "{{ source('raw', 'people') }}"
    sql = f"select id from {people}{GUARD}{OWN_ROWS}{{% endif %}}"

    assert set(found(project(tmp_path, sql))) == {codes.POLICY_TAGS_DECLASSIFIED}


def test_a_relation_only_a_later_run_reads_is_refused(tmp_path: Path) -> None:
    """The first build's SQL shows none of it; the server's build runs it."""
    sql = (
        f"select id from {{{{ source('raw', 'people') }}}}{GUARD}"
        " where id in (select id from hidden.payroll){% endif %}"
    )

    (refused,) = found(project(tmp_path, sql))[codes.POLICY_TAGS_LINEAGE_UNTAGGED]
    assert refused["value"] == "salary"
    assert "hidden.payroll" in str(refused["what"])


def test_later_run_sql_that_queries_as_it_renders_is_named(tmp_path: Path) -> None:
    sql = (
        f"select id from {{{{ source('raw', 'people') }}}}{GUARD}"
        "{% set last = run_query('select max(id) from ' ~ this) %}"
        " where id > {{ last.columns[0][0] }}{% endif %}"
    )

    by_code = found(project(tmp_path, sql))

    (warned,) = by_code[codes.POLICY_TAGS_LATER_RUN_UNREAD]
    assert (warned["severity"], warned["value"]) == ("warning", "events")
    assert codes.POLICY_TAGS_LINEAGE_UNTAGGED not in by_code
