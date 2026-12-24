"""mb upgrade writes owners in the CODEOWNERS GitHub reads, and starts no second
file that would hide the project's own."""

from pathlib import Path

import pytest
import testkit
from upgrade_support import CORE, commit

from metrics_book.brand import BrandError
from metrics_book.commands.upgrade import run_upgrade
from metrics_book.conventions.check import owner_warnings
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.project.codeowners import codeowners_files
from metrics_book.secrets.stored import check_review_owner
from metrics_book.upgrade import UpgradeOutcome, apply_upgrade, plan_upgrade

GITHUB = ".github/CODEOWNERS"
OTHERS = ["CODEOWNERS", "docs/CODEOWNERS"]
ADDED = "# Added by mb upgrade, reviewed like access/. A later line wins.\n"
HOUSE = "/access/ @house\n"


def project(tmp_path: Path, files: dict[str, str]) -> Path:
    """A project that holds one app and, of the CODEOWNERS files, only `files`."""
    root = testkit.project(tmp_path / "project", "upgrade_test")
    (root / GITHUB).unlink()
    for name, text in {"apps/purchasing.yml": "# held\n", **files}.items():
        (root / name).parent.mkdir(exist_ok=True)
        (root / name).write_text(text)
    commit(root)
    return root


def upgraded(root: Path) -> tuple[UpgradeOutcome, dict[str, str]]:
    """The outcome and each CODEOWNERS file, which a second upgrade leaves."""
    outcome = apply_upgrade(root, plan_upgrade(root, CORE))
    after = {each: (root / each).read_text() for each in codeowners_files(root)}
    commit(root)
    again = apply_upgrade(root, plan_upgrade(root, CORE))
    assert again.codeowners == outcome.codeowners
    assert {each: (root / each).read_text() for each in codeowners_files(root)} == after
    return outcome, after


@pytest.mark.parametrize("location", OTHERS)
@pytest.mark.parametrize("rule", ["/access/", "its own line"])
def test_upgrade_writes_in_the_only_file_the_project_has(
    tmp_path: Path, location: str, rule: str
) -> None:
    written = f"{'/' + location if rule == 'its own line' else rule} @house\n"

    outcome, after = upgraded(project(tmp_path, {location: written}))

    assert after == {location: ADDED + "/apps/ @house\n" + written}
    assert outcome.codeowners == ()


def test_upgrade_takes_the_root_file_before_the_docs_one(tmp_path: Path) -> None:
    files = {"CODEOWNERS": HOUSE, "docs/CODEOWNERS": "/access/ @writer\n"}

    outcome, after = upgraded(project(tmp_path, files))

    assert after == {**files, "CODEOWNERS": ADDED + "/apps/ @house\n" + HOUSE}
    assert outcome.codeowners == ("CODEOWNERS", "docs/CODEOWNERS")


def test_upgrade_names_two_files_and_removes_nothing(tmp_path: Path) -> None:
    files = {GITHUB: HOUSE, "CODEOWNERS": "/access/ @root\n"}
    root = project(tmp_path, files)

    planned = run_upgrade(root, CORE, dry_run=True, check_runner=lambda _: (0, "{}"))
    outcome, after = upgraded(root)

    assert planned.details["codeowners_files"] == [GITHUB, "CODEOWNERS"]
    assert outcome.codeowners == (GITHUB, "CODEOWNERS")
    assert after == {**files, GITHUB: ADDED + "/apps/ @house\n" + HOUSE}


def test_upgrade_gives_a_project_with_no_file_one_in_github(tmp_path: Path) -> None:
    outcome, after = upgraded(project(tmp_path, {}))

    assert list(after) == [GITHUB]
    assert "@your-github-handle" in after[GITHUB]
    assert outcome.codeowners == ()


def test_upgrade_writes_through_no_linked_file(tmp_path: Path) -> None:
    root = project(tmp_path, {"owners": HOUSE})
    (root / "CODEOWNERS").symlink_to("owners")
    commit(root)

    with pytest.raises(BrandError):
        apply_upgrade(root, plan_upgrade(root, CORE))

    assert (root / "owners").read_text() == HOUSE
    assert not (root / GITHUB).exists()


def test_check_warns_of_a_file_github_does_not_read(tmp_path: Path) -> None:
    root = project(tmp_path, {GITHUB: HOUSE})

    def shadowed() -> list[tuple[object, ...]]:
        return [
            (each["severity"], each["field"], each["value"])
            for each in owner_warnings(root)
            if each["code"] == codes.CODEOWNERS_SHADOWED
        ]

    assert shadowed() == []
    (root / "CODEOWNERS").write_text(HOUSE)
    (root / "docs").mkdir(exist_ok=True)
    (root / "docs/CODEOWNERS").write_text(HOUSE)
    assert shadowed() == [("warning", GITHUB, "CODEOWNERS and docs/CODEOWNERS")]


@pytest.mark.parametrize("location", OTHERS)
def test_secrets_review_still_refuses_and_says_to_move_the_file(
    tmp_path: Path, location: str
) -> None:
    owned = "".join(
        f"{path} @house\n" for path in ("/secrets/", "/secrets.yml", f"/{GITHUB}")
    )
    root = project(tmp_path, {location: owned})

    with pytest.raises(RefusalError) as refused:
        check_review_owner(root)

    for each in refused.value.refusals:
        assert each.code == codes.SECRETS_REFUSED
        assert str(each.suggestion).startswith(f"Move {location} to {GITHUB} first")


def test_the_placeholder_refusal_names_the_file_github_does_not_read(
    tmp_path: Path,
) -> None:
    files = {GITHUB: "/secrets/ @your-github-handle\n", "CODEOWNERS": HOUSE}

    with pytest.raises(RefusalError) as refused:
        check_review_owner(project(tmp_path, files))

    (refusal,) = refused.value.refusals
    assert "no owner named in CODEOWNERS:" in str(refusal.suggestion)
