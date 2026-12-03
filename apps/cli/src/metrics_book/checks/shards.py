"""Area shards: a suite too long for one deadline runs as one check per area.

A sharded package's whole-package test run becomes one invocation per shard,
named `<check> <package>: <shard>`, such as `pytest apps/cli: check`. Each
shard has its own deadline, ledger entries and container admission
(architecture D13). A shard names the paths it runs, relative to the package:
pytest gets them as arguments, Vitest as file filters, a folder ending in `/`.
A Vitest shard can also name its project. A path inside another shard's
folder is that shard's carve-out: the folder's shard leaves it out. A pytest
path may be a pattern, such as `tests/sync_*_test.py`, which the plan expands
to the files it matches.

One shard of each package, and of each Vitest project, is the rest: it runs
the package, or the project, without the other shards' paths, so a test file
no shard names still runs there. Its own paths say what it is meant to hold;
`apps/cli/tests/checks/test_suite_shards.py` fails when a test file sits in
no shard's paths, or in two.

The light set runs selected tests per package, not per shard.
"""

from dataclasses import dataclass, replace
from pathlib import Path


@dataclass(frozen=True)
class Shard:
    name: str
    paths: tuple[str, ...]
    project: str | None = None
    rest: bool = False
    stack: bool = True
    """Whether its tests borrow the package's stacks and per-worker containers."""
    resources: frozenset[str] = frozenset()
    """What it holds alone while it runs, in place of the package's resources."""
    most_workers: int | None = None
    """The most workers it can use: 1 for a project that runs one file at a time."""


def shard_name(check: str, package: Path, shard: Shard) -> str:
    return f"{check} {package.as_posix()}: {shard.name}"


def base_name(name: str) -> str:
    """The suite of a check name: `pytest apps/cli: check` is `pytest apps/cli`."""
    return name.removeprefix("light ").split(": ", 1)[0]


def shard_argv(
    argv: tuple[str, ...],
    package: Path,
    shard: Shard,
    shards: tuple[Shard, ...],
) -> tuple[str, ...]:
    """argv, filled for the whole package, narrowed to one shard.

    A pytest run names the package last; a shard replaces it with its own
    paths, and the rest keeps it and ignores the other shards' paths. A Vitest
    run (`--dir {package}`) gets the project and the shard's paths as filters,
    or for the rest, the other shards' paths of the same project as excludes.
    """
    others = [
        path
        for each in shards
        if each is not shard and each.project == shard.project
        for path in each.paths
    ]
    # The rest leaves out every other shard's paths; a shard leaves out those
    # another shard claims inside its own, such as one file of its folder.
    left_out = [
        path
        for path in others
        if shard.rest or any(_inside(path, own) for own in shard.paths)
    ]
    if "vitest" in argv:
        project = ("--project", shard.project) if shard.project else ()
        excluded = tuple(
            part
            for path in left_out
            for part in ("--exclude", path + "**" if path.endswith("/") else path)
        )
        filters = () if shard.rest else shard.paths
        return (*argv, *project, *excluded, *filters)
    position = len(argv) - 1 - argv[::-1].index(package.as_posix())
    ignored = tuple(f"--ignore={(package / path).as_posix()}" for path in left_out)
    if shard.rest:
        return (*argv[:position], *ignored, *argv[position:])
    return (
        *argv[:position],
        *ignored,
        *((package / path).as_posix() for path in shard.paths),
        *argv[position + 1 :],
    )


def _inside(path: str, folder: str) -> bool:
    return path != folder and path.startswith(folder.rstrip("/") + "/")


def present(package: Path, shards: tuple[Shard, ...]) -> tuple[Shard, ...]:
    """The shards whose paths the checkout holds, each with only those paths.

    None when no shard but the rest has a path here, as in a project or a
    test's own repository: then the package runs whole, as one check.
    """
    kept = tuple(
        replace(each, paths=tuple(_existing(package, each.paths))) for each in shards
    )
    if not any(each.paths for each in kept if not each.rest):
        return ()
    return tuple(each for each in kept if each.rest or each.paths)


def _existing(package: Path, paths: tuple[str, ...]) -> list[str]:
    """The paths the checkout holds, a pattern such as `tests/sync_*_test.py`
    expanded to the files it matches."""
    found: list[str] = []
    for path in paths:
        if "*" in path:
            found += sorted(
                each.relative_to(package).as_posix() for each in package.glob(path)
            )
        elif (package / path).exists():
            found.append(path)
    return found
