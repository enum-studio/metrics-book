from collections.abc import Sequence
from pathlib import Path

from metrics_book.checks.registry import Invocation
from metrics_book.checks.services import API_TEST_STACK
from metrics_book.output import codes
from metrics_book.output.refusal import refuse


def require_node_dependencies(planned: Sequence[Invocation], root: Path) -> None:
    directories: dict[Path, None] = {}
    for invocation in planned:
        if API_TEST_STACK in invocation.services:
            # pnpm links the API's tsx into the root's virtual store.
            directories[Path("node_modules")] = None
            directories[Path("apps/api/node_modules")] = None
        if invocation.argv[0] != "pnpm":
            continue
        directories[Path("node_modules")] = None
        if "--dir" in invocation.argv:
            package = invocation.argv[invocation.argv.index("--dir") + 1]
            directories[Path(package) / "node_modules"] = None
    for directory in directories:
        if not (root / directory).is_dir():
            raise refuse(
                codes.CHECK_NODE_MODULES_MISSING,
                f"{directory.as_posix()} is missing; install packages for Node checks",
                field=directory.as_posix(),
                value="missing",
                suggestion="pnpm install --frozen-lockfile",
            )
