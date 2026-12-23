import tarfile
from pathlib import Path

import pytest
from skills_support import CraftedUpstream, LocalUpstream, link, write_archive

from metrics_book.skills import install as skills_install
from metrics_book.skills.errors import LockError, SkillsError, UnsafeArchiveError
from metrics_book.skills.install import install, plan_placements
from metrics_book.skills.lock import Lock, parse_lock

DUCKDB = "duckdb/duckdb-skills"
HONO = "honojs/skills"


@pytest.fixture
def upstream(tmp_path: Path) -> LocalUpstream:
    upstream = LocalUpstream(tmp_path / "upstream")
    upstream.commit(
        DUCKDB,
        {
            "skills/query/SKILL.md": "query v1\n",
            "skills/query/references/notes.md": "notes\n",
            "skills/spatial/SKILL.md": "left out\n",
        },
    )
    upstream.commit(HONO, {"skills/hono/SKILL.md": "hono v1\n"})
    return upstream


@pytest.fixture
def root(tmp_path: Path) -> Path:
    root = tmp_path / "repo"
    root.mkdir()
    return root


def locked(upstream: LocalUpstream, query_path: str = "skills/query") -> Lock:
    return parse_lock(f"""
format: 1
sources:
  - repo: {DUCKDB}
    sha: {upstream.newest_sha(DUCKDB)}
    licence: MIT
    skills:
      - path: {query_path}
        area: root
  - repo: {HONO}
    sha: {upstream.newest_sha(HONO)}
    licence: MIT
    skills:
      - path: skills/hono
        area: api
""")


def test_plan_gives_each_skill_a_claude_and_an_agents_folder_in_its_area() -> None:
    lock = parse_lock("""
format: 1
sources:
  - repo: honojs/skills
    sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
    licence: MIT
    skills:
      - path: skills/hono
        area: api
""")

    (core,) = plan_placements(lock, "core")
    (project,) = plan_placements(lock, "project")

    assert core.directories == (
        Path("apps/api/.claude/skills/hono"),
        Path("apps/api/.agents/skills/hono"),
    )
    assert project.directories == ()


def test_install_puts_each_skill_in_both_folders_of_its_area_in_the_core(
    upstream: LocalUpstream, root: Path
) -> None:
    install(plan_placements(locked(upstream), "core"), root, upstream)

    for folder in (".claude", ".agents"):
        assert (root / folder / "skills/query/SKILL.md").read_text() == "query v1\n"
        assert (root / folder / "skills/query/references/notes.md").is_file()
        assert (root / "apps/api" / folder / "skills/hono/SKILL.md").is_file()
    assert not (root / ".claude/skills/spatial").exists()


def test_install_replaces_the_skill_and_leaves_other_skills_alone(
    upstream: LocalUpstream, root: Path
) -> None:
    installed = root / ".claude/skills"
    (installed / "query").mkdir(parents=True)
    (installed / "query/stale.md").write_text("from an older pin\n")
    (installed / "build_from_outcome").mkdir()
    (installed / "build_from_outcome/SKILL.md").write_text("ours\n")

    install(plan_placements(locked(upstream), "core"), root, upstream)

    assert not (installed / "query/stale.md").exists()
    assert (installed / "query/SKILL.md").read_text() == "query v1\n"
    assert (installed / "build_from_outcome/SKILL.md").read_text() == "ours\n"


def test_a_project_skips_an_area_it_has_no_folder_for_and_never_downloads_it(
    upstream: LocalUpstream, root: Path
) -> None:
    install(plan_placements(locked(upstream), "project"), root, upstream)

    assert (root / ".claude/skills/query/SKILL.md").is_file()
    assert not (root / "apps").exists()
    assert [repo for repo, _ in upstream.downloads] == [DUCKDB]


def test_a_skill_the_source_does_not_have_is_refused_naming_the_path(
    upstream: LocalUpstream, root: Path
) -> None:
    lock = locked(upstream, query_path="skills/missing")

    with pytest.raises(LockError, match="skills/missing in duckdb/duckdb-skills"):
        install(plan_placements(lock, "core"), root, upstream)


def test_an_unsafe_source_archive_installs_nothing(
    upstream: LocalUpstream, root: Path, tmp_path: Path
) -> None:
    crafted = CraftedUpstream(
        write_archive(
            tmp_path / "evil.tar.gz",
            {
                "repo-abc/skills/query/SKILL.md": "fine\n",
                "../../evil/SKILL.md": "bad\n",
            },
        )
    )

    with pytest.raises(UnsafeArchiveError):
        install(plan_placements(locked(upstream), "core"), root, crafted)

    assert list(root.iterdir()) == []


