"""The review paths mb checks are the ones the api requires, from one list."""

import json
import subprocess
from pathlib import Path

import pytest

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.project.codeowners import (
    CODEOWNERS_PATHS,
    REVIEW_PATHS,
    WHEN_PRESENT,
    compare_ownership,
)

ROOT = Path(__file__).resolve().parents[4]
OWNER = "@example/data"


def test_review_paths_are_the_api_paths() -> None:
    cli = ROOT / "apps/cli/src/metrics_book/assets/definition_paths.json"
    api = ROOT / "apps/api/src/services/definition-paths.json"
    assert cli.read_text() == api.read_text()
    shared = json.loads(cli.read_text())
    source = (ROOT / "apps/api/src/services/sync-review.ts").read_text()
    assert "definitionPaths.files" in source
    assert "definitionPaths.directories" in source
    assert "definitionPaths.owners_when_present" in source
    # styles.css is a file; every other one is a folder.
    assert (
        tuple(
            name if name in shared["files"] else f"{name}/"
            for name in shared["owners_when_present"]
        )
        == WHEN_PRESENT
    )
    assert set(WHEN_PRESENT) <= set(REVIEW_PATHS)
    assert set(REVIEW_PATHS) == {
        *shared["files"],
        *(f"{name}/" for name in shared["directories"]),
        *CODEOWNERS_PATHS,
    }
    assert {"shell.yml", "pages/", "blocks/", "alerts/"} <= set(REVIEW_PATHS)


def git(root: Path, *arguments: str) -> str:
    return subprocess.check_output(
        ["git", "-C", str(root), *arguments], text=True
    ).strip()


def test_path_only_codeowners_missing_pages_is_refused(tmp_path: Path) -> None:
    lines = [f"/{path} {OWNER}" for path in REVIEW_PATHS if path != "pages/"]
    (tmp_path / "CODEOWNERS").write_text("\n".join(lines) + "\n")
    git(tmp_path, "init", "-q")
    git(tmp_path, "config", "user.name", "Test")
    git(tmp_path, "config", "user.email", "test@example.com")
    git(tmp_path, "add", ".")
    git(tmp_path, "commit", "-qm", "Test")
    head = git(tmp_path, "rev-parse", "HEAD")
    with pytest.raises(RefusalError) as caught:
        compare_ownership(tmp_path, head, head, frozenset({OWNER}))
    refusal = caught.value.refusals[0]
    assert refusal.code == codes.CODEOWNERS_COVERAGE
    assert refusal.value == "pages/"
    assert refusal.suggestion == "Add /pages/ @<owner> as the last line"
