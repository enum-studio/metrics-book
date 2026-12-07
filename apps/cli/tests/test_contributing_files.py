import re
import subprocess
from pathlib import Path
from typing import Any

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[3]
STEPS = {
    "Agree first": ("bug.yml", "proposal.yml", "typo", "broken link", "Discussions"),
    "Set up and check": ("fork", "branch", "mb dev up", "Tier", "mb check --all"),
    "When an agent writes the change": ("AGENTS.md", "docs/standards/", "secret"),
    "The pull request": ("template", "green", "maintainer", "Martin", "people merge"),
    "Sign-off": ("Developer Certificate of Origin", "git commit -s", "author"),
    "Releases": (
        "semantic",
        "mb upgrade",
        "major",
        "one minor version",
        "implemented",
        "A maintainer tags each release",
    ),
    "Who decides": ("Enum Studio", "Martin", "good first issue", "help wanted"),
}


def read(path: str) -> str:
    return (ROOT / path).read_text()


@pytest.mark.parametrize("heading, required", STEPS.items())
def test_contribution_steps(heading: str, required: tuple[str, ...]) -> None:
    sections = re.split(r"^## ", read("CONTRIBUTING.md"), flags=re.MULTILINE)[1:]
    assert [section.splitlines()[0] for section in sections[:7]] == list(STEPS)
    section = sections[list(STEPS).index(heading)]
    for phrase in required:
        assert phrase in section


@pytest.mark.parametrize(
    "form, required",
    [
        ("bug", {"version", "environment", "steps", "expected", "actual"}),
        ("proposal", {"problem", "proposal", "alternatives", "validation"}),
    ],
)
def test_issue_forms(form: str, required: set[str]) -> None:
    document = yaml.safe_load(read(f".github/ISSUE_TEMPLATE/{form}.yml"))
    assert document["name"] and document["description"]
    fields = {field["id"]: field for field in document["body"] if "id" in field}
    assert required <= fields.keys()
    for name in required:
        assert fields[name]["validations"]["required"] is True
        assert fields[name]["attributes"]["label"]
    assert "secret" in str(document).lower()


def test_issue_routing() -> None:
    config = yaml.safe_load(read(".github/ISSUE_TEMPLATE/config.yml"))
    assert config["blank_issues_enabled"] is False
    links = {link["url"] for link in config["contact_links"]}
    origin = "https://github.com/enum-studio/metrics-book"
    assert links == {f"{origin}/discussions", f"{origin}/security/advisories/new"}
    assert "SECURITY.md" in str(config)


def test_pull_request_names_the_agent_and_the_person_steering() -> None:
    template = read(".github/pull_request_template.md")
    assert "- Agent: <!-- name and model -->" in template
    assert "- Person steering:" in template
    assert (
        "- [ ] The person steering agrees with the design and the behaviour"
        " this change ships." in template
    )


def test_docs_link_to_the_single_contribution_guide() -> None:
    page = read("apps/docs/src/content/docs/project/contributing.md")
    assert (
        "https://github.com/enum-studio/metrics-book/blob/main/CONTRIBUTING.md" in page
    )
    assert "## " not in page and "```" not in page


def workflow() -> dict[str, Any]:
    # BaseLoader preserves GitHub's YAML 1.2 `on` key rather than YAML 1.1's boolean.
    document = yaml.load(read(".github/workflows/sign-off.yml"), Loader=yaml.BaseLoader)
    assert isinstance(document, dict)
    return document


def test_sign_off_workflow_is_a_read_only_pinned_gate() -> None:
    document = workflow()
    # merge_group: the merge queue's commits need Sign-off too (merge_queue.md).
    assert document["on"] == {
        "pull_request": {"types": ["opened", "synchronize", "reopened", "edited"]},
        "merge_group": "",
    }
    assert document["permissions"] == {"contents": "read"}
    assert document["concurrency"] == {
        "group": "sign-off-${{ github.event.pull_request.number || github.ref }}",
        "cancel-in-progress": "true",
    }
    assert "secrets" not in read(".github/workflows/sign-off.yml").lower()
    assert list(document["jobs"]) == ["sign-off"]
    job = document["jobs"]["sign-off"]
    assert "permissions" not in job
    checkout, check = job["steps"]
    assert re.fullmatch(r"actions/checkout@[0-9a-f]{40}", checkout["uses"])
    assert checkout["with"]["persist-credentials"] == "false"
    assert checkout["with"]["fetch-depth"] == "0"
    head = (
        "${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha }}"
    )
    assert checkout["with"]["ref"] == head
    assert check["shell"] == "bash"
    assert check["env"] == {
        "BASE_SHA": (
            "${{ github.event.pull_request.base.sha"
            " || github.event.merge_group.base_sha }}"
        ),
        "HEAD_SHA": head,
    }
    assert "${{" not in check["run"]


