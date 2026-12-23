from dataclasses import replace
from pathlib import Path

import pytest
from skills_support import LocalUpstream

from metrics_book.skills.errors import LockError, SkillsError
from metrics_book.skills.install import Placement, install, plan_placements
from metrics_book.skills.lock import Lock, Skill, parse_lock
from metrics_book.skills.update import _diff_folders, diff_against_newest

REPO = "dbt-labs/dbt-agent-skills"
SKILL = "skills/dbt/skills/running"
INSTALLED = "templates/ecommerce/transform/.claude/skills/running"


@pytest.fixture
def upstream(tmp_path: Path) -> LocalUpstream:
    upstream = LocalUpstream(tmp_path / "upstream")
    upstream.commit(
        REPO,
        {
            f"{SKILL}/SKILL.md": "run\nwith care\n",
            f"{SKILL}/old.md": "to go\n",
            f"{SKILL}/logo.bin": "\n",
        },
    )
    return upstream


@pytest.fixture
def root(tmp_path: Path) -> Path:
    root = tmp_path / "repo"
    root.mkdir()
    return root


@pytest.fixture
def lock(upstream: LocalUpstream) -> Lock:
    return parse_lock(f"""
format: 1
sources:
  - repo: {REPO}
    sha: {upstream.newest_sha(REPO)}
    licence: Apache-2.0
    skills:
      - path: {SKILL}
        area: transform
""")


@pytest.fixture
def placements(lock: Lock) -> list[Placement]:
    return plan_placements(lock, "core")


def test_a_source_that_has_not_moved_has_no_diff(
    upstream: LocalUpstream, lock: Lock, placements: list[Placement]
) -> None:
    result = diff_against_newest(lock.sources[0], placements, upstream)

    assert not result.moved
    assert result.diff == ""
    assert upstream.downloads == []


def test_the_diff_shows_changed_added_and_removed_files_against_the_pinned_commit(
    upstream: LocalUpstream, lock: Lock, placements: list[Placement]
) -> None:
    (upstream.base / REPO / SKILL / "old.md").unlink()
    newest = upstream.commit(
        REPO, {f"{SKILL}/SKILL.md": "run\nwithout care\n", f"{SKILL}/new.md": "new\n"}
    )

    result = diff_against_newest(lock.sources[0], placements, upstream)

    assert result.moved
    assert result.newest_sha == newest
    assert f"--- a/{INSTALLED}/SKILL.md\n+++ b/{INSTALLED}/SKILL.md\n" in result.diff
    assert "-with care\n+without care\n" in result.diff
    assert f"--- /dev/null\n+++ b/{INSTALLED}/new.md\n@@ -0,0 +1 @@\n+new\n" in (
        result.diff
    )
    assert f"--- a/{INSTALLED}/old.md\n+++ /dev/null\n@@ -1 +0,0 @@\n-to go\n" in (
        result.diff
    )
    assert "logo.bin" not in result.diff


def test_the_diff_starts_from_the_pinned_commit_whatever_is_installed(
    upstream: LocalUpstream,
    root: Path,
    lock: Lock,
    placements: list[Placement],
) -> None:
    newest = upstream.commit(REPO, {f"{SKILL}/SKILL.md": "run\nchanged\n"})
    newer = Lock((replace(lock.sources[0], sha=newest),))
    install(plan_placements(newer, "core"), root, upstream)

    result = diff_against_newest(lock.sources[0], placements, upstream)

    assert "-with care\n+changed\n" in result.diff


def test_the_diff_shows_every_change_an_install_would_make(
    upstream: LocalUpstream, lock: Lock, placements: list[Placement]
) -> None:
    folder = upstream.base / REPO / SKILL
    (folder / "linked").symlink_to("real")
    (folder / "old.md").chmod(0o755)
    upstream.commit(REPO, {f"{SKILL}/real/a.md": "a\n", f"{SKILL}/empty": ""})

    diff = diff_against_newest(lock.sources[0], placements, upstream).diff

    assert f"+++ b/{INSTALLED}/linked/a.md\n" in diff
    assert f"+++ b/{INSTALLED}/real/a.md\n" in diff
    assert f"Empty file {INSTALLED}/empty is added\n" in diff
    assert f"{INSTALLED}/old.md is now executable\n" in diff


