import re
import shutil
from pathlib import Path
from urllib.parse import urlsplit

import pytest
import testkit
import yaml
from bundled_skills_support import sync
from cli_support import Repository

from metrics_book.assets import ASSETS

NAMES = {"security-review", "upgrade-versions"}


@pytest.mark.parametrize("kind", ["core", "project"])
def test_bundled_sync_places_both_mirrors_and_reports_each_placement(
    bundled_repository: Repository, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    root = bundled_repository.root
    if kind == "project":
        root = root / "acme"
        testkit.project(root, "acme", code_owner="@your-github-handle")
        (root / "skills.lock.yml").write_text(
            (bundled_repository.root / "skills.lock.yml").read_text()
        )
        # init inside a repository creates no nested git repository.
        Repository(root)
        monkeypatch.chdir(root)
    code, document = sync()
    assert code == 0, document
    bundled = [item for item in document["skills"] if item["skill"] in NAMES]
    assert {item["skill"] for item in bundled} == NAMES
    for item in bundled:
        expected = [
            f"{folder}/skills/{item['skill']}" for folder in (".claude", ".agents")
        ]
        assert item["directories"] == expected
        assert set(expected) <= set(document["changed"])
        text = (ASSETS / "skills/root" / item["skill"] / "SKILL.md").read_text()
        text = text.replace(
            "](.metrics_book/standards/",
            "](../../../docs/standards/"
            if kind == "core"
            else "](../../../.metrics_book/standards/",
        )
        for directory in expected:
            assert (root / directory / "SKILL.md").read_text() == text
    assert (root / ".agents/skills/query/SKILL.md").read_text() == "third party\n"


@pytest.mark.parametrize("folder", [".claude", ".agents"])
def test_bundled_collision_refuses_before_any_placement_changes(
    bundled_repository: Repository, folder: str
) -> None:
    path = f"{folder}/skills/upgrade-versions/SKILL.md"
    bundled_repository.write(path, "project owned\n")
    for arguments in [(), ("--dry-run",)]:
        code, document = sync(*arguments)
        assert code == 1
        refusal = document["refusals"][0]
        assert refusal["code"] == "skills.refused"
        assert refusal["field"] == str(Path(path).parent)
        assert refusal["suggestion"]
        assert (bundled_repository.root / path).read_text() == "project owned\n"
        assert not (bundled_repository.root / ".claude/skills/query").exists()
        assert not (bundled_repository.root / ".claude/skills/security-review").exists()


def test_bundled_third_party_name_collision_is_refused(
    bundled_repository: Repository,
) -> None:
    lock = bundled_repository.root / "skills.lock.yml"
    lock.write_text(lock.read_text().replace("path: query", "path: security-review"))
    code, document = sync()
    assert code == 1
    refusal = document["refusals"][0]
    assert refusal["code"] == "skills.refused"
    assert "security-review" in refusal["rule"]
    assert refusal["suggestion"]
    assert not (bundled_repository.root / ".claude").exists()


def test_bundled_stale_placement_is_replaced_and_placed_copies_are_ignored(
    bundled_repository: Repository, repo_root: Path
) -> None:
    assert sync()[0] == 0
    for folder in (".claude", ".agents"):
        path = bundled_repository.root / folder / "skills/security-review"
        (path / "SKILL.md").write_text("stale\n")
        (path / "removed.md").write_text("obsolete\n")
    assert sync()[0] == 0
    bundled_repository.write(".gitignore", (repo_root / ".gitignore").read_text())
    for folder in (".claude", ".agents"):
        path = f"{folder}/skills/security-review"
        assert not (bundled_repository.root / path / "removed.md").exists()
        assert (bundled_repository.root / path / "SKILL.md").read_bytes() == (
            ASSETS / "skills/root/security-review/SKILL.md"
        ).read_bytes().replace(
            b"](.metrics_book/standards/", b"](../../../docs/standards/"
        )
        assert bundled_repository.git("check-ignore", f"{path}/SKILL.md").strip()


@pytest.mark.parametrize("name", sorted(NAMES))
@pytest.mark.parametrize("kind", ["core", "project"])
def test_bundled_skill_document_links_resolve(
    bundled_repository: Repository,
    repo_root: Path,
    monkeypatch: pytest.MonkeyPatch,
    name: str,
    kind: str,
) -> None:
    from metrics_book.skills import install

    root = bundled_repository.root
    if kind == "project":
        root = root / "project"
        testkit.project(root, "project", code_owner="@your-github-handle")
        Repository(root)
        (root / "skills.lock.yml").write_text(
            (bundled_repository.root / "skills.lock.yml").read_text()
        )
    else:
        shutil.copytree(ASSETS / "standards", root / "docs/standards")
    assets = root / "bundle"
    shutil.copytree(ASSETS / "skills", assets / "skills")
    shutil.copytree(assets / "skills/root" / name, assets / "skills/semantic" / name)
    monkeypatch.setattr(install, "ASSETS", assets)
    monkeypatch.chdir(root)
    assert sync()[0] == 0
    nested = root / (
        "semantic" if kind == "project" else "templates/ecommerce/semantic"
    )
    for base in (root, nested):
        for mirror in (".claude", ".agents"):
            path = base / mirror / "skills" / name / "SKILL.md"
            links = re.findall(r"\]\(([^)#]+)(?:#[^)]*)?\)", path.read_text())
            assert links
            for link in links:
                url = urlsplit(link)
                if url.scheme:
                    assert url.scheme == "https" and url.netloc == "metricsbook.io"
                    assert url.path.startswith("/docs/")
                    page = (
                        repo_root
                        / "apps/docs/src/content/docs"
                        / url.path[6:].strip("/")
                    )
                    assert any(
                        page.with_suffix(ext).is_file() for ext in (".md", ".mdx")
                    )
                else:
                    assert (path.parent / link).is_file(), (path, link)


def test_every_bundled_skill_has_a_valid_matching_name() -> None:
    paths = list((ASSETS / "skills").glob("*/*/SKILL.md"))
    assert paths
    for path in paths:
        name = yaml.safe_load(path.read_text().split("---")[1])["name"]
        assert re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", name), name
        assert name == path.parent.name


@pytest.mark.parametrize("area", ["root", "semantic"])
@pytest.mark.parametrize("marked", [True, False])
def test_dropped_bundled_skill_is_removed_only_when_marked(
    bundled_repository: Repository,
    monkeypatch: pytest.MonkeyPatch,
    area: str,
    marked: bool,
) -> None:
    root = bundled_repository.root
    base = Path(".") if area == "root" else Path("templates/ecommerce/semantic")
    directories = [
        base / folder / "skills/dropped-skill" for folder in (".claude", ".agents")
    ]
    from metrics_book.skills import install

    assets = root / "bundle"
    skill = assets / "skills" / area / "dropped-skill"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("old instructions\n")
    monkeypatch.setattr(install, "ASSETS", assets)
    assert sync()[0] == 0
    shutil.rmtree(skill)
    if not marked:
        for directory in directories:
            (root / directory / ".metrics_book_skill").unlink()
    code, document = sync("--dry-run")
    assert code == 0, document
    for directory in directories:
        assert (root / directory).is_dir()
        assert (str(directory) in document["removed"]) is marked
    code, document = sync()
    assert code == 0, document
    for directory in directories:
        assert (root / directory).exists() is not marked
        assert (str(directory) in document["changed"]) is marked


def test_bundled_area_skills_use_the_shared_core_and_project_mapping(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.skills import install
    from metrics_book.skills.areas import AREAS, area_path

    for area in AREAS:
        folder = tmp_path / "skills" / area / f"review_{area}"
        folder.mkdir(parents=True)
        (folder / "SKILL.md").write_text("area skill\n")
    monkeypatch.setattr(install, "ASSETS", tmp_path)
    for kind in ("core", "project"):
        placements = install.bundled_placements(kind)
        assert len(placements) == len(AREAS)
        for each in placements:
            area = area_path(each.skill.area, kind)
            expected = (
                ()
                if area is None
                else tuple(
                    area / folder / each.skill.name for folder in install.SKILL_FOLDERS
                )
            )
            assert each.directories == expected