@pytest.mark.parametrize(
    "message, passed",
    [
        ("Change\n\nSigned-off-by: Test <test@example.com>", True),
        (
            "Change\n\nSigned-off-by: Other <other@example.com>\n"
            "Signed-off-by: Test <test@example.com>",
            True,
        ),
        ("Change $(touch injected)\n\nSigned-off-by: Test <test@example.com>", True),
        ("Unsigned", False),
        ("Change\n\nSigned-off-by: Other <test@example.com>", False),
        ("Change\n\nSigned-off-by: Test <other@example.com>", False),
        ("Change\n\nSigned-off-by: Test <test@example.com>\n\nMore prose", False),
        ("Change\n\nCo-authored-by: Test <test@example.com>", False),
    ],
)
def test_sign_off_checks_every_commit_author(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, message: str, passed: bool
) -> None:
    monkeypatch.setenv("GIT_COMMITTER_NAME", "Integrator")
    monkeypatch.setenv("GIT_COMMITTER_EMAIL", "integrator@example.com")

    def git(*arguments: str) -> str:
        return subprocess.run(
            ["git", *arguments],
            cwd=tmp_path,
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()

    git("init", "--quiet")
    git("commit", "--allow-empty", "--quiet", "-m", "Unsigned base")
    base = git("rev-parse", "HEAD")
    git("commit", "--allow-empty", "--quiet", "-m", message)
    git(
        "commit",
        "--allow-empty",
        "--quiet",
        "-m",
        "Signed tip\n\nSigned-off-by: Test <test@example.com>",
    )
    script = workflow()["jobs"]["sign-off"]["steps"][1]["run"]
    result = subprocess.run(
        ["bash", "-euo", "pipefail", "-c", script],
        cwd=tmp_path,
        check=False,
        env={
            "PATH": "/usr/bin:/bin",
            "BASE_SHA": base,
            "HEAD_SHA": git("rev-parse", "HEAD"),
        },
        capture_output=True,
        text=True,
    )
    assert result.returncode == (0 if passed else 1), result.stdout + result.stderr
    assert not (tmp_path / "injected").exists()


@pytest.mark.parametrize("unsigned_change", [False, True])
def test_sign_off_skips_unsigned_update_merge_but_checks_changes(
    tmp_path: Path, unsigned_change: bool
) -> None:
    def git(*arguments: str) -> str:
        return subprocess.run(
            ["git", *arguments],
            cwd=tmp_path,
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()

    git("init", "--quiet", "--initial-branch=main")
    git("commit", "--allow-empty", "--quiet", "-m", "Initial base")
    git("checkout", "--quiet", "-b", "feature")
    git("commit", "--allow-empty", "--quiet", "-s", "-m", "Signed change")
    if unsigned_change:
        git("commit", "--allow-empty", "--quiet", "-m", "Unsigned change")
    git("checkout", "--quiet", "main")
    git("commit", "--allow-empty", "--quiet", "-m", "Main update")
    base = git("rev-parse", "HEAD")
    git("checkout", "--quiet", "feature")
    git("merge", "--quiet", "--no-ff", "-m", "Update branch from main", "main")

    script = workflow()["jobs"]["sign-off"]["steps"][1]["run"]
    result = subprocess.run(
        ["bash", "-euo", "pipefail", "-c", script],
        cwd=tmp_path,
        check=False,
        env={
            "PATH": "/usr/bin:/bin",
            "BASE_SHA": base,
            "HEAD_SHA": git("rev-parse", "HEAD"),
        },
        capture_output=True,
        text=True,
    )
    expected = 1 if unsigned_change else 0
    assert result.returncode == expected, result.stdout + result.stderr
