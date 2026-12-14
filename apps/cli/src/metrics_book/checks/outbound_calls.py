"""Scan the api and the charts package for network calls outside the approved set.

apps/api/src/http/outbound-calls_security_test.ts reads every source file of
both, so a change to any of them can fail it. The light set runs the test beside
a changed file and, for apps/api, the unit project, which holds no security
test: it never ran this one. The scan starts no service and takes seconds, so
it is a check of its own, planned for every file it reads. The full run still
runs it in its vitest shard too.
"""

from pathlib import Path

from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words

API = Path("apps/api")
CONFIG = API / "vitest.outbound.config.ts"
INPUTS = (
    API / "src",
    Path("packages/charts/src"),
    # The approved exceptions and the rule whose exclusions the test compares.
    Path(".semgrep-exceptions.yml"),
    Path(".semgrep/rules/no_fetch_outside_guarded_fetcher.yml"),
    CONFIG,
    Path("apps/cli/src/metrics_book/checks/outbound_calls.py"),
)


def is_scanned(path: Path) -> bool:
    return (
        not Path("stack.yml").exists()
        and CONFIG.is_file()
        and any(path.is_relative_to(each) for each in INPUTS)
    )


register(
    Check(
        "outbound_calls",
        "api",
        words(f"pnpm --dir {API} exec vitest run --config {CONFIG.name}"),
        is_scanned,
    )
)
