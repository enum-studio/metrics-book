import json
from pathlib import Path

import pytest
from typer.testing import CliRunner

from metrics_book.assets import ASSETS
from metrics_book.checks.project_files import main
from metrics_book.cli import app
from metrics_book.dev.images import CoreImages, base_images, project_build_commands
from metrics_book.dev.workspace import Workspace
from metrics_book.init import init_project
from metrics_book.output.refusal import RefusalError
from metrics_book.project import Project
from metrics_book.secrets.stored import check_review_owner

RULES = ("/secrets/", "/secrets.yml", "/.github/CODEOWNERS")


@pytest.fixture
def owned_project(tmp_path: Path) -> Project:
    project = init_project(tmp_path / "owned", "owned")
    path = project.root / ".github/CODEOWNERS"
    path.write_text(path.read_text().replace("@your-github-handle", "@operator"))
    return project


@pytest.mark.parametrize("gate", ["check", "project_files", "ownership_file", "build"])
@pytest.mark.parametrize("missing", [None, "ownerless", *RULES])
def test_missing_secret_ownership_refuses_with_the_rule_to_add(
    owned_project: Project,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    gate: str,
    missing: str | None,
) -> None:
    project = owned_project
    path = project.root / ".github/CODEOWNERS"
    if missing is None:
        path.unlink()
    elif missing == "ownerless":
        path.write_text("# No owner configured\n")
    else:
        path.write_text("".join(f"{r} @operator\n" for r in RULES if r != missing))
    monkeypatch.chdir(project.root)
    if gate == "check":
        result = CliRunner().invoke(app, ["check", "--staged", "--json"])
        assert result.exit_code == 1, result.output
        refusals = json.loads(result.stdout)["refusals"]
    elif gate in ("project_files", "ownership_file"):
        source = path if gate == "ownership_file" else project.root / "secrets.yml"
        assert main([str(source)]) == 1
        refusals = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    else:
        with pytest.raises(RefusalError) as caught:
            project_build_commands(
                Workspace(project, None),
                "abcdef0",
                CoreImages("x", "y"),
                base_images(ASSETS / "compose.yml"),
            )
        refusals = [vars(refusal) for refusal in caught.value.refusals]
    unowned = missing in (None, "ownerless")
    for rule in RULES if unowned else (missing,):
        refusal = next(r for r in refusals if r["value"] == rule)
        assert refusal["code"] == "secrets.refused"
        assert refusal["field"] == ".github/CODEOWNERS"
        assert rule in refusal["rule"]
        owner = "<your-github-handle>" if unowned else "@operator"
        assert f"{rule} {owner}" in refusal["suggestion"]
        assert "mb init --code-owner" in refusal["suggestion"]
    if unowned:
        path.write_text("".join(f"{rule} @your-org/data-team\n" for rule in RULES))
        with pytest.raises(RefusalError):
            check_review_owner(project.root)
        path.write_text("".join(f"{rule} <your-github-handle>\n" for rule in RULES))
        with pytest.raises(RefusalError) as caught:
            check_review_owner(project.root)
        assert caught.value.refusals[0].code == "codeowners.owner"


@pytest.mark.parametrize(
    "owner", ["@your-github-handle", "@your-org/data-team", "@Your-Org/Data-Team"]
)
def test_documented_placeholder_owners_are_refused(
    owned_project: Project, owner: str
) -> None:
    path = owned_project.root / ".github/CODEOWNERS"
    path.write_text(path.read_text().replace("@operator", owner))
    with pytest.raises(RefusalError) as caught:
        check_review_owner(owned_project.root)
    refusal = caught.value.refusals[0]
    assert refusal.code == "secrets.refused"
    assert refusal.field == ".github/CODEOWNERS"
    assert "mb init --code-owner" in str(refusal.suggestion)


