import json
import re
import shlex
import shutil
from itertools import pairwise
from pathlib import Path
from urllib.parse import urlsplit

import pytest
import testkit
import yaml
from typer.testing import CliRunner

from metrics_book.assets import ASSETS
from metrics_book.cli import app
from metrics_book.conventions import GENERATED
from metrics_book.skills.areas import RepoKind
from metrics_book.skills.install import bundled_placements, install
from metrics_book.skills.lock import load_lock
from metrics_book.skills.upstream import GitHubUpstream

SKILLS = {
    "pipelines/add-source": {"naming", "pipelines", "python"},
    "transform/model": {"naming", "modeling", "sql"},
    "semantic/define-metric": {"naming", "modeling"},
    "semantic/build-report": {"naming", "typescript"},
    "access/manage-access": {"naming"},
}
TEMPLATE_EXAMPLES = set(SKILLS) - {"access/manage-access"}
LINK = re.compile(r"\]\(([^)#]+)(?:#[^)]*)?\)")
INLINE = re.compile(r"(?<!`)`([^`\n]+)`(?!`)")


@pytest.mark.parametrize("skill", SKILLS)
def test_area_skill_has_discoverable_metadata_and_stays_short(skill: str) -> None:
    path = ASSETS / "skills" / skill / "SKILL.md"
    text = path.read_text()
    metadata = yaml.safe_load(text.split("---")[1])
    assert metadata["name"] == path.parent.name
    assert isinstance(metadata["description"], str) and metadata["description"].strip()
    assert len(text.splitlines()) < 120


@pytest.mark.parametrize("skill", SKILLS)
def test_area_skill_names_the_project_agents_file(skill: str) -> None:
    text = (ASSETS / "skills" / skill / "SKILL.md").read_text()
    assert "Read the project's AGENTS.md" in text
    assert "the area's AGENTS.md" not in text


def test_bundled_skills_do_not_link_to_private_github_files() -> None:
    paths = sorted((ASSETS / "skills").glob("*/*/SKILL.md"))
    assert paths
    for path in paths:
        assert "github.com" not in path.read_text(), path


@pytest.mark.parametrize("skill", SKILLS)
def test_area_skill_commands_and_third_party_helpers_exist(
    repo_root: Path, skill: str
) -> None:
    text = (ASSETS / "skills" / skill / "SKILL.md").read_text()
    snippets = INLINE.findall(text)
    commands = [shlex.split(value)[1:] for value in snippets if value.startswith("mb ")]
    assert ["check"] in commands
    result = CliRunner().invoke(app, ["--help", "--json"])
    assert result.exit_code == 0, result.output
    reference = json.loads(result.stdout)["commands"]
    for words in commands:
        matches = [
            command
            for command in reference
            if words[: len(command["name"].split())] == command["name"].split()
        ]
        assert matches, words
        command = max(matches, key=lambda item: len(item["name"]))
        options = {name for option in command["options"] for name in option["names"]}
        assert {word for word in words if word.startswith("--")} <= options
        help_result = CliRunner().invoke(
            app, [*command["name"].split(), "--help", "--json"]
        )
        assert help_result.exit_code == 0, help_result.output
    helpers = {
        item.name
        for source in load_lock(repo_root).sources
        for item in source.skills
        if item.area == skill.split("/")[0]
    }
    assert helpers.intersection(snippets), "Route tool-specific work to a pinned skill"
    # A skill named in the text is a pinned helper or one of our root skills.
    own = {path.name for path in (ASSETS / "skills/root").iterdir() if path.is_dir()}
    assert {
        value for value in snippets if re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)+", value)
    } <= helpers | own


@pytest.mark.parametrize("skill", SKILLS)
@pytest.mark.parametrize("kind", ["core", "project"])
def test_area_skill_links_and_file_references_survive_installation(
    tmp_path: Path, repo_root: Path, skill: str, kind: RepoKind
) -> None:
    root = tmp_path / kind
    if kind == "project":
        testkit.project(root, "project", code_owner="@your-github-handle")
        result = CliRunner().invoke(
            app,
            ["templates", "install", "ecommerce", "--project", str(root), "--json"],
        )
        assert result.exit_code == 0, result.output
    else:
        (root / "stack").mkdir(parents=True)
        (root / "stack/compose.yml").touch()
        shutil.copytree(ASSETS / "standards", root / "docs/standards")
        shutil.copytree(repo_root / "templates/ecommerce", root / "templates/ecommerce")
    placements = [item for item in bundled_placements(kind) if item.skill.path == skill]
    assert len(placements) == 1
    install(placements, root, GitHubUpstream())
    for directory in placements[0].directories:
        path = root / directory / "SKILL.md"
        text = path.read_text()
        standards = set()
        examples = []
        # A link inside code marks shows how to write one: it points at no file.
        for link in LINK.findall(INLINE.sub("", text)):
            url = urlsplit(link)
            if link.startswith("/catalog/metrics/"):
                # An example's link opens in the app: the template has the metric.
                dataset, metric = link.removeprefix("/catalog/metrics/").split("/")
                datasets = repo_root / "templates/ecommerce/semantic/datasets"
                source = (datasets / f"{dataset}.dataset.aml").read_text()
                assert re.search(rf"^\s*metric {re.escape(metric)}\b", source, re.M), (
                    link
                )
                continue
            if url.netloc == "metricsbook.io":
                assert url.path.startswith("/docs/"), link
                page = (
                    repo_root / "apps/docs/src/content/docs" / url.path[6:].strip("/")
                )
                target = page.with_suffix(".md")
                if not target.exists():
                    target = page.with_suffix(".mdx")
            elif url.netloc == "amql.org":
                assert link in {
                    "https://amql.org/docs/reference/aml",
                    "https://amql.org/docs/reference/aql",
                }, link
                continue
            else:
                assert not url.scheme and not url.netloc, link
                target = path.parent / link
                link_parts = Path(link).parts
                if (
                    kind == "core"
                    and skill in TEMPLATE_EXAMPLES
                    and ("templates", "ecommerce") in pairwise(link_parts)
                ):
                    project_path = Path(skill.split("/")[0])
                    project_path /= Path(
                        *(part for part in link_parts if part not in {"..", "."})
                    )
                    target = repo_root / "examples/ecommerce" / project_path
                else:
                    standards.add(target.stem)
                target = target.resolve()
                assert target.is_file(), (path, link)
                if (
                    url.netloc != "metricsbook.io"
                    and target.stem not in SKILLS[skill]
                    and skill in TEMPLATE_EXAMPLES
                ):
                    examples.append(target)
        assert SKILLS[skill] <= standards
        if skill in TEMPLATE_EXAMPLES:
            assert examples, "Point to installed e-commerce files"
            assert "in a project with the ecommerce template installed" in text
        else:
            assert not examples
        for value in INLINE.findall(text):
            if value == GENERATED:
                # mb writes it from conventions.yml; the skill reads it if it exists.
                assert "exists" in text
                continue
            if " " not in value and re.search(r"\.(md|ya?ml|html|py|sql)/?$", value):
                assert any(
                    (base / value).is_file()
                    for base in (
                        root,
                        repo_root,
                        repo_root / "examples/ecommerce",
                        *(example.parent for example in examples),
                    )
                ), (path, value)
