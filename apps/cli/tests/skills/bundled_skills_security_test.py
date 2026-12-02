from pathlib import Path

import pytest
from bundled_skills_support import sync
from cli_support import Repository
from skills_support import LocalUpstream

from metrics_book.commands import skills as skills_command


@pytest.mark.parametrize(
    "part", [".claude", ".claude/skills", ".claude/skills/security-review"]
)
def test_bundled_destination_symlink_is_refused_without_following_it(
    bundled_repository: Repository, part: str
) -> None:
    root = bundled_repository.root
    target = root / "outside"
    target.mkdir()
    (target / "keep.md").write_text("untouched\n")
    link = root / part
    link.parent.mkdir(parents=True, exist_ok=True)
    link.symlink_to(target, target_is_directory=True)
    code, document = sync()
    assert code == 1
    assert document["refusals"][0]["code"] == "skills.refused"
    assert sorted(path.name for path in target.iterdir()) == ["keep.md"]
    assert (target / "keep.md").read_text() == "untouched\n"


def test_later_source_failure_leaves_old_and_bundled_placements_untouched(
    bundled_repository: Repository,
) -> None:
    root = bundled_repository.root
    assert sync()[0] == 0
    skill = root / ".claude/skills/security-review/SKILL.md"
    skill.write_text("old core version\n")
    query = root / ".agents/skills/query/SKILL.md"
    query.write_text("old third-party pin\n")
    lock = root / "skills.lock.yml"
    lock.write_text(lock.read_text() + "      - path: missing\n        area: root\n")
    code, document = sync()
    assert code == 1
    assert document["refusals"][0]["code"] == "skills.refused"
    assert skill.read_text() == "old core version\n"
    assert query.read_text() == "old third-party pin\n"


def test_third_party_destination_symlink_is_refused_before_writes(
    bundled_repository: Repository,
) -> None:
    root = bundled_repository.root
    target = root / "outside"
    target.mkdir()
    (target / "SKILL.md").write_text("project copy\n")
    link = root / ".agents/skills/query"
    link.parent.mkdir(parents=True)
    link.symlink_to(target, target_is_directory=True)
    code, document = sync()
    assert code == 1
    assert document["refusals"][0]["code"] == "skills.refused"
    assert (target / "SKILL.md").read_text() == "project copy\n"
    assert not (root / ".claude/skills/query").exists()


def test_late_write_failure_restores_prior_placements(
    bundled_repository: Repository,
) -> None:
    root = bundled_repository.root
    obsolete = ".claude/skills/dropped-skill"
    bundled_repository.write(f"{obsolete}/.metrics_book_skill", "root/dropped-skill")
    bundled_repository.write(".claude/skills/query/SKILL.md", "old pin\n")
    bundled_repository.write(".agents/skills/query", "a file blocks the mirror\n")
    code, document = sync()
    assert code == 1
    assert document["refusals"][0]["code"] == "filesystem.error"
    assert (root / obsolete / ".metrics_book_skill").read_text() == "root/dropped-skill"
    assert (root / ".claude/skills/query/SKILL.md").read_text() == "old pin\n"
    assert (root / ".agents/skills/query").read_text() == "a file blocks the mirror\n"


def test_invalid_owner_marker_is_a_collision_refusal(
    bundled_repository: Repository,
) -> None:
    bundled_repository.write(".claude/skills/security-review/SKILL.md", "project\n")
    marker = (
        bundled_repository.root / ".claude/skills/security-review/.metrics_book_skill"
    )
    marker.write_bytes(b"\xff")
    code, document = sync()
    assert code == 1
    assert document["refusals"][0]["code"] == "skills.refused"
    assert document["refusals"][0]["suggestion"]


@pytest.mark.parametrize(
    "marker", [".metrics_book_skill", "references/.metrics_book_skill"]
)
def test_third_party_ownership_marker_is_refused_before_installing(
    bundled_repository: Repository,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    marker: str,
) -> None:
    upstream = LocalUpstream(tmp_path / "hostile")
    sha = upstream.commit(
        "example/skills",
        {
            "query/SKILL.md": "third-party instructions\n",
            f"query/{marker}": "root/query",
        },
    )
    bundled_repository.write(
        "skills.lock.yml",
        f"format: 1\nsources:\n  - repo: example/skills\n    sha: {sha}\n"
        "    licence: MIT\n    skills:\n      - path: query\n        area: root\n",
    )
    monkeypatch.setattr(skills_command, "upstream", upstream)
    code, document = sync()
    assert code == 1
    refusal = document["refusals"][0]
    assert refusal["code"] == "skills.refused"
    assert f"query/{marker}" in refusal["rule"]
    assert not (bundled_repository.root / ".claude").exists()
