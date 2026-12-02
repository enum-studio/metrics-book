from contextlib import AbstractContextManager
from pathlib import Path
from typing import Any

import pytest
import yaml
from jobs.prune_forms import NAME_FORMS, SCHEMA_FORMS, form_reason, form_text

from metrics_book.project.warehouse_drops import DropEntry
from metrics_book_runner.jobs.prune import project_evidence
from metrics_book_runner.warehouses.pruning import Catalog, PruningWarehouse, freeze

ENTRY = DropEntry(
    "review",
    "review",
    ("raw_aaa_unused", "raw_sample_ecommerce", "raw_zzz_unused"),
    (
        ("intermediate", "aaa_unused"),
        ("staging", "aaa_unused"),
        ("staging", "person_old"),
        ("staging", "zzz_unused"),
    ),
)
ALL_TARGETS = ENTRY.schemas + tuple(".".join(relation) for relation in ENTRY.relations)


class DecisionWarehouse(PruningWarehouse):
    def confirm_prune_locks(self) -> Any:
        # Lock enforcement has its own real-session proofs; this path reads text only.
        return None

    def dlt_read_destination(self) -> Any:
        raise AssertionError("decision reached dlt")

    def prune_session(self, *, write: bool) -> AbstractContextManager[Any]:
        raise AssertionError("decision opened warehouse")

    def prune_schema_exists(self, connection: Any, schema: str) -> bool:
        raise AssertionError("decision read schema")

    def prune_catalog(
        self, connection: Any, *, resolve_dependencies: bool = True
    ) -> Catalog:
        raise AssertionError("decision read catalog")


def exclusions(dialect: str, **evidence: object) -> set[tuple[str, str]]:
    current = {
        "nodes": {},
        "sources": {},
        "macros": {},
        "metadata": {"adapter_type": dialect},
        **evidence,
    }
    plan = DecisionWarehouse().make_prune_plan(
        None, ENTRY, freeze(current), frozenset()
    )
    return set(plan.exclusions)


@pytest.mark.parametrize("dialect", ["duckdb", "postgres"])
@pytest.mark.parametrize("form", sorted(NAME_FORMS))
def test_every_reference_form(dialect: str, form: str) -> None:
    text = form_text(form, dialect)
    node = {"unique_id": "model.project.live", "raw_code": text}
    if form == "compiled_only":
        node["compiled_code"] = "select * from staging.person_old"
    target = "raw_sample_ecommerce" if form in SCHEMA_FORMS else "staging.person_old"
    found = exclusions(dialect, nodes={"model.project.live": node})
    assert (form_reason(form), target + " <- model.project.live") in found
    if form_reason(form) == "prune_unicode_identifier":
        assert found == {
            (form_reason(form), name + " <- model.project.live") for name in ALL_TARGETS
        }


@pytest.mark.parametrize("dialect", ["duckdb", "postgres"])
@pytest.mark.parametrize(
    "text, matches",
    [
        ("person_old_v2 xperson_old person_old$more raw_sample_ecommerce_v2", False),
        ("kind = 'type'; x = '\\n'", False),
        ("person_older person_old2 _person_old 2person_old $person_old", False),
        (r"from\tperson_old", True),
        ("person_old::regclass", True),
        ("person_old(1)", True),
        ("staging.person_\\\nold", True),
        ("PERSON_OLD", True),
    ],
)
def test_boundaries(dialect: str, text: str, matches: bool) -> None:
    found = exclusions(dialect, nodes={"live": {"unique_id": "live", "raw_code": text}})
    assert found == (
        {("prune_current_sql", "staging.person_old <- live")} if matches else set()
    )


