"""A package's catalog.json: mb check refuses what a run can only leave out."""

import json
from pathlib import Path

import pytest

from metrics_book.checks.project_files import project_of, source_doc_findings
from metrics_book.output import codes
from metrics_book.project.source_docs import source_doc_problems, usable


def package(root: Path, document: object, name: str = "shop") -> Path:
    folder = root / "pipelines" / name
    folder.mkdir(parents=True)
    (folder / "__init__.py").write_text("")
    text = document if isinstance(document, str) else json.dumps(document)
    (folder / "catalog.json").write_text(text)
    return root


def test_the_longest_allowed_file_passes() -> None:
    assert not source_doc_problems(
        {
            "owner": "o" * 128,
            "description": "d" * 512,
            "grains": {"orders": "g" * 512},
            "labels": [f"label_{number}" for number in range(20)],
        }
    )
    assert not source_doc_problems({"owner": None, "description": None})


@pytest.mark.parametrize(
    ("document", "field", "value"),
    [
        ({"owner": "o" * 129}, "owner", 129),
        ({"description": "d" * 513}, "description", 513),
        ({"description": 1}, "description", "int"),
        ({"grains": {"orders": "g" * 513}}, "grains.orders", 513),
        ({"grains": {"orders": None}}, "grains.orders", "NoneType"),
        ({"grains": None}, "grains", "NoneType"),
        ({"labels": None}, "labels", "NoneType"),
        ({"labels": ["a"] * 2}, "labels[1]", "a"),
        ({"labels": ["Shopify"]}, "labels[0]", "Shopify"),
        ({"labels": [f"label_{number}" for number in range(21)]}, "labels", 21),
        ({"title": "Shop"}, "title", "title"),
        ([], "file", "list"),
    ],
)
def test_each_refusal_names_the_field_and_the_measure(
    document: object, field: str, value: object
) -> None:
    (problem,) = source_doc_problems(document)

    assert (problem.field, problem.value) == (field, value)
    assert problem.rule and problem.suggestion


def test_a_run_keeps_the_keys_nothing_is_wrong_with() -> None:
    document = {"owner": "@acme", "grains": {"orders": "g" * 513}, "title": "x"}

    assert usable(document, source_doc_problems(document)) == {"owner": "@acme"}
    assert usable([], source_doc_problems([])) == {}


def test_an_unknown_key_with_a_dot_leaves_the_key_it_looks_like() -> None:
    document = {"owner": "@acme", "owner.team": "data"}

    assert usable(document, source_doc_problems(document)) == {"owner": "@acme"}


@pytest.mark.parametrize(
    "document",
    [
        {"a\x00\ud800": 1},
        {"grains": {"a\x00\ud800": 1}},
        {"labels": ["a\x00\ud800"]},
    ],
)
def test_a_name_the_database_cannot_store_is_shown_without_it(
    document: object,
) -> None:
    (problem,) = source_doc_problems(document)

    shown = f"{problem.field} {problem.value} {problem.suggestion}"
    assert "\x00" not in shown
    shown.encode()


@pytest.mark.parametrize("text", ["a\x00b", "a\ud800b"])
def test_text_the_database_cannot_store_is_refused(text: str) -> None:
    (problem,) = source_doc_problems({"description": text})

    assert problem.field == "description"


def test_mb_check_reports_the_file_the_field_the_length_and_the_limit(
    tmp_path: Path,
) -> None:
    root = package(tmp_path, {"description": "d" * 600})
    package(root, {"description": "Ad spend."}, name="ads")

    (finding,) = source_doc_findings(root)

    assert finding["file"] == str(root / "pipelines/shop/catalog.json")
    assert finding["code"] == codes.PIPELINES_CATALOG_INVALID
    assert finding["field"] == "pipelines/shop/catalog.json:description"
    assert finding["value"] == 600
    assert finding["rule"] == "is at most 512 characters"
    assert finding["suggestion"] == "Shorten `description` by 88 characters."


def test_mb_check_reports_json_that_does_not_parse(tmp_path: Path) -> None:
    (finding,) = source_doc_findings(package(tmp_path, "{"))

    assert finding["code"] == codes.PIPELINES_CATALOG_INVALID
    assert finding["field"] == "pipelines/shop/catalog.json:file"


def test_the_records_source_is_read_once_a_type_is_published(tmp_path: Path) -> None:
    folder = tmp_path / "pipelines/records"
    folder.mkdir(parents=True)
    (folder / "catalog.json").write_text(json.dumps({"description": "d" * 513}))
    assert not source_doc_findings(tmp_path)

    (tmp_path / "records").mkdir()
    (tmp_path / "records/note.yml").write_text(
        "entity: orders.order\nkey: orders.order_id\n"
        "fields: [{name: note, type: text, max: 2000}]\nedit: own\npublish: true\n"
    )

    (finding,) = source_doc_findings(tmp_path)
    assert finding["field"] == "pipelines/records/catalog.json:description"


def test_the_open_demo_shows_the_shipped_words_so_its_file_is_not_read(
    tmp_path: Path,
) -> None:
    root = package(tmp_path, {"description": "d" * 513})
    (root / "access").mkdir()
    (root / "access/anonymous.yml").write_text("")

    assert not source_doc_findings(root)


def test_a_changed_catalog_json_runs_the_project_check(tmp_path: Path) -> None:
    root = package(tmp_path, {})
    (root / "stack.yml").write_text("")

    assert project_of(root / "pipelines/shop/catalog.json") == root
