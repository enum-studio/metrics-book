from pathlib import Path

import pytest

from metrics_book.conventions.check import owner_warnings
from metrics_book.output import codes


@pytest.mark.parametrize("owner", ["@your-github-handle", "@your-org/data-team"])
@pytest.mark.parametrize("target", ["/conventions.yml", "/standards/"])
def test_placeholder_owner_still_warns_for_conventions(
    tmp_path: Path, owner: str, target: str
) -> None:
    (tmp_path / ".github").mkdir()
    (tmp_path / ".github/CODEOWNERS").write_text(f"* @reviewer\n{target} {owner}\n")

    (warning,) = owner_warnings(tmp_path)

    assert warning["code"] == codes.CODEOWNERS_COVERAGE
    assert warning["value"] == target
    assert warning["severity"] == "warning"
