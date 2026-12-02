"""The dbt package hooks the core allows, and every other one a project runs.

A pre-hook, post-hook or on-run hook from a dbt package runs SQL in the
warehouse beside the build, and may write any value into any relation,
including a served mart, without passing through a project model the lineage
check traces. So in a project that declares a policy tag every package hook is
refused (`policy_tags.package_hook`) and makes every project model untraced,
unless the package, at the revision the project's lock pins, and the hook's
exact text are on PACKAGE_HOOKS below. That list is the one place such an
exception is made; each entry says why its hooks cannot write a tagged value.
"""

import re
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from metrics_book.dbt_packages import PACKAGE_LOCK as PACKAGE_LOCK
from metrics_book.dbt_packages import PINS

Artifact = Mapping[str, Any]


@dataclass(frozen=True)
class AllowedHooks:
    """The hooks one package may run at one pinned revision."""

    version: str
    # Every allowed hook's SQL, as dbt's manifest holds it, unrendered.
    sql: re.Pattern[str]
    # The macros those hooks call. Everything they reach, through calls and
    # adapter.dispatch, must come from this package, `dependencies` or dbt
    # itself, and no other package or the project may define a macro of the
    # same name, or one a dispatch could choose instead (`<prefix>__<name>`):
    # either could change what the hook runs.
    macros: tuple[str, ...]
    reason: str
    # The packages, at the revisions PINS names, whose macros those hooks may
    # reach besides their own.
    dependencies: tuple[str, ...] = ()


def _pin(hub: str) -> tuple[str, str]:
    version, _repository, revision, _dependencies = PINS[hub]
    return version, revision


def _dependencies(hub: str) -> tuple[str, ...]:
    return tuple(dependency.split("/")[-1] for dependency in PINS[hub][3])


def _revisions() -> dict[str, str]:
    return {hub.split("/")[-1]: PINS[hub][2] for hub in PINS}


# dbt's own macros and its adapters'. A hook may reach these.
DBT_INTERNAL = frozenset(
    {"dbt", "dbt_duckdb", "dbt_postgres", "dbt_bigquery", "dbt_snowflake"}
)
_DISPATCH = re.compile(r"""adapter\.dispatch\(\s*(?:macro_name\s*=\s*)?['"](\w+)['"]""")


_EVALUATOR_VERSION, _EVALUATOR_REVISION = _pin("dbt-labs/dbt_project_evaluator")

# (package name, locked revision) -> what it may run. Only what the template
# ships today.
PACKAGE_HOOKS: Mapping[tuple[str, str], AllowedHooks] = {
    ("dbt_project_evaluator", _EVALUATOR_REVISION): AllowedHooks(
        version=_EVALUATOR_VERSION,
        sql=re.compile(
            r"\{\{\s*insert_resources_from_graph\(\s*this\s*"
            r"(?:,\s*[a-z_]+\s*=\s*(?:'[a-z_]+'|True|False)\s*)*\)\s*\}\}"
        ),
        macros=("insert_resources_from_graph",),
        dependencies=_dependencies("dbt-labs/dbt_project_evaluator"),
        reason=(
            "Its graph staging models' post-hooks insert dbt's own parsed "
            "graph (node, source, exposure and metric names, columns and "
            "relationships) into the model itself ({{ this }}). They read no "
            "warehouse relation, so they cannot copy a tagged value, and the "
            "models they write are package models no mart publishes."
        ),
    ),
}


@dataclass(frozen=True)
class PackageHook:
    """One hook a package runs that PACKAGE_HOOKS does not allow."""

    node: str
    package: str
    # The revision the project's lock pins, empty when it pins none.
    revision: str
    key: str
    sql: str

    def reason(self) -> str:
        return (
            f"package {self.package} runs a {self.key} on {self.node} that "
            "may write any column of any relation"
        )