@pytest.mark.parametrize("dialect", ["duckdb", "postgres"])
def test_macros_and_nested_metadata(dialect: str) -> None:
    other = "dbt_postgres" if dialect == "duckdb" else "dbt_duckdb"
    packages = ("dbt", "dbt_" + dialect, "project", other)
    macros = {
        package: {"package_name": package, "macro_sql": "PERSON_OLD"}
        for package in packages
    }
    assert exclusions(
        dialect,
        macros=macros,
        nodes={"live": {"unique_id": "live", "config": {"meta": {"person_old": True}}}},
    ) == {
        ("prune_current_sql", "staging.person_old <- " + owner)
        for owner in ("project", other, "live")
    }


@pytest.mark.parametrize("dialect", ["duckdb", "postgres"])
def test_project_evidence(dialect: str, tmp_path: Path) -> None:
    transform = tmp_path / "transform"
    transform.mkdir()
    config = transform / "dbt_project.yml"
    for section in ("vars", "on-run-start", "on-run-end"):
        value = {"old_name": "PERSON_OLD"} if section == "vars" else ["PERSON_OLD"]
        config.write_text(yaml.safe_dump({section: value}))
        assert exclusions(dialect, **project_evidence(tmp_path)) == {
            ("prune_current_sql", "staging.person_old <- transform/dbt_project.yml")
        }
    config.write_text("models: {unused: {alias: person_old}}")
    assert not exclusions(dialect, **project_evidence(tmp_path))
    files = {
        "pipelines/readers/extract.sql": b"select * from staging.person_old",
        "pipelines/readers/tables.yml": b"tables: [person_old]",
        "jobs/extract.sql": b"select * from staging.person_old",
        "jobs/tables.json": b'{"schema": "raw_sample_ecommerce"}',
        "jobs/reader.py": b"SQL = 'person_\\\nold'",
        "pipelines/reader.py": b"SQL = 'person_old'",
        "jobs/latin.sql": "-- bløde\nperson_old".encode("latin-1"),
        "jobs/little.sql": "person_old".encode("utf-16"),
        "jobs/big.sql": b"\xfe\xff" + "person_old".encode("utf-16-be"),
        "jobs/payload.bin": b"\0\xffperson_old",
    }
    for relative, data in files.items():
        path = tmp_path / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    evidence = project_evidence(tmp_path)
    assert evidence["skipped_files"] == ("jobs/payload.bin",)
    expected = {
        ("prune_current_sql", "staging.person_old <- " + path)
        for path in files
        if path not in {"jobs/tables.json", "jobs/payload.bin"}
    }
    expected.add(("prune_current_sql", "raw_sample_ecommerce <- jobs/tables.json"))
    assert exclusions(dialect, **evidence) == expected
    for unsafe in ("symlink", "unreadable", "directory"):
        path = tmp_path / "jobs/unsafe"
        if unsafe == "symlink":
            path.symlink_to(config)
        elif unsafe == "directory":
            path.mkdir()
            path.chmod(0)
        else:
            path.write_text("person_old")
            path.chmod(0)
        try:
            assert ("prune_project_file", "jobs/unsafe") in exclusions(
                dialect, **project_evidence(tmp_path)
            )
        finally:
            if unsafe == "directory":
                path.chmod(0o700)
                path.rmdir()
            else:
                if not path.is_symlink():
                    path.chmod(0o600)
                path.unlink()


@pytest.mark.parametrize("dialect", ["duckdb", "postgres"])
@pytest.mark.parametrize(
    "published, expected",
    [
        (None, "prune_manifest"),
        (("customer_note",), "prune_installed"),
        (("another_note",), None),
    ],
)
def test_record_table_drop_preserves_current_published_types(
    dialect: str, published: tuple[str, ...] | None, expected: str | None
) -> None:
    entry = DropEntry(
        "records_customer_note",
        "Retire publication",
        (),
        (("raw_records", "customer_note"),),
    )
    current = {
        "nodes": {},
        "sources": {},
        "macros": {},
        "metadata": {"adapter_type": dialect},
    }
    if published is not None:
        current["published_record_types"] = published
    plan = DecisionWarehouse().make_prune_plan(
        None, entry, freeze(current), frozenset({"records"})
    )
    assert set(plan.exclusions) == ({(expected, "raw_records")} if expected else set())