@pytest.mark.parametrize("gate", ["owner", "check", "build"])
@pytest.mark.parametrize(
    ("line", "code", "token"),
    [
        ("* a@b.com", "codeowners.owner", "a@b.com"),
        (r"\#x", "codeowners.syntax", r"\#x"),
    ],
)
def test_owner_parser_refusals_keep_the_code_line_and_token(
    owned_project: Project,
    monkeypatch: pytest.MonkeyPatch,
    gate: str,
    line: str,
    code: str,
    token: str,
) -> None:
    path = owned_project.root / ".github/CODEOWNERS"
    path.write_text(f"# Header\n{line}\n")
    if gate == "owner":
        with pytest.raises(RefusalError) as caught:
            check_review_owner(owned_project.root)
        refusal = vars(caught.value.refusals[0])
    else:
        monkeypatch.chdir(owned_project.root)
        result = CliRunner().invoke(app, [gate, "--json"])
        assert result.exit_code == 1, result.output
        refusal = json.loads(result.stdout)["refusals"][0]
    assert (refusal["code"], refusal["field"], refusal["value"]) == (
        code,
        ".github/CODEOWNERS:2",
        token,
    )
    # An owner pasted from the suggestion must not pass: GitHub ignores unknown owners.
    owners = [
        word.strip(",.:")
        for word in str(refusal["suggestion"]).split()
        if word.startswith(("@", "<"))
    ]
    for owner in owners:
        path.write_text("".join(f"{rule} {owner}\n" for rule in RULES))
        with pytest.raises(RefusalError):
            check_review_owner(owned_project.root)


@pytest.mark.parametrize("relative", [".github", ".github/CODEOWNERS"])
def test_review_owner_refuses_symlinked_ownership_files(
    owned_project: Project, tmp_path: Path, relative: str
) -> None:
    path = owned_project.root / relative
    target = tmp_path / "linked-ownership"
    path.rename(target)
    path.symlink_to(target, target_is_directory=target.is_dir())
    with pytest.raises(RefusalError) as caught:
        check_review_owner(owned_project.root)
    assert caught.value.refusals[0].code == "secrets.refused"
    assert caught.value.refusals[0].field == ".github/CODEOWNERS"


def test_a_later_real_owner_reassignment_passes(owned_project: Project) -> None:
    path = owned_project.root / ".github/CODEOWNERS"
    path.write_text(path.read_text() + "/secrets/jobs.enc.yaml @another-operator\n")
    check_review_owner(owned_project.root)


@pytest.mark.parametrize(
    "override",
    ["/secrets/", "/secrets/jobs.enc.yaml", "/secrets/*.yaml", "*.yaml"],
)
def test_a_later_unowned_secret_rule_refuses(
    owned_project: Project, override: str
) -> None:
    project = owned_project
    path = project.root / ".github/CODEOWNERS"
    path.write_text(path.read_text() + f"{override}\n")
    with pytest.raises(RefusalError) as caught:
        check_review_owner(project.root)
    assert caught.value.refusals[0].value == "/secrets/"


@pytest.mark.parametrize("pattern", ["*", "/.github/", "/.github/CODEOWNERS"])
def test_blanket_and_explicit_ownership_are_accepted(
    owned_project: Project, pattern: str
) -> None:
    project = owned_project
    (project.root / ".github/CODEOWNERS").write_text(
        f"/secrets/ @operator\n/secrets.yml @operator\n{pattern} @operator\n"
    )
    check_review_owner(project.root)


def test_encrypted_project_files_require_the_operators_review(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = init_project(tmp_path / "owned", "owned")
    file = project.root / ".github/CODEOWNERS"
    owners = file.read_text()
    assert "/secrets/ @your-github-handle" in owners.splitlines()
    assert "/secrets.yml @your-github-handle" in owners.splitlines()
    assert "/.github/ @your-github-handle" in owners.splitlines()
    monkeypatch.chdir(project.root)
    refused = CliRunner().invoke(app, ["check", "--staged", "--json"])
    assert refused.exit_code == 1
    refusal = json.loads(refused.stdout)["refusals"][0]
    assert refusal["code"] == "secrets.refused"
    assert refusal["field"] == ".github/CODEOWNERS"
    assert "operator" in refusal["suggestion"]
    file.write_text(owners.replace("@your-github-handle", "@project-operator"))
    accepted = CliRunner().invoke(app, ["check", "--staged", "--json"])
    assert accepted.exit_code == 0, accepted.output