def locked_revisions(root: Path) -> dict[str, str]:
    """Each package the project's lock pins, by name, to its revision. Empty
    when there is no lock or it cannot be read: every package hook is then
    unlisted."""
    from metrics_book.project import ProjectError, parse_yaml

    try:
        text = (root / PACKAGE_LOCK).read_text(newline="")
        locked = parse_yaml(PACKAGE_LOCK, text)
    except (OSError, UnicodeDecodeError, ProjectError):
        return {}
    entries = locked.get("packages") if isinstance(locked, dict) else None
    return {
        str(entry["name"]): str(entry["revision"])
        for entry in entries or ()
        if isinstance(entry, dict)
        and isinstance(entry.get("name"), str)
        and isinstance(entry.get("revision"), str)
    }


def _hooks(node: Artifact) -> list[tuple[str, object]]:
    if node.get("resource_type") == "operation":
        return [("on-run hook", node.get("raw_code"))]
    config = node.get("config") or {}
    found: list[tuple[str, object]] = []
    for key in ("pre-hook", "post-hook", "pre_hook", "post_hook"):
        hooks = config.get(key) or ()
        if isinstance(hooks, (str, Mapping)):
            hooks = [hooks]
        for hook in hooks:
            sql = hook.get("sql") if isinstance(hook, Mapping) else hook
            found.append((key.replace("_", "-"), sql))
    return found


def _redirected(
    allowed: AllowedHooks,
    package: str,
    macros: Mapping[str, Artifact],
    revisions: Mapping[str, str],
) -> bool:
    """Whether what an allowed hook runs may come from outside its package
    (round 7, security L3 and general L4). dbt resolves every call and
    adapter.dispatch when it parses, and the manifest records the macros each
    one chose in depends_on, so a project `dispatch:` override, or a project
    macro that shadows dbt's own `statement`, shows as a reached macro of
    another package. Independently, a macro outside the trusted packages
    named like a reached macro, or `<prefix>__<name>` for a name a reached
    macro dispatches, counts too. Any doubt counts as redirected."""
    pinned = _revisions()
    # A dependency the lock pins elsewhere is not trusted: reaching it counts.
    trusted = (
        {package}
        | DBT_INTERNAL
        | {d for d in allowed.dependencies if revisions.get(d) == pinned.get(d)}
    )
    queue = [
        id
        for id, macro in macros.items()
        if macro.get("package_name") == package and macro.get("name") in allowed.macros
    ]
    if len(queue) != len(allowed.macros):
        return True
    seen: set[str] = set()
    names: set[str] = set()
    dispatched: set[str] = set()
    while queue:
        id = queue.pop()
        if id in seen:
            continue
        seen.add(id)
        macro = macros.get(id)
        if macro is None or macro.get("package_name") not in trusted:
            return True
        names.add(str(macro.get("name")))
        dispatched.update(_DISPATCH.findall(str(macro.get("macro_sql") or "")))
        depends = (macro.get("depends_on") or {}).get("macros") or ()
        if isinstance(depends, str):
            return True
        queue.extend(str(depend) for depend in depends)
    for macro in macros.values():
        if macro.get("package_name") in trusted:
            continue
        name = str(macro.get("name"))
        if name in names or name.partition("__")[2] in dispatched:
            return True
    return False


def unlisted_package_hooks(
    manifest: Artifact, revisions: Mapping[str, str]
) -> list[PackageHook]:
    """Every non-empty hook of a package node (model, seed, snapshot, or an
    on-run hook the package declares) that PACKAGE_HOOKS does not allow for
    the package at the revision `revisions` pins, sorted by node."""
    project = manifest["metadata"].get("project_name")
    macros: Mapping[str, Artifact] = manifest.get("macros") or {}
    found: list[PackageHook] = []
    for id, node in sorted((manifest.get("nodes") or {}).items()):
        package = node.get("package_name")
        if package == project or node.get("resource_type") not in (
            "model",
            "seed",
            "snapshot",
            "operation",
        ):
            continue
        revision = revisions.get(str(package), "")
        allowed = PACKAGE_HOOKS.get((str(package), revision))
        for key, sql in _hooks(node):
            if not isinstance(sql, str) or not sql.strip():
                continue
            if (
                allowed is not None
                and allowed.sql.fullmatch(sql.strip())
                and not _redirected(allowed, str(package), macros, revisions)
            ):
                continue
            found.append(PackageHook(id, str(package), revision, key, sql.strip()))
    return found
