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


@pytest.mark.parametrize(
    ("notify", "owners", "warned"),
    [
        ("[channel:leadership]", "/conventions.yml @a\n/standards/ @a\n", ["/alerts/"]),
        ("[owner]", "/conventions.yml @a\n/standards/ @a\n", []),
        ("[channel:leadership]", "* @a\n", []),
        ("[channel:leadership]", "* @a\n/alerts/\n", ["/alerts/"]),
    ],
)
def test_an_alert_that_names_a_channel_needs_a_review_owner(
    tmp_path: Path, notify: str, owners: str, warned: list[str]
) -> None:
    (tmp_path / ".github").mkdir()
    (tmp_path / ".github/CODEOWNERS").write_text(owners)
    (tmp_path / "alerts").mkdir()
    (tmp_path / "alerts/margin_low.yml").write_text(f"notify: {notify}\n")

    assert [warning["value"] for warning in owner_warnings(tmp_path)] == warned
