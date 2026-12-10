"""Check the docs' order and the copies for agents, after the site build.

The sidebar follows docs.secoda.co: get started by role, then best practices,
the workspace, users and access, integrations, one page per feature A to Z,
deploying, the reference, FAQs, security and the project. Every docs page is
in it, and every page keeps the URL it had before that order. /docs/llms.txt
lists every page once, in sidebar order, and each page has a Markdown copy at
its address with .md on the end. Each feature page links its metricsbook.io
page and a docs page, and both exist.
"""

import re
from pathlib import Path

SITE = Path(__file__).parents[2]
DIST = SITE / "dist"
DOCS = DIST / "docs"
CONTENT = SITE.parent / "docs/src/content/docs"
GROUPS = [
    "Get started",
    # The app's guides for readers, right after the role pages
    # (docs/specs/2026-12-02-in-app-help.md, A1).
    "Using Metrics Book",
    "Concepts",
    "Best practices",
    "Workspace",
    "Users and access",
    "Integrations",
    "Features",
    "Deploy",
    "Reference",
    "FAQs",
    "Security and policies",
    "About",
]
# "Using Metrics Book" holds the app's Guides sections as sub groups
# (docs/specs/2026-12-02-in-app-help.md, R1), which the sidebar renders too.
USE_SECTIONS = [
    "Get started",
    "Metrics Book",
    "Read the numbers",
    "Plan ahead",
    "Keep track",
]
# The pages on main before the Secoda order: installed skills, DEPLOY.md and
# the tests link them, so none may move.
KEPT = {
    "changelog",
    "concepts/built-for-agents",
    "concepts/core-and-projects",
    "concepts/how-it-grows",
    "concepts/how-it-works",
    "concepts/metrics",
    "concepts/report-interactions",
    "concepts/security",
    "cost",
    "deploy",
    "deploy/dokploy-coolify",
    "deploy/kubernetes",
    "deploy/railway",
    "deploy/vm",
    "deploy/warehouses",
    "guides/access-policies",
    "guides/appearance",
    "guides/catalog",
    "guides/connecting-mcp",
    "guides/conventions",
    "guides/notifications",
    "guides/one-vm",
    "guides/operating",
    "guides/pages",
    "guides/service-accounts",
    "guides/templates",
    "guides/upgrading",
    "guides/workspace-settings",
    "index",
    "project/built-on-open-source",
    "project/contributing",
    "project/open-source",
    "quickstart",
    "reference/api-and-mcp",
    "reference/api/refusal-codes",
    "reference/cli/commands",
    "reference/cli/help-topics",
    "reference/cli/output",
    "reference/cli/refusal-codes",
    "reference/cli/sync",
    "reference/standards",
    "reference/warehouse-settings",
    "security",
    "why",
}


def page_ids() -> set[str]:
    ids = set()
    for path in CONTENT.rglob("*.md*"):
        rel = path.relative_to(CONTENT).with_suffix("").as_posix()
        ids.add(rel.removesuffix("/index") if rel != "index" else rel)
    return ids


def built_groups() -> list[str]:
    """The sidebar's group labels, as the docs' front page renders them."""
    html = (DOCS / "index.html").read_text()
    pattern = r'<span class="group-label[^"]*"><span class="large[^"]*">([^<]+)'
    return re.findall(pattern, html)


def llms_groups() -> list[tuple[str, list[str]]]:
    """Each group in /docs/llms.txt with its pages' ids, in order."""
    index = (DOCS / "llms.txt").read_text()
    groups = []
    for block in index.split("\n## ")[1:]:
        label, _, links = block.partition("\n")
        pattern = r"\]\((?:https://metricsbook\.io)?/docs/([^)]+)\.md\)"
        groups.append((label, re.findall(pattern, links)))
    return groups


def sidebar_ids() -> list[str]:
    return [page for _, ids in llms_groups() for page in ids]


def test_the_sidebar_follows_secodas_order() -> None:
    use = GROUPS.index("Using Metrics Book") + 1
    assert built_groups() == GROUPS[:use] + USE_SECTIONS + GROUPS[use:]
    assert [label for label, _ in llms_groups()] == GROUPS
    features = dict(llms_groups())["Features"]
    assert features == sorted(features)
    assert len(features) == 14


def test_the_built_sidebar_lists_the_pages_in_llms_txt_order() -> None:
    html = (DOCS / "index.html").read_text()
    nav = html.split('id="starlight__sidebar"', 1)[1].split("</nav>", 1)[0]
    shown = [
        link.rstrip("/") or "index" for link in re.findall(r'href="/docs/([^"]*)"', nav)
    ]
    assert shown == sidebar_ids()


def test_every_page_is_in_the_sidebar_once() -> None:
    ids = sidebar_ids()
    assert len(ids) == len(set(ids))
    assert set(ids) == page_ids()


def test_no_page_moved() -> None:
    assert page_ids() >= KEPT


def test_llms_txt_opens_with_the_project_and_the_full_copy() -> None:
    index = (DOCS / "llms.txt").read_text()
    assert index.startswith("# Metrics Book\n\n> ")
    assert "https://metricsbook.io/docs/llms-full.txt" in index


def source(page: str) -> Path:
    """The docs page's own file: page.md, page.mdx or page/index.md."""
    for candidate in (f"{page}.md", f"{page}.mdx", f"{page}/index.md"):
        if (CONTENT / candidate).exists():
            return CONTENT / candidate
    raise AssertionError(f"no source for {page}")


def test_every_page_has_a_markdown_copy() -> None:
    for page in page_ids():
        copy = DOCS / f"{page}.md"
        assert copy.exists(), page
        text = copy.read_text()
        [title] = re.findall(r"^title: (.+)$", source(page).read_text(), re.M)[:1]
        assert text.startswith(f"# {title.strip().strip(chr(34))}\n"), page
        # No MDX import or component survives into a copy. A code example may
        # import, such as a TypeScript one: fenced blocks are left out.
        prose = re.sub(r"^```.*?^```", "", text, flags=re.M | re.S)
        assert not re.search(r"^import |^<[A-Z]", prose, re.M), page


def test_llms_full_holds_every_page() -> None:
    full = (DOCS / "llms-full.txt").read_text()
    for page in sidebar_ids():
        copy = (DOCS / f"{page}.md").read_text()
        assert copy in full, page


def test_every_feature_page_links_its_site_page_and_a_docs_page() -> None:
    for page in (CONTENT / "features").glob("*.md"):
        text = page.read_text()
        site = re.findall(r"\(https://metricsbook\.io(/[^)#]*)(?:#([^)]+))?\)", text)
        assert site, page
        for path, anchor in site:
            built = DIST / path.lstrip("/") / "index.html"
            assert built.exists(), (page, path)
            if anchor:
                assert f'id="{anchor}"' in built.read_text(), (page, anchor)
        assert re.search(r"\]\(/docs/[^)]+\)", text), page
