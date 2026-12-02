"""This repository is public: tracked files hold nothing private.

The rules are in the root AGENTS.md, "This repository is public". This test
enforces the two that a machine can check: no machine-local paths, and no
term from a maintainer's private list. The list itself is never committed;
it names what must stay out, so committing it would publish it.
"""

import os
import re
import subprocess
from pathlib import Path

import pytest

REPOSITORY = Path(__file__).resolve().parents[4]
PRIVATE_TERMS = Path("~/.config/metrics-book/private-terms.txt")

# Paths that only exist on one person's machine. The docs write `/Users/me/`
# for any reader's home. Shared and CI homes are nobody's, and the container
# images run as the named users below.
SHARED_HOMES = "me|Shared|runner"
CONTAINER_USERS = "anfra|vscode|agent|node|runner"
MACHINE_LOCAL = re.compile(
    rf"/Users/(?!(?:{SHARED_HOMES})/)[A-Za-z0-9._-]+/"
    rf"|[A-Za-z]:\\Users\\(?!(?:{SHARED_HOMES})\\)[A-Za-z0-9._-]+\\"
    rf"|/home/(?!(?:{CONTAINER_USERS})/)[A-Za-z0-9._-]+/"
    r"|pytest-of-(?!(?:user|root)\b)[A-Za-z0-9]"
    r"|(?:/private)?/var/folders/"
    r"|(?:/private)?/tmp/claude-"
    r"|\.mb-coordinator"
)

# Files allowed to hold a local path because they define a rule about one.
PATH_RULE_FILES = frozenset(
    {
        "apps/cli/tests/agent_first/test_public_repository.py",
        "apps/cli/src/metrics_book/assets/gitleaks_history_rules.toml",
    }
)


def tracked_text_files(skip: frozenset[str] = frozenset()) -> list[str]:
    listing = subprocess.run(
        ["git", "grep", "-I", "-l", "-e", "", "--", "."],
        cwd=REPOSITORY,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=True,
    )
    return [path for path in listing.stdout.splitlines() if path not in skip]


def private_terms() -> list[str]:
    configured = os.environ.get("MB_PRIVATE_TERMS_FILE")
    if configured:
        # A list someone named must exist: a typo would pass every tree.
        source = Path(configured)
        assert source.is_file(), f"MB_PRIVATE_TERMS_FILE names no file: {configured}"
    else:
        source = PRIVATE_TERMS.expanduser()
        if not source.is_file():
            return []
    lines = (line.strip() for line in source.read_text().splitlines())
    terms = [line for line in lines if line and not line.startswith("#")]
    # A named list with no terms would pass every tree, like a missing one.
    assert terms or not configured, (
        f"MB_PRIVATE_TERMS_FILE holds no terms: {configured}"
    )
    return terms


def findings(
    pattern: re.Pattern[str],
    skip: frozenset[str] = frozenset(),
    *,
    show_match: bool = True,
) -> list[str]:
    found = []
    for relative in tracked_text_files(skip):
        text = (REPOSITORY / relative).read_text(errors="replace")
        for number, line in enumerate(text.splitlines(), start=1):
            match = pattern.search(line)
            if match:
                place = f"{relative}:{number}"
                found.append(f"{place}: {match.group(0)}" if show_match else place)
    return found


def test_tracked_files_hold_no_machine_local_path() -> None:
    found = findings(MACHINE_LOCAL, PATH_RULE_FILES)
    assert found == [], (
        "Machine-local paths in tracked files. Write /Users/me/, ~/ or a "
        "placeholder instead (AGENTS.md, This repository is public):\n"
        + "\n".join(found)
    )


def test_the_rule_recognises_what_it_refuses_and_lets_placeholders_through() -> None:
    refused = [
        "/Users/someone/git/project",
        "/private/var/folders/ab/cd/T/x",
        "/tmp/pytest-of-someone/pytest-1/",
        "~/git_repositories/.mb-coordinator/notes.md",
        "/var/folders/ab/cd/T/x",
        "/tmp/claude-501/scratch",
        "C:\\Users\\someone\\project",
        "/home/someone/project",
    ]
    allowed = [
        "/Users/me/.config/mb/reporting.json",
        "/tmp/pytest-of-user/pytest-0/",
        "/tmp/pytest-of-<user>",
        "/home/anfra/.anfra",
        "/Users/Shared/data",
        "/Users/runner/work",
        "/tmp/pytest-of-root/pytest-3/",
    ]
    assert [path for path in refused if not MACHINE_LOCAL.search(path)] == []
    assert [path for path in allowed if MACHINE_LOCAL.search(path)] == []


def test_tracked_files_hold_no_private_term() -> None:
    terms = private_terms()
    if not terms:
        # No list on this machine: only a maintainer keeps one.
        return
    pattern = re.compile("|".join(re.escape(term) for term in terms), re.IGNORECASE)
    # Name the place, never the term: the output may be pasted somewhere public.
    places = findings(pattern, show_match=False)
    assert places == [], (
        "A term from the private list is in tracked files. Remove it "
        "(AGENTS.md, This repository is public):\n" + "\n".join(places)
    )


def test_a_named_list_must_hold_terms(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for name, text in [("empty.txt", ""), ("comments.txt", "# only\n\n# notes\n")]:
        listed = tmp_path / name
        listed.write_text(text)
        monkeypatch.setenv("MB_PRIVATE_TERMS_FILE", str(listed))
        with pytest.raises(AssertionError, match="holds no terms"):
            private_terms()
    monkeypatch.setenv("MB_PRIVATE_TERMS_FILE", str(tmp_path / "missing.txt"))
    with pytest.raises(AssertionError, match="names no file"):
        private_terms()


def test_term_findings_name_the_place_and_never_the_term() -> None:
    # A term may itself hold ": ", so places are built without the match.
    pattern = re.compile(re.escape("This repository is public"))
    places = findings(pattern, show_match=False)
    assert places
    assert all(re.fullmatch(r"[^\s:][^:]*:\d+", place) for place in places)
    assert not any("This repository" in place for place in places)
