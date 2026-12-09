"""Hold the Build item pages to the code they quote, after the site build.

Each page under /build/ shows files and command output from a real project
made by mb init on this core. So every quote here is checked against where
it comes from: stack.yml against `stack_yml`, the managed AGENTS.md block,
CODEOWNERS and the standards against the files mb init copies, each refusal
and finding against the code that writes it, the skills against the bundled
skills and skills.lock.yml, and each check name against the check registry.
"""

import html
import re
from pathlib import Path

import pytest

from metrics_book.init import stack_yml

ROOT = Path(__file__).parents[4]
DIST = ROOT / "apps/site/dist"
CLI = ROOT / "apps/cli/src/metrics_book"
ASSETS = CLI / "assets"
ITEMS = {
    "project-format": "Project format",
    "standards": "Standards",
    "templates": "Templates and skills",
    "checks": "Checks",
    "review": "Branches and review",
}


def page(slug: str) -> str:
    return (DIST / "build" / slug / "index.html").read_text()


def text(markup: str) -> str:
    """The page's words as a reader sees them, one space between."""
    words = re.sub(r"<[^>]+>", "", markup)
    return re.sub(r"\s+", " ", html.unescape(words))


def blocks(slug: str) -> list[str]:
    """Every <pre> on the page, as plain text with its own line breaks."""
    found = re.findall(r"<pre\b[^>]*>(.*?)</pre>", page(slug), flags=re.S)
    return [html.unescape(re.sub(r"<[^>]+>", "", b)) for b in found]


def name_list(slug: str, label: str) -> list[tuple[str, str]]:
    """The rows of one NameList on the page: each name and what it is for."""
    markup = page(slug).split(f'aria-label="{label}"')[1].split("</ul>")[0]
    rows = re.findall(r"<code[^>]*>(.*?)</code>\s*<span[^>]*>(.*?)</span>", markup)
    plain = [(re.sub(r"<[^>]+>", "", name), what) for name, what in rows]
    return [(html.unescape(name), html.unescape(what)) for name, what in plain]


def source(*paths: str) -> str:
    return "".join((CLI / p).read_text() for p in paths)


def flat(value: str) -> str:
    return re.sub(r"\s+", " ", value)


@pytest.mark.parametrize("slug", ITEMS)
def test_each_item_page_has_its_hero_quickstart_and_docs_link(slug: str) -> None:
    markup = page(slug)
    hero = markup.split('<section class="hero"')[1].split("</section>")[0]
    assert '<p class="eyebrow"' in hero
    assert ITEMS[slug] in text(hero)
    assert 'href="/docs/quickstart/"' in hero
    assert re.search(r'class="text-link[^"]*" href="/docs/[^"]+"', hero)


def test_the_overview_and_the_header_link_every_item_page() -> None:
    overview = (DIST / "build/index.html").read_text()
    rows = re.findall(r'data-item="([^"]+)"', overview)
    assert rows == [f"/build/{slug}/" for slug in ITEMS]
    header = re.search(r"<header\b.*?</header>", overview, flags=re.S)
    assert header
    for slug in ITEMS:
        assert f'href="/build/{slug}/"' in header.group(0)


def test_project_format_quotes_the_stack_mb_init_writes() -> None:
    [stack] = [b for b in blocks("project-format") if b.startswith("# This project")]
    assert stack.strip() == stack_yml("acme", "0.1.0").strip()


def test_project_format_quotes_the_managed_block_and_lock() -> None:
    managed_block = (ASSETS / "project/agents_managed_block.md").read_text()
    [block] = [b for b in blocks("project-format") if "metrics-book:begin" in b]
    for line in block.splitlines():
        if line.strip() and line.strip() != "…":
            assert flat(line.strip()) in flat(managed_block), line
    lock = source("init/managed_lock.py")
    assert flat("mb upgrade reads this to tell a generated file") in flat(lock)


def test_standards_lists_the_standards_mb_init_copies() -> None:
    shipped = {p.name for p in (ASSETS / "standards").glob("*.md")}
    shown = {
        name
        for name, _ in name_list(
            "standards", "The seven standards, in .metrics_book/standards/"
        )
    }
    assert shown == shipped


def test_standards_quotes_real_rules_and_refusals() -> None:
    words = text(page("standards"))
    conventions = source("conventions/load.py")
    assert "An integer from" in conventions and "An integer from 60 to 200." in words
    rules = source("semantic_rules/rules.py")
    assert "but a period comparison is not " in rules
    assert "compare periods in the query" in rules
    guide = (ROOT / "apps/docs/src/content/docs/guides/conventions.md").read_text()
    shown = name_list("standards", "Naming rules the checks apply")
    assert shown
    for rule, _ in shown:
        assert f"`{rule}`" in guide, rule
    assert "conventions.invalid" in words


def test_templates_lists_real_skills_and_pins() -> None:
    bundled = {p.parent.name for p in (ASSETS / "skills").glob("*/*/SKILL.md")}
    skills = {name for name, _ in name_list("templates", "Skills that come with mb")}
    assert skills and skills <= bundled
    lock = (ROOT / "skills.lock.yml").read_text()
    for sha in re.findall(r"sha: ([0-9a-f]{40})", "\n".join(blocks("templates"))):
        assert f"sha: {sha}" in lock
    assert flat("each file copied from a") in flat(source("templates/lock.py"))


def test_checks_names_only_real_checks() -> None:
    registry = "".join(p.read_text() for p in (CLI / "checks").glob("*.py"))
    areas = name_list(
        "checks", "The 18 checks, by area, as mb check --dry-run --json plans them"
    )
    listed = [name for _, names in areas for name in names.split(", ")]
    assert len(listed) == 18
    for name in listed:
        assert f'"{name}"' in registry, name
    assert "needs an importance: tag unless" in source("semantic_rules/rules.py")


def test_review_quotes_codeowners_workflow_and_refusal() -> None:
    owners = (ASSETS / "project/codeowners").read_text()
    owners = owners.replace("{{owner}}", "@acme/data")
    [shown] = [b for b in blocks("review") if b.startswith("# Name the people")]
    for line in shown.splitlines():
        if line.strip() != "…":
            assert line in owners, line
    managed_block = flat((ASSETS / "project/agents_managed_block.md").read_text())
    [workflow] = [b for b in blocks("review") if b.startswith("1. A branch")]
    assert flat(workflow) in managed_block
    assert "The project has no configured review owner." in source("secrets/stored.py")
