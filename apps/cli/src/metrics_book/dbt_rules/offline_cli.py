"""dbt's CLI for a compile with no warehouse (`dialect.offline_compile`).

Under --no-introspect dbt opens no connection, so every model calling
`is_incremental()` failed the compile with "connection never acquired". Here
dbt's own `is_incremental` answers without a lookup: false, or, when
MB_OFFLINE_LATER_RUN is set, true for an incremental model, which renders its
later-run SQL. With MB_OFFLINE_LATER_RUN=build, `flags.WHICH` reads `build` too:
a model may guard its later-run SQL with `flags.WHICH != "compile"`, which hides
from a compile what a deployment's build runs.

Nothing else is answered. Every other relation lookup still fails the compile:
an answer would pick one branch, and what the other reads would go unchecked.
"""

import os
from collections import ChainMap
from collections.abc import Callable
from typing import Any

from dbt.cli.main import cli
from dbt.context.providers import ModelContext

LATER_RUN_ENV = "MB_OFFLINE_LATER_RUN"
AS_BUILD = "build"
_to_dict: Callable[[Any], Any] = ModelContext.to_dict


class _BuildFlags:
    """dbt's flags as `dbt build` shows them to a model."""

    WHICH = AS_BUILD

    def __init__(self, flags: Any) -> None:
        self._flags = flags

    def __getattr__(self, name: str) -> Any:
        return getattr(self._flags, name)


def _offline_to_dict(self: Any) -> Any:
    context = _to_dict(self)
    macro = getattr(context.get("is_incremental"), "macro", None)
    # A project's own `is_incremental` is left alone: its lookup fails as any other.
    if not isinstance(context, ChainMap) or getattr(macro, "package_name", "") != "dbt":
        return context
    config = self.model.config

    def is_incremental() -> bool:
        # Every incremental model, `full_refresh` or not: a project's own
        # `should_full_refresh` may ignore it, and more SQL only adds checks.
        return bool(
            context["execute"]
            and os.environ.get(LATER_RUN_ENV)
            and config.materialized == "incremental"
        )

    # First in the chain, so a model and the macros it calls both find it.
    answers: dict[str, Any] = {"is_incremental": is_incremental}
    if os.environ.get(LATER_RUN_ENV) == AS_BUILD:
        answers["flags"] = _BuildFlags(context["flags"])
    context.maps.insert(0, answers)
    return context


def main() -> None:
    setattr(ModelContext, "to_dict", _offline_to_dict)  # noqa: B010
    cli()


if __name__ == "__main__":
    main()