def test_a_source_served_at_another_commit_than_the_pinned_one_installs_nothing(
    upstream: LocalUpstream, root: Path, tmp_path: Path
) -> None:
    lock = locked(upstream)
    pinned = upstream.newest_sha(DUCKDB)
    served = upstream.commit(DUCKDB, {"skills/query/SKILL.md": "query v2\n"})
    other = tmp_path / "other.tar.gz"
    upstream.download(DUCKDB, served, other)

    with pytest.raises(UnsafeArchiveError, match=rf"{served}.*{pinned}"):
        install(plan_placements(lock, "core"), root, CraftedUpstream(other))

    assert list(root.iterdir()) == []


@pytest.mark.parametrize(
    "target",
    ["../..", "../spatial/SKILL.md"],
    ids=["the repository root", "a file of another skill"],
)
def test_a_link_leading_out_of_its_skill_is_refused_naming_skill_and_link(
    upstream: LocalUpstream, root: Path, tmp_path: Path, target: str
) -> None:
    crafted = CraftedUpstream(
        write_archive(
            tmp_path / "evil.tar.gz",
            {
                "repo-abc/skills/query/SKILL.md": "fine\n",
                "repo-abc/skills/query/out": link(tarfile.SYMTYPE, target),
                "repo-abc/skills/spatial/SKILL.md": "other\n",
            },
            commit=upstream.newest_sha(DUCKDB),
        )
    )

    with pytest.raises(SkillsError, match=r"query.*\bout\b.*outside the skill"):
        install(plan_placements(locked(upstream), "core"), root, crafted)

    assert not (root / ".claude/skills/query").exists()


@pytest.mark.parametrize(
    "links",
    [
        {"a": "."},
        {"deep/a": ".."},
        {"one/a": "../two", "two/b": "../one"},
        {"one/a": "../two", "one/b": "../two", "two/a": "../three"},
    ],
    ids=["its own folder", "a folder above", "each other", "a chain"],
)
def test_links_a_copy_would_follow_again_are_refused(
    upstream: LocalUpstream, root: Path, tmp_path: Path, links: dict[str, str]
) -> None:
    crafted = CraftedUpstream(
        write_archive(
            tmp_path / "evil.tar.gz",
            {
                "repo-abc/skills/query/SKILL.md": "fine\n",
                "repo-abc/skills/query/three/c.md": "fine\n",
                **{
                    f"repo-abc/skills/query/{name}": link(tarfile.SYMTYPE, target)
                    for name, target in links.items()
                },
            },
            commit=upstream.newest_sha(DUCKDB),
        )
    )

    with pytest.raises(UnsafeArchiveError, match="itself holds a link to a folder"):
        install(plan_placements(locked(upstream), "core"), root, crafted)

    assert not (root / ".claude/skills/query").exists()


def test_a_skill_that_grows_past_the_limit_when_copied_is_refused(
    upstream: LocalUpstream,
    root: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(skills_install, "MAX_UNPACKED_BYTES", 40_000)
    members = {
        f"repo-abc/skills/query/{index}.md": link(tarfile.SYMTYPE, "SKILL.md")
        for index in range(4)
    }
    crafted = CraftedUpstream(
        write_archive(
            tmp_path / "evil.tar.gz",
            {"repo-abc/skills/query/SKILL.md": "x" * 9_000, **members},
            commit=upstream.newest_sha(DUCKDB),
        )
    )

    with pytest.raises(UnsafeArchiveError, match="with its links followed"):
        install(plan_placements(locked(upstream), "core"), root, crafted)


def test_a_refusal_shows_a_name_from_the_archive_with_its_control_characters_escaped(
    tmp_path: Path, root: Path, upstream: LocalUpstream
) -> None:
    lock = locked(upstream)
    name = "out\x1b[2K\rfine\n"
    archive = write_archive(
        tmp_path / "a.tar.gz",
        {
            "repo-abc/skills/query/SKILL.md": "query\n",
            "repo-abc/other.md": "other\n",
            f"repo-abc/skills/query/{name}": link(tarfile.SYMTYPE, "../../other.md"),
        },
        lock.sources[0].sha,
    )

    with pytest.raises(UnsafeArchiveError) as refused:
        install(plan_placements(lock, "core"), root, CraftedUpstream(archive))

    assert r"a link out\u001b[2K\rfine\n that leads outside" in str(refused.value)


def test_a_copy_that_fails_is_a_skills_error_and_leaves_no_half_copy(
    upstream: LocalUpstream, root: Path, tmp_path: Path
) -> None:
    crafted = CraftedUpstream(
        write_archive(
            tmp_path / "dangling.tar.gz",
            {
                "repo-abc/skills/query/SKILL.md": "fine\n",
                "repo-abc/skills/query/gone": link(tarfile.SYMTYPE, "missing.md"),
            },
            commit=upstream.newest_sha(DUCKDB),
        )
    )

    with pytest.raises(SkillsError, match="could not install query"):
        install(plan_placements(locked(upstream), "core"), root, crafted)

    assert not (root / ".claude").exists()
