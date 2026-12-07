import json
import re
import shlex
import shutil
from importlib import resources
from pathlib import Path
from urllib.parse import urlsplit

import jsonschema
import pytest
import testkit
import yaml
from typer.testing import CliRunner

from metrics_book.assets import ASSETS
from metrics_book.cli import app
from metrics_book.skills.areas import RepoKind
from metrics_book.skills.install import bundled_placements, install
from metrics_book.skills.upstream import GitHubUpstream

NAMES = {"build-from-outcome", "design-with-the-kit", "operate"}
GUIDE = Path("apps/docs/src/content/docs/guides/operating.md")


@pytest.mark.parametrize("name", sorted(NAMES))
@pytest.mark.parametrize("kind", ["core", "project"])
def test_root_skills_install_with_metadata_and_resolvable_links(
    tmp_path: Path, repo_root: Path, name: str, kind: RepoKind
) -> None:
    root = tmp_path / kind
    if kind == "project":
        testkit.project(root, "project", code_owner="@your-github-handle")
    else:
        shutil.copytree(ASSETS / "standards", root / "docs/standards")
    placements = [
        item for item in bundled_placements(kind) if item.skill.path == f"root/{name}"
    ]
    assert len(placements) == 1
    assert placements[0].pin
    assert placements[0].directories == tuple(
        Path(folder) / "skills" / name for folder in (".claude", ".agents")
    )
    install(placements, root, GitHubUpstream())
    mirrors = [root / directory / "SKILL.md" for directory in placements[0].directories]
    assert mirrors[0].read_bytes() == mirrors[1].read_bytes()
    for path in mirrors:
        text = path.read_text()
        metadata = yaml.safe_load(text.split("---")[1])
        assert metadata["name"] == name
        assert metadata["description"].strip()
        assert len(text.splitlines()) < 120
        links = re.findall(r"\]\(([^)#]+)(?:#[^)]*)?\)", text)
        assert links
        for link in links:
            url = urlsplit(link)
            if url.scheme:
                assert url.scheme == "https" and url.netloc == "metricsbook.io"
                assert url.path.startswith("/docs/")
                page = (
                    repo_root / "apps/docs/src/content/docs" / url.path[6:].strip("/")
                )
                assert any(page.with_suffix(ext).is_file() for ext in (".md", ".mdx"))
            else:
                assert (path.parent / link).is_file(), (path, link)


@pytest.mark.parametrize("document", [*sorted(NAMES), "operating"])
def test_root_skill_and_operating_examples_use_shipped_commands(
    repo_root: Path, document: str
) -> None:
    path = (
        repo_root / GUIDE
        if document == "operating"
        else ASSETS / "skills/root" / document / "SKILL.md"
    )
    text = path.read_text()
    snippets = re.findall(r"(?<!`)`(mb [^`\n]+)`(?!`)", text)
    snippets += re.findall(r"^mb .+$", text, re.MULTILINE)
    assert snippets
    result = CliRunner().invoke(app, ["--help", "--json"])
    assert result.exit_code == 0, result.output
    reference = json.loads(result.stdout)["commands"]
    for snippet in snippets:
        words = shlex.split(snippet)[1:]
        matches = [
            item
            for item in reference
            if words[: len(item["name"].split())] == item["name"].split()
        ]
        if any(item["name"].split()[: len(words)] == words for item in reference):
            continue
        assert matches, snippet
        command = max(matches, key=lambda item: len(item["name"]))
        options = {name for option in command["options"] for name in option["names"]}
        assert {word for word in words if word.startswith("--")} <= options, snippet
        option_definitions = {
            name: option for option in command["options"] for name in option["names"]
        }
        help_result = CliRunner().invoke(
            app, [*command["name"].split(), "--help", "--json"]
        )
        assert help_result.exit_code == 0, help_result.output
        help_lines = help_result.stdout.splitlines()
        for index, word in enumerate(words):
            if (
                not word.startswith("--")
                or option_definitions[word.partition("=")[0]]["flag"]
            ):
                continue
            option_name, separator, inline_value = word.partition("=")
            option_line = next(
                (
                    line
                    for line in help_lines
                    if re.match(
                        rf"\s*│\s*(?:\*\s+)?{re.escape(option_name)}(?:\s|,)",
                        line,
                    )
                ),
                None,
            )
            assert option_line, (snippet, option_name, help_result.stdout)
            metavar = re.search(r"<([^<>]+)>", option_line)
            if metavar is None or "|" not in metavar.group(1):
                continue
            value = inline_value if separator else words[index + 1]
            assert value in metavar.group(1).split("|"), (
                snippet,
                option_name,
                value,
                metavar.group(1),
            )


def test_operating_skills_and_guide_do_not_name_internal_phases(
    repo_root: Path,
) -> None:
    paths = sorted(path for path in (ASSETS / "skills").rglob("*") if path.is_file())
    paths.append(repo_root / GUIDE)
    assert not [path for path in paths if re.search(r"\bPhase \d+\b", path.read_text())]


def test_operating_budget_example_validates_against_the_project_format(
    repo_root: Path,
) -> None:
    examples = re.findall(
        r"```yaml\n(.*?)```", (repo_root / GUIDE).read_text(), re.DOTALL
    )
    assert len(examples) == 1
    schema = json.loads(
        (resources.files("metrics_book") / "schemas/budgets.schema.json").read_text()
    )
    jsonschema.Draft202012Validator(schema).validate(yaml.safe_load(examples[0]))
