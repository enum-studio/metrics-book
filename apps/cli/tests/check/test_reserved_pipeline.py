from pathlib import Path

import pytest
import yaml
from cli_support import Repository

from metrics_book.checks import project_files
from metrics_book.output.refusal import RefusalError
from metrics_book.project.warehouse_drops import (
    DropEntry,
    DropsError,
    load_drops,
    write_drops,
)


def test_reserved_package_returns_a_complete_finding(tmp_path: Path) -> None:
    package = tmp_path / "pipelines/records"
    package.mkdir(parents=True)
    (package / "__init__.py").write_text("")
    (tmp_path / "stack.yml").write_text("format: 1\n")

    assert project_files.project_of(package / "__init__.py") == tmp_path
    (finding,) = project_files.pipeline_findings(tmp_path)
    assert finding == {
        "file": str(package / "__init__.py"),
        "line": 1,
        "what": "raw_records is reserved for the core",
        "code": "pipelines.reserved_name",
        "field": "pipelines.records",
        "value": "records",
        "rule": "raw_records is reserved for the core",
        "suggestion": (
            "Rename the pipeline package to another name, such as record_source."
        ),
    }


def test_other_packages_and_non_packages_are_allowed(tmp_path: Path) -> None:
    for name in ("record_source", "orders"):
        package = tmp_path / "pipelines" / name
        package.mkdir(parents=True)
        (package / "__init__.py").write_text("")
    (tmp_path / "pipelines/records").mkdir()
    assert project_files.pipeline_findings(tmp_path) == []


@pytest.mark.parametrize("retired", [False, True])
def test_record_publishing_retirement_requires_a_reviewed_drop(
    repository: Repository, retired: bool
) -> None:
    root = repository.root
    repository.write("records/customer_note.yml", yaml.safe_dump({"publish": True}))
    repository.commit("Publish records")
    if retired:
        (root / "records/customer_note.yml").unlink()
    else:
        (root / "records/customer_note.yml").write_text("publish: false\n")
    repository.commit("Retire record publishing")
    (finding,) = project_files.record_publish_findings(root)
    assert finding["code"] == "records.drop_required"
    assert finding["field"] == "records.customer_note.publish"
    assert finding["value"] == "raw_records.customer_note"
    assert finding["rule"]
    assert "warehouse_drops.yml" in str(finding["suggestion"])
    assert "records_customer_note" in str(finding["suggestion"])
    write_drops(
        root,
        (
            DropEntry(
                "records_customer_note",
                "Stop publishing customer_note",
                (),
                (("raw_records", "customer_note"),),
            ),
        ),
    )
    assert project_files.record_publish_findings(root) == []
    assert load_drops(root, check_live=True)
    (root / "records/customer_note.yml").write_text("publish: true\n")
    with pytest.raises(DropsError):
        load_drops(root, check_live=True)


def test_record_retirement_checks_a_nested_project(repository: Repository) -> None:
    repository.write("nested/records/customer_note.yml", "publish: true\n")
    repository.commit()
    (repository.root / "nested/records/customer_note.yml").unlink()
    repository.commit()
    (finding,) = project_files.record_publish_findings(repository.root / "nested")
    assert finding["value"] == "raw_records.customer_note"


def test_record_retirement_passes_before_the_first_commit(tmp_path: Path) -> None:
    repository = Repository(tmp_path)
    repository.write("records/customer_note.yml", "publish: true\n")

    assert project_files.record_publish_findings(tmp_path) == []


def test_record_retirement_refuses_a_head_git_cannot_read(tmp_path: Path) -> None:
    repository = Repository(tmp_path)
    repository.write("records/customer_note.yml", "publish: true\n")
    (tmp_path / ".git/HEAD").write_text("not a ref\n")

    with pytest.raises(RefusalError):
        project_files.record_publish_findings(tmp_path)