def test_a_skill_the_pinned_commit_does_not_have_shows_as_all_new(
    upstream: LocalUpstream, lock: Lock
) -> None:
    moved = Skill("skills/moved/running", "transform")
    source = replace(lock.sources[0], skills=(moved,))
    upstream.commit(REPO, {f"{moved.path}/SKILL.md": "run\n"})

    placements = plan_placements(Lock((source,)), "core")
    result = diff_against_newest(source, placements, upstream)

    assert f"--- /dev/null\n+++ b/{INSTALLED}/SKILL.md\n" in result.diff
    assert "+run\n" in result.diff


def test_a_rename_that_changes_only_the_case_is_shown(tmp_path: Path) -> None:
    old, new = tmp_path / "old", tmp_path / "new"
    for folder, name in ((old, "agents.md"), (new, "AGENTS.md")):
        folder.mkdir()
        (folder / name).write_text("same\n")

    diff = _diff_folders(old, new, Path("skill"))

    assert "+++ b/skill/AGENTS.md\n" in diff
    assert "--- a/skill/agents.md\n" in diff


def test_a_change_of_bytes_that_reads_the_same_is_still_named(tmp_path: Path) -> None:
    old, new = tmp_path / "old", tmp_path / "new"
    for folder, content in ((old, b"\xff\n"), (new, b"\\xff\n")):
        folder.mkdir()
        (folder / "a.md").write_bytes(content)

    diff = _diff_folders(old, new, Path("skill"))

    assert diff == "skill/a.md differs in bytes that are not text\n"


def test_a_skill_that_cannot_be_copied_is_refused_by_its_name(
    upstream: LocalUpstream, lock: Lock, placements: list[Placement]
) -> None:
    (upstream.base / REPO / SKILL / "gone").symlink_to("missing.md")
    upstream.commit(REPO, {})

    with pytest.raises(SkillsError, match="could not install running into"):
        diff_against_newest(lock.sources[0], placements, upstream)


@pytest.mark.parametrize(
    ("name", "content"),
    [
        ("SKILL.md", b"\xffhidden\n"),
        ("SKILL.md", b"\x00\xffhidden\n"),
        ("run.sh", b"\xffhidden\n"),
        ("run.sh", b"\x00hidden\n"),
        ("notes.mdx", b"\xffhidden\n"),
    ],
)
def test_a_text_file_with_a_stray_byte_is_still_shown(
    upstream: LocalUpstream,
    lock: Lock,
    placements: list[Placement],
    name: str,
    content: bytes,
) -> None:
    (upstream.base / REPO / SKILL / name).write_bytes(content)
    upstream.commit(REPO, {})

    result = diff_against_newest(lock.sources[0], placements, upstream)

    assert "hidden\n" in result.diff
    assert "Binary file" not in result.diff


def test_only_a_newline_ends_a_line_of_the_diff_and_a_file_name_stays_on_one(
    upstream: LocalUpstream, lock: Lock, placements: list[Placement]
) -> None:
    upstream.commit(
        REPO,
        {
            f"{SKILL}/SKILL.md": "run\nwith\rgreat care\n",
            f"{SKILL}/a\n+b.md": "named\n",
        },
    )

    result = diff_against_newest(lock.sources[0], placements, upstream)

    assert "-with care\n+with\rgreat care\n" in result.diff
    assert f"+++ b/{INSTALLED}/a\\n+b.md\n" in result.diff


def test_a_file_that_is_not_text_is_reported_as_differing(
    upstream: LocalUpstream, lock: Lock, placements: list[Placement]
) -> None:
    (upstream.base / REPO / SKILL / "logo.bin").write_bytes(b"\xff\xfe\x00")
    upstream.commit(REPO, {})

    result = diff_against_newest(lock.sources[0], placements, upstream)

    assert (
        f"Binary file {INSTALLED}/logo.bin differs: open it before you pin\n"
        in result.diff
    )


def test_a_skill_the_newest_commit_no_longer_has_stops_the_update(
    upstream: LocalUpstream, lock: Lock, placements: list[Placement]
) -> None:
    (upstream.base / REPO / SKILL / "SKILL.md").unlink()
    upstream.commit(REPO, {})

    with pytest.raises(LockError, match=SKILL):
        diff_against_newest(lock.sources[0], placements, upstream)
