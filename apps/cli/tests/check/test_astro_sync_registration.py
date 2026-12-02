"""The astro_sync check: Astro's generated types exist before tsc and eslint read them.

On a fresh checkout apps/docs has no `.astro/types.d.ts`, and `tsc apps/docs`
and eslint failed until site_pages' build happened to write it, after them.
"""

import subprocess
from pathlib import Path

import pytest

from metrics_book.checks.astro_types import ASTRO_TYPES, NAME, PACKAGES, SYNCS
from metrics_book.checks.registry import (
    Invocation,
    checks_for,
    invocations,
    with_soft_dependencies,
)

ROOT = Path(__file__).resolve().parents[4]


def plan(paths: list[str], *, all: bool = False) -> dict[str, Invocation]:
    files = [Path(p) for p in paths]
    planned = [
        invocation
        for check in checks_for(files, all=all)
        for invocation in invocations(check, files)
    ]
    return {each.name: each for each in with_soft_dependencies(planned)}


def test_every_astro_package_has_a_sync(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(ROOT)
    configs = {path.parent for path in Path("apps").glob("*/astro.config.mjs")}
    assert configs == set(PACKAGES)


@pytest.mark.parametrize(
    ("path", "package"),
    [
        ("apps/docs/src/lib/docs-pages.ts", "apps/docs"),
        ("apps/docs/tsconfig.json", "apps/docs"),
        ("apps/site/src/links.ts", "apps/site"),
    ],
)
def test_tsc_and_eslint_wait_for_the_package_sync(
    path: str, package: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(ROOT)
    planned = plan([path])
    sync = f"{NAME} {package}"
    assert planned[sync].argv == ("pnpm", "--dir", package, "exec", "astro", "sync")
    assert sync in planned[f"tsc {package}"].after
    if path.endswith(".ts"):
        assert sync in planned["eslint"].after


def test_other_packages_neither_plan_it_nor_wait(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.chdir(ROOT)
    planned = plan(["apps/api/src/app.ts", "apps/web/src/main.tsx"])
    assert not SYNCS & planned.keys()
    assert planned["tsc apps/api"].after == frozenset()
    assert planned["eslint"].after == frozenset()


def test_a_full_run_syncs_every_package_first(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.chdir(ROOT)
    tracked = subprocess.run(
        ("git", "ls-files"), capture_output=True, text=True, check=True
    ).stdout.split()
    planned = plan(tracked, all=True)
    for package in PACKAGES:
        assert planned[f"tsc {package.as_posix()}"].after >= SYNCS
    assert planned["eslint"].after >= SYNCS


def test_it_never_writes_the_types_beside_the_site_build(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.chdir(ROOT)
    planned = plan(["apps/docs/src/lib/docs-pages.ts", "apps/site/src/links.ts"])
    for name in [*SYNCS, "site_pages"]:
        assert ASTRO_TYPES in planned[name].resources


def test_a_project_never_plans_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "package.json").write_text("{}")
    (tmp_path / "apps/web/src").mkdir(parents=True)
    (tmp_path / "apps/web/package.json").write_text("{}")
    monkeypatch.chdir(tmp_path)
    assert not SYNCS & plan(["apps/web/src/main.ts"]).keys()
