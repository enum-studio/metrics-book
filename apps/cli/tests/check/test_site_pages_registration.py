"""The site_pages check: which changes plan it, and what it runs."""

from pathlib import Path

import pytest

from metrics_book.checks.light import select_tests
from metrics_book.checks.registry import checks_for, invocations
from metrics_book.checks.site_pages import DOCS_DIST, STEPS

ROOT = Path(__file__).resolve().parents[4]


def planned(paths: list[str], *, all: bool = False) -> set[str]:
    return {check.name for check in checks_for([Path(p) for p in paths], all=all)}


@pytest.mark.parametrize(
    "path",
    [
        "apps/site/src/components/SiteHeader.astro",
        "apps/site/src/links.ts",
        "apps/site/src/pages/test_docs_markup.py",
        "apps/docs/src/unlink-repository.mjs",
        "apps/docs/src/content/docs/index.mdx",
        "packages/tokens/tokens.css",
        "README.md",
        "docs/assets/readme/hero-light.png",
        "docs/decisions/warehouses.md",
        "apps/cli/pyproject.toml",
        "stack/runner/pyproject.toml",
        "apps/cli/src/metrics_book/project/sync_adapters.py",
    ],
)
def test_a_change_to_the_site_docs_or_tokens_plans_the_check(
    path: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(ROOT)
    assert "site_pages" in planned([path])


@pytest.mark.parametrize(
    "path", ["apps/web/src/main.tsx", "apps/api/src/app.ts", "docs/decisions/auth.md"]
)
def test_other_changes_leave_it_out(path: str, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(ROOT)
    assert "site_pages" not in planned([path])


def test_the_changelog_page_alone_leaves_it_out_but_every_other_page_and_all_keep_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.chdir(ROOT)
    changelog = "apps/docs/src/content/docs/changelog.md"
    assert "site_pages" not in planned([changelog])
    assert "site_pages" in planned([changelog, "apps/docs/src/content/docs/faq.md"])
    assert "site_pages" in planned([changelog, "apps/docs/astro.config.mjs"])
    # --all and the release gate pass every file, the other docs pages with it.
    every = [changelog, "apps/docs/src/content/docs/index.mdx"]
    assert "site_pages" in planned(every, all=True)


def test_a_project_never_plans_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "apps/site/src").mkdir(parents=True)
    (tmp_path / "apps/site/package.json").write_text("{}")
    monkeypatch.chdir(tmp_path)
    assert "site_pages" not in planned(["apps/site/src/links.ts"])


def test_it_builds_before_the_tests_read_dist(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.chdir(ROOT)
    [check] = [
        each
        for each in checks_for([Path("apps/site/src/links.ts")], all=False)
        if each.name == "site_pages"
    ]
    [invocation] = invocations(check, [Path("apps/site/src/links.ts")])
    assert invocation.argv[-2:] == ("-m", "metrics_book.checks.site_pages")
    assert [step[:3] for step in STEPS] == [
        ("pnpm", "--filter", "@metrics-book/site"),
        ("uv", "run", "--frozen"),
    ]
    assert STEPS[0][-1] == "build" and STEPS[1][-1] == "apps/site"
    # The tests sit under src/, so the light selection never runs them itself.
    selected = select_tests([Path("apps/site/src/pages/test_docs_markup.py")])
    assert not any(each.path.is_relative_to("apps/site") for each in selected)


def test_a_change_to_the_check_itself_plans_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.chdir(ROOT)
    assert "site_pages" in planned(["apps/cli/src/metrics_book/checks/site_pages.py"])


def test_it_never_builds_the_docs_beside_the_api_suite(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # docs_security_test.ts in apps/api builds apps/docs/dist as well.
    monkeypatch.chdir(ROOT)
    paths = [Path("apps/site/src/links.ts"), Path("apps/api/src/app.ts")]
    held = {
        invocation.name: invocation.resources
        for check in checks_for(paths, all=False)
        if check.name in {"site_pages", "vitest"}
        for invocation in invocations(check, paths)
    }
    assert DOCS_DIST in held["site_pages"]
    # Only the shard that runs docs_security_test.ts (src/http) builds them.
    assert {name for name, resources in held.items() if DOCS_DIST in resources} == {
        "site_pages",
        "vitest apps/api: routes",
    }
