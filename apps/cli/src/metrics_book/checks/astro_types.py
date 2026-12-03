"""Generate each Astro package's types before tsc and eslint read them.

apps/docs and apps/site include `.astro/types.d.ts`, which declares
`astro:content`. Astro writes it and git ignores it, so a fresh checkout has
none, and tsc and eslint then read every content entry as `any`. CI runs
`astro sync` before its lint; in `mb check` this check does, once per Astro
package whose files changed, and tsc and eslint wait for it when it is planned.
site_pages' build writes the same `.astro` folders, so the two hold them in
turn. A project made by mb init has no Astro package, so it never plans this.
"""

from pathlib import Path

from metrics_book.checks.files import (
    in_node_repository,
    is_node_package_input,
    package_of,
)
from metrics_book.checks.registry import Check, register

NAME = "astro_sync"
CONFIG = "astro.config.mjs"
# Both Astro packages' generated `.astro` folders, held by whatever writes them.
ASTRO_TYPES = "astro-types"


def is_astro_package(package: Path | None) -> bool:
    return package is not None and (package / CONFIG).is_file()


def is_astro_input(path: Path) -> bool:
    """A file tsc checks in an Astro package: what plans `tsc <package>`."""
    return is_node_package_input(path) and is_astro_package(
        package_of(path, "package.json")
    )


# The core's Astro packages. tsc and eslint wait for these names; a test holds
# the list to every astro.config.mjs in the repository.
PACKAGES = (Path("apps/docs"), Path("apps/site"))
SYNCS = frozenset(f"{NAME} {package.as_posix()}" for package in PACKAGES)


register(
    Check(
        NAME,
        "typescript",
        ("pnpm", "--dir", "{node_package}", "exec", "astro", "sync"),
        in_node_repository(is_astro_input),
        resources=frozenset({ASTRO_TYPES}),
    )
)
