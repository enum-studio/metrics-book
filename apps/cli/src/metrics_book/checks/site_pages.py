"""Build metricsbook.io and its public docs, then run apps/site's Python tests.

Those tests read the built pages in apps/site/dist/: every docs page wears the
site's header and footer, no page links the repository while
apps/site/src/links.ts says it is private, and the front, Build and Govern
pages say what the code does. They need the build first, and they sit under
apps/site/src/, which the light set's test selection skips, so this check is
the one route by which mb check runs them. It runs in the core only, when a
file of the site, the docs, the tokens they share or the README changes.
"""

import subprocess
import sys
from pathlib import Path

from metrics_book.checks.astro_types import ASTRO_TYPES
from metrics_book.checks.files import within
from metrics_book.checks.registry import Check, register

SOURCE_ROOT = Path(__file__).resolve().parents[5]
SITE = Path("apps/site")
# What the build reads, and what the tests read beside it: the README and its
# images (test_readme_sync.py), the warehouse decisions
# (test_warehouse_status.py), and the dlt pins and sync adapters
# (test_integrations.py), so a dlt bump or a first adapter reruns the page.
INPUTS = (
    SITE,
    Path("apps/docs"),
    Path("packages/tokens"),
    Path("README.md"),
    Path("docs/assets/readme"),
    Path("docs/decisions/warehouses.md"),
    Path("apps/cli/pyproject.toml"),
    Path("stack/runner/pyproject.toml"),
    Path("apps/cli/src/metrics_book/project/sync_adapters.py"),
    # This check itself: a change to what it runs reruns it.
    Path("apps/cli/src/metrics_book/checks/site_pages.py"),
)
# Every commit adds a line here, and no site test reads it as more than a page
# of prose, so a change to it alone leaves the build out. `mb check --all` and
# the release gate still build it.
CHANGELOG = Path("apps/docs/src/content/docs/changelog.md")
# apps/api's docs_security_test.ts builds the docs into apps/docs/dist too, so
# vitest apps/api and this check hold it in turn.
DOCS_DIST = "docs-dist"
# The site build builds the docs too and copies them to apps/site/dist/docs/.
STEPS = (
    ("pnpm", "--filter", "@metrics-book/site", "build"),
    ("uv", "run", "--frozen", "pytest", "-q", SITE.as_posix()),
)


def is_site_input(path: Path) -> bool:
    return (
        Path.cwd().resolve() == SOURCE_ROOT
        and not Path("stack.yml").exists()
        and (SOURCE_ROOT / SITE / "package.json").is_file()
        and path != CHANGELOG
        and within(path, INPUTS)
    )


def main() -> int:
    for step in STEPS:
        print("$", " ".join(step), flush=True)
        done = subprocess.run(step, stdin=subprocess.DEVNULL, check=False)
        if done.returncode != 0:
            return done.returncode
    return 0


register(
    Check(
        "site_pages",
        "site",
        (sys.executable, "-I", "-m", "metrics_book.checks.site_pages"),
        is_site_input,
        # Its build writes the .astro folders astro_sync writes.
        resources=frozenset({DOCS_DIST, ASTRO_TYPES}),
        # Astro writes its generated types while it builds; tsc reads them.
        after=frozenset({"tsc apps/site", "tsc apps/docs"}),
    )
)


if __name__ == "__main__":
    sys.exit(main())
