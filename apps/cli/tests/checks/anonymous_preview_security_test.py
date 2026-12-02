from pathlib import Path

import pytest

from metrics_book.checks.access import check_root
from metrics_book.checks.preview_attributes import findings
from metrics_book.dev.images import CoreImages, project_build_commands
from metrics_book.dev.workspace import locate
from metrics_book.project import ProjectError


def test_demo_checks_before_build_allow_role_only_previews(
    sample_project: Path,
) -> None:
    assert check_root(sample_project) == []
    assert list(findings(sample_project)) == []
    commands = project_build_commands(
        locate(sample_project),
        "test",
        CoreImages("api", "jobs"),
        {"anfra": "anfra", "cerbos": "cerbos"},
    )
    assert all(
        "ANONYMOUS_ACCESS=version: 1\nroles: [viewer]\n" in command
        for command in commands[:2]
    )
    (sample_project / "access/anonymous.yml").unlink()
    with pytest.raises(ProjectError, match="search is required"):
        list(findings(sample_project))


def test_demo_file_never_bypasses_attribute_policy_refusal(
    sample_project: Path,
) -> None:
    path = sample_project / "access/policies/dataset.yaml"
    path.write_text(
        "resourcePolicy:\n"
        "  resource: dataset\n"
        "  rules:\n"
        "    - condition: {match: {expr: \"P.attr.region == 'DK'\"}}\n"
    )
    measured = list(findings(sample_project))
    assert len(measured) == 1
    assert measured[0]["code"] == "report.preview.attributes"
    assert measured[0]["field"] == "reports.previews"
    assert measured[0]["value"] == "access/policies/dataset.yaml"
