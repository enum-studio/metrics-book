import json
from dataclasses import replace
from pathlib import Path

import pytest
from cli_support import Repository
from click.testing import Result
from skills_support import CraftedUpstream, LocalUpstream, write_archive
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.commands import skills as skills_command
from metrics_book.output.refusal import RefusalError
from metrics_book.skills import install as skills_install
from metrics_book.skills.areas import AREAS
from metrics_book.skills.lock import load_lock
from metrics_book.skills.update import SourceUpdate

DUCKDB = "duckdb/duckdb-skills"
HONO = "honojs/skills"


@pytest.fixture
def upstream(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> LocalUpstream:
    upstream = LocalUpstream(tmp_path_factory.mktemp("upstream"))
    upstream.commit(DUCKDB, {"skills/query/SKILL.md": "query v1\n"})
    upstream.commit(HONO, {"skills/hono/SKILL.md": "hono v1\n"})
    monkeypatch.setattr(skills_command, "upstream", upstream)
    return upstream


def lock_text(upstream: LocalUpstream) -> str:
    return f"""# kept when the lock is rewritten
format: 1
sources:
  - repo: {DUCKDB}
    sha: {upstream.newest_sha(DUCKDB)}
    licence: MIT
    skills:
      - path: skills/query
        area: root
  - repo: {HONO}
    sha: {upstream.newest_sha(HONO)}
    licence: MIT
    skills:
      - path: skills/hono
        area: api
"""


@pytest.fixture
def core(repository: Repository, upstream: LocalUpstream) -> Repository:
    repository.write("skills.lock.yml", lock_text(upstream))
    return repository


def run(*arguments: str) -> Result:
    return CliRunner().invoke(app, ["skills", "sync", *arguments])


def test_a_dry_run_lists_what_would_be_installed_and_touches_nothing(
    core: Repository, upstream: LocalUpstream
) -> None:
    result = run("--dry-run", "--json")

    document = json.loads(result.stdout)
    assert result.exit_code == 0
    assert document["dry_run"] is True
    assert document["repo_kind"] == "core"
    assert [(s["status"], s["skill"], s["area"]) for s in document["skills"]] == [
        ("would_install", "query", "root"),
        ("would_install", "hono", "api"),
    ] + [
        ("would_install", path.parent.name, area)
        for area in AREAS
        for path in sorted((skills_install.ASSETS / "skills" / area).glob("*/SKILL.md"))
    ]
    assert document["skills"][1]["directories"] == [
        "apps/api/.claude/skills/hono",
        "apps/api/.agents/skills/hono",
    ]
    assert upstream.downloads == []
    assert not (core.root / ".claude").exists()


def test_sync_installs_the_pinned_skills_and_says_so(core: Repository) -> None:
    result = run()

    assert result.exit_code == 0
    assert result.stdout.splitlines()[0].startswith(
        "installed  root  query  duckdb/duckdb-skills@"
    )
    assert (core.root / ".claude/skills/query/SKILL.md").read_text() == "query v1\n"
    assert (core.root / "apps/api/.agents/skills/hono/SKILL.md").is_file()


def test_sync_text_shows_only_seven_characters_of_the_pin(
    core: Repository, upstream: LocalUpstream
) -> None:
    sha = upstream.newest_sha(DUCKDB)

    result = run()

    assert result.exit_code == 0
    query_line = next(line for line in result.stdout.splitlines() if " query  " in line)
    assert query_line.endswith(f"{DUCKDB}@{sha[:7]}")


def test_sync_text_shows_the_full_core_version_for_bundled_skills(
    core: Repository, monkeypatch: pytest.MonkeyPatch
) -> None:
    version = "0.10.0-rc.1"
    monkeypatch.setattr(skills_install, "__version__", version)

    result = run()

    assert result.exit_code == 0
    skill_line = next(
        line for line in result.stdout.splitlines() if "security-review" in line
    )
    assert skill_line.endswith(f"metrics-book/core@{version}")


def test_every_path_a_sync_writes_in_the_core_is_ignored_by_the_root_gitignore(
    repository: Repository, upstream: LocalUpstream, repo_root: Path
) -> None:
    skills = "".join(
        f"      - path: skills/query\n        area: {area}\n" for area in AREAS
    )
    repository.write(
        "skills.lock.yml",
        f"format: 1\nsources:\n  - repo: {DUCKDB}\n"
        f"    sha: {upstream.newest_sha(DUCKDB)}\n    licence: MIT\n"
        f"    skills:\n{skills}",
    )
    repository.write(".gitignore", (repo_root / ".gitignore").read_text())

    def files() -> set[str]:
        return {
            path.relative_to(repository.root).as_posix()
            for path in repository.root.rglob("*")
            if path.is_file() and ".git" not in path.relative_to(repository.root).parts
        }

    before = files()
    assert run().exit_code == 0
    written = sorted(files() - before)

    assert len(written) == 2 * len(AREAS) + 2 * sum(
        1 + sum(path.is_file() for path in skill.parent.rglob("*"))
        for skill in (skills_install.ASSETS / "skills").glob("*/*/SKILL.md")
    )
    ignored = repository.git("check-ignore", *written).split()
    assert sorted(ignored) == written


def test_in_a_project_the_api_skill_is_skipped_and_says_why(
    core: Repository, upstream: LocalUpstream
) -> None:
    core.write("stack.yml")

    result = run()

    assert result.exit_code == 0
    assert "skipped  api  hono  honojs/skills@" in result.stdout
    assert "(no api folder in a project)" in result.stdout
    assert not (core.root / "apps").exists()
    assert [repo for repo, _ in upstream.downloads] == [DUCKDB]


def test_update_shows_the_diff_and_leaves_the_lock_without_yes(
    core: Repository, upstream: LocalUpstream
) -> None:
    run()
    new = upstream.commit(DUCKDB, {"skills/query/SKILL.md": "query v2\n"})
    before = (core.root / "skills.lock.yml").read_text()

    result = run("--update")

    assert result.exit_code == 0
    assert "duckdb/duckdb-skills: " in result.stdout
    assert "-query v1\n+query v2\n" in result.stdout
    assert "honojs/skills is up to date at " in result.stdout
    assert f"`mb skills sync --update --yes --expect {new}`" in result.stdout
    assert (core.root / "skills.lock.yml").read_text() == before


def test_update_with_yes_pins_the_expected_commit_and_keeps_the_rest_of_the_lock(
    core: Repository, upstream: LocalUpstream
) -> None:
    before = (core.root / "skills.lock.yml").read_text()
    old = upstream.newest_sha(DUCKDB)
    run()
    new = upstream.commit(DUCKDB, {"skills/query/SKILL.md": "query v2\n"})

    result = run("--update", "--yes", "--expect", new, "--json")

    assert result.exit_code == 0
    assert json.loads(result.stdout)["written"] is True
    assert (core.root / "skills.lock.yml").read_text() == before.replace(old, new)


def test_the_command_for_one_source_names_that_source(
    core: Repository, upstream: LocalUpstream
) -> None:
    new = upstream.commit(DUCKDB, {"skills/query/SKILL.md": "query v2\n"})

    result = run("--update", "duckdb-skills")

    assert f"`mb skills sync {DUCKDB} --update --yes --expect {new}`" in result.stdout


def test_a_source_that_moved_after_the_review_is_refused_and_no_pin_changes(
    core: Repository, upstream: LocalUpstream
) -> None:
    before = (core.root / "skills.lock.yml").read_text()
    hono = upstream.commit(HONO, {"skills/hono/SKILL.md": "hono v2\n"})
    reviewed = upstream.commit(DUCKDB, {"skills/query/SKILL.md": "query v2\n"})
    newest = upstream.commit(DUCKDB, {"skills/query/SKILL.md": "query v3\n"})

    result = run("--update", "--yes", "--expect", reviewed, "--expect", hono, "--json")

    document = json.loads(result.stdout)
    refusal = document["refusals"][0]
    assert (result.exit_code, refusal["code"], refusal["field"], refusal["value"]) == (
        1,
        "skills.commit_not_reviewed",
        "source",
        DUCKDB,
    )
    assert newest not in result.stdout
    assert refusal["suggestion"] == f"review `mb skills sync {DUCKDB} --update` again"
    assert len(document["refusals"]) == 1
    assert document["changed"] == []
    assert (core.root / "skills.lock.yml").read_text() == before


def test_one_expected_commit_pins_one_source(core: Repository) -> None:
    # A source and its fork can be at one commit. Only one was reviewed.
    new = "c" * 40
    updates = [SourceUpdate(source, new, "") for source in load_lock(core.root).sources]

    with pytest.raises(RefusalError) as refused:
        skills_command._refuse_unreviewed(updates, [new])

    assert [each.value for each in refused.value.refusals] == [HONO]
    skills_command._refuse_unreviewed(updates, [new, new])
    pinned = replace(updates[0].source, sha=new)
    updates[0] = SourceUpdate(pinned, new, "")
    skills_command._refuse_unreviewed(updates, [new])


def test_an_expected_commit_no_source_is_at_is_refused(
    core: Repository, upstream: LocalUpstream
) -> None:
    before = (core.root / "skills.lock.yml").read_text()
    new = upstream.commit(DUCKDB, {"skills/query/SKILL.md": "query v2\n"})

    result = run("--update", "--yes", "--expect", new, "--expect", "b" * 40, "--json")

    refusal = json.loads(result.stdout)["refusals"][0]
    assert (result.exit_code, refusal["code"], refusal["value"]) == (
        1,
        "skills.commit_not_reviewed",
        "b" * 40,
    )
    assert (core.root / "skills.lock.yml").read_text() == before


def test_the_diff_in_a_terminal_shows_control_characters_as_escapes(
    core: Repository, upstream: LocalUpstream
) -> None:
    run()
    text = "\tone\rtwo\x1b[2K \u202ethree\u2028four \U000e0041\ufe0f \u00e6\n"
    upstream.commit(DUCKDB, {"skills/query/SKILL.md": text})

    shown = run("--update").stdout
    details = json.loads(run("--update", "--json").stdout)
    assert details["pin_command"] in shown

    assert (
        "+\tone\\rtwo\\u001b[2K \\u202ethree\\u2028four "
        "\\udb40\\udc41\\ufe0f \u00e6\n" in shown
    )
    assert f"+{text}" in details["sources"][0]["diff"]


def test_update_takes_one_source_by_full_or_short_name(
    core: Repository, upstream: LocalUpstream
) -> None:
    upstream.commit(HONO, {"skills/hono/SKILL.md": "hono v2\n"})

    for name in (HONO, "skills"):
        result = run("--update", name, "--json")
        assert result.exit_code == 0
        assert [s["repo"] for s in json.loads(result.stdout)["sources"]] == [HONO]


def test_a_short_name_shared_by_two_sources_is_refused_listing_both(
    repository: Repository, upstream: LocalUpstream
) -> None:
    repository.write(
        "skills.lock.yml",
        "format: 1\nsources:\n"
        + "".join(
            f"  - repo: {repo}\n    sha: {'a' * 40}\n    licence: MIT\n"
            f"    skills:\n      - path: skills/one\n        area: {area}\n"
            for repo, area in (("cerbos/skills", "root"), ("honojs/skills", "api"))
        ),
    )

    result = run("--update", "skills")

    assert result.exit_code == 1
    assert "cerbos/skills" in result.stderr
    assert "honojs/skills" in result.stderr
    assert upstream.downloads == []


@pytest.mark.parametrize(
    "arguments",
    [
        ("--yes",),
        ("nobody/nothing",),
        ("--update", "--dry-run"),
        ("--update", "--yes"),
        ("--update", "--expect", "a" * 40),
        ("--update", "--yes", "--expect", "a" * 7),
    ],
)
def test_a_wrong_command_line_exits_two_and_changes_nothing(
    core: Repository, upstream: LocalUpstream, arguments: tuple[str, ...]
) -> None:
    result = run(*arguments)

    assert result.exit_code == 2
    assert result.stdout == ""
    assert result.stderr
    assert upstream.downloads == []


def test_a_source_the_lock_does_not_name_is_refused_with_the_ones_it_does(
    core: Repository, upstream: LocalUpstream
) -> None:
    result = run("--update", "nobody/nothing", "--json")

    refusal = json.loads(result.stdout)["refusals"][0]
    assert (result.exit_code, refusal["code"], refusal["value"]) == (
        1,
        "skills.unknown_source",
        "nobody/nothing",
    )
    assert upstream.downloads == []


def test_an_unsafe_archive_exits_one_with_the_reason(
    core: Repository, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    evil = write_archive(
        tmp_path / "evil.tar.gz", {"repo-abc/a": "x", "../../evil/SKILL.md": "x"}
    )
    monkeypatch.setattr(skills_command, "upstream", CraftedUpstream(evil))

    result = run()

    assert result.exit_code == 1
    assert result.stdout == ""
    assert "'../../evil/SKILL.md' is outside the target" in result.stderr
    assert not (core.root / ".claude").exists()


def test_with_json_an_error_is_a_json_document(repository: Repository) -> None:
    result = run("--json")

    assert result.exit_code == 1
    assert "skills.lock.yml not found" in json.loads(result.stdout)["error"]
    assert result.stderr == ""
