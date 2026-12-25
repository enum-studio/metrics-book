"""What each dbt node was built from: the manifest a `state:` selector reads.

The build file and the lake age apart. A mart has the code of the served run,
because every build starts by restoring the lake's marts from the served
generation. Any other node lives in the build file, which nothing restores, so
it has the code of the latest build that ran it, published or not. The baseline
is put together from two bundles: marts from the served run's, everything else
from the latest build's (docs/specs/2026-12-15-deploy-only-what-changed.md, D1).
The select step then compares each node with the manifest of its own bundle
(dbt_select.py).

A bundle holds its run's own manifest, and beside it `baseline`:

- `stale`: the nodes whose data that manifest does not describe, because the
  node or something upstream changed and it was not rebuilt, or because its
  last build failed or was cut off. They are left out of the manifest dbt
  compares with, so dbt sees them as new. The value says whether their table may
  hold rows.
- `views`: the stale views that still hold the SQL that manifest gives them. Only
  something upstream changed, so a later run may leave them out again
  (left_out_views).
- `versions`: for every other node a later one can read, the run that last built
  it from changed code or on changed upstream code. A node whose upstream has
  another version in the other bundle was built from other code, so it is stale:
  a mart of the served run over a staging table a failed build rewrote.
- `settings`: digests of what dbt's comparison never sees, `vars`, `dispatch`,
  `quoting` and `on-run-start`.
- `earlier`: the served run of a core without all this, while it counts as a
  baseline (artifacts.state_baseline), and its settings.

Which nodes changed is dbt's own answer (dbt_select.py), never a second
comparison: after a build every node dbt called unchanged is described by the
new manifest as well as by the old one, macros and sources included.

A step with the project's code wrote both manifests, so `validate` checks the
shape of everything read here before a bundle is saved and again when it is
loaded.
"""

import hashlib
import re
from collections.abc import Collection, Iterator, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from types import MappingProxyType
from typing import Any

import yaml

from metrics_book.output.codes import (
    STATE_BASELINE_MISSING,
    STATE_BASELINE_PROJECT_CHANGED,
    STATE_BASELINE_UNREADABLE,
)
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book_runner.artifacts import (
    LATEST_BUILD,
    ArtifactError,
    fields,
    read_bundle,
    state_baseline,
    validate_manifest,
)
from metrics_book_runner.context import JobContext
from metrics_book_runner.dbt_select import (
    EVALUATOR_PACKAGE,
    columns_of,
    depends_on,
    hooks_of,
    section_of,
)
from metrics_book_runner.jobs import load as load_job
from metrics_book_runner.report import LOAD_STEP
from metrics_book_runner.warehouses import WarehouseError, manifest_mart_nodes
from metrics_book_runner.warehouses.run_schemas import run_schema

# The step that asks dbt what a build will run. Its `building` detail, written
# just before dbt starts, is all a run that died without results leaves behind.
SELECT_STEP = "dbt select"
# mb check builds dbt_project_evaluator on its own to lint the project; a run
# builds and reads none of it.
# What dbt build runs, and what another node can read.
BUILT_TYPES = frozenset({"model", "seed", "snapshot", "test", "unit_test", "function"})
READ_TYPES = frozenset({"model", "seed", "snapshot", "function"})
BUILT_SECTIONS = ("nodes", "unit_tests", "functions")
PASSED_STATUSES = frozenset({"success", "pass", "warn"})
UNRUN_STATUSES = frozenset({"skipped", "no-op"})
# The project settings that can change any model without dbt's comparison seeing
# it. A package's hooks run too; its dispatch and quoting do not apply.
COMPARED_SETTINGS = ("dispatch", "quoting", "on-run-start")
# Far more than a dbt_project.yml holds.
MAX_SETTINGS = 100_000
# A unit test's name is free text.
PRINTABLE = re.compile(r"[^\x00-\x1f\x7f]{1,1024}")

# Builds after it that started dbt and saved nothing.
CUT_OFF_BUILDS = (
    "select s.detail->'building' from run_step s join run r on r.id = s.run_id "
    "where r.trigger <> 'bench' and s.kind = 'dbt_build' and s.name = %(select)s "
    "and s.id > %(latest)s and s.detail ? 'building' "
    "and not exists (select 1 from run_step b where b.run_id = s.run_id "
    "and b.kind = 'dbt_build' and b.detail ? 'nothing_built')"
)
# A build after it that never said what it would run. Only an earlier core left
# one: every build but a benchmark's now has a select step.
UNKNOWN_BUILD = (
    "select exists (select 1 from run_step s join run r on r.id = s.run_id "
    "where r.trigger <> 'bench' and s.kind = 'dbt_build' and s.id > %(latest)s "
    "and s.run_id <> %(run)s::uuid and not exists (select 1 from run_step k "
    "where k.run_id = s.run_id and k.kind = 'dbt_build' and k.name = %(select)s))"
)


def read_yaml(path: Path) -> object:
    """The file's document. An alias repeats what it names, and one can name
    another, so the values are counted as if every alias is written out before any
    of them is."""
    text = path.read_bytes()
    waiting = [yaml.compose(text, Loader=yaml.SafeLoader)]
    count = 0
    while waiting:
        count += 1
        if count > MAX_SETTINGS:
            raise ArtifactError(f"{path.name} holds more than {MAX_SETTINGS} values")
        node = waiting.pop()
        if isinstance(node, yaml.MappingNode):
            waiting += [each for pair in node.value for each in pair]
        elif isinstance(node, yaml.SequenceNode):
            waiting += node.value
    return yaml.safe_load(text)


def canonical(value: object) -> object:
    """The value with its keys in order. YAML keys mix types, which do not sort,
    and 1 and "1" are two vars."""
    if isinstance(value, dict):
        return sorted((repr(key), canonical(each)) for key, each in value.items())
    if isinstance(value, list):
        return [canonical(each) for each in value]
    return repr(value)


def digest(value: object) -> str:
    return hashlib.sha256(repr(canonical(value)).encode()).hexdigest()


def project_settings(transform: Path) -> dict[str, str]:
    """Digests of what decides a node's SQL without dbt's comparison seeing it:
    the vars and the on-run-start hooks of the project and its packages, and the
    project's dispatch and quoting. Digests, so no value is copied into a bundle."""
    root: dict[str, object] = {}
    variables: dict[str, object] = {}
    hooks: dict[str, object] = {}
    packages = sorted((transform / "dbt_packages").glob("*/dbt_project.yml"))
    for path in (transform / "dbt_project.yml", *packages):
        try:
            document = read_yaml(path)
            # dbt reads vars.yml in place of the project file's vars.
            own = path.with_name("vars.yml")
            named = read_yaml(own) if own.is_file() else None
        except (yaml.YAMLError, RecursionError) as error:
            raise ArtifactError(f"{path.name} or its vars.yml is no YAML") from error
        document = document if isinstance(document, dict) else {}
        named = named if isinstance(named, dict) else {}
        if path.parent == transform:
            root = document
        package = path.parent.name if path.parent != transform else ""
        # A package with neither has no entry, so adding or removing one is no change.
        package_vars = named.get("vars") or document.get("vars") or {}
        package_hooks = document.get("on-run-start") or []
        if not package or package_vars:
            variables[package] = package_vars
        if not package or package_hooks:
            hooks[package] = package_hooks
    return {
        "vars": digest(variables),
        "dispatch": digest(root.get("dispatch")),
        "quoting": digest(root.get("quoting")),
        "on-run-start": digest(hooks),
    }


def built_nodes(manifest: Mapping[str, Any]) -> Iterator[tuple[str, Mapping[str, Any]]]:
    """The nodes dbt build runs, the evaluator's left out."""
    for section in BUILT_SECTIONS:
        for unique_id, node in (manifest.get(section) or {}).items():
            if (
                unique_id.split(".", 1)[0] in BUILT_TYPES
                and node.get("package_name") != EVALUATOR_PACKAGE
            ):
                yield unique_id, node


def materialized(node: Mapping[str, Any]) -> object:
    return (node.get("config") or {}).get("materialized")


def optional(node: Mapping[str, Any], name: str, kind: type) -> Any:
    value = node.get(name)
    if value is not None and not isinstance(value, kind):
        raise ArtifactError(f"manifest {name} is incomplete")
    return value


def validate(manifest: Mapping[str, Any]) -> None:
    """Refuses a manifest whose shape the baseline or dbt_select.py cannot read."""
    validate_manifest(manifest)
    fields(manifest, {"nodes": dict, "macros": dict, "sources": dict})
    for section in ("macros", "sources", *BUILT_SECTIONS):
        for unique_id, node in (optional(manifest, section, dict) or {}).items():
            if not PRINTABLE.fullmatch(unique_id):
                raise ArtifactError("manifest unique_id is no name")
            fields(node, {"macro_sql": str} if section == "macros" else {})
            if section == "sources":
                fields(node, {"unique_id": str})
            optional(node, "raw_code", str)
            optional(node, "config", dict)
            optional(node, "relation_name", str)
            optional(node, "tags", list)
            columns = optional(node, "columns", dict) or {}
            fields(columns, dict.fromkeys(columns, dict))
            links = optional(node, "depends_on", dict) or {}
            for kind in ("macros", "nodes"):
                for name in optional(links, kind, list) or []:
                    # dbt lists null for a macro that is gone.
                    if not isinstance(name, (str, type(None))):
                        raise ArtifactError("manifest depends_on is incomplete")
    try:
        manifest_mart_nodes(manifest)
    except WarehouseError as error:
        raise ArtifactError("manifest mart is incomplete") from error


@dataclass(frozen=True)
class Saved:
    """One bundle as a baseline: its manifest and what it does not describe."""

    run_id: str
    manifest: Mapping[str, Any]
    stale: Mapping[str, bool]
    versions: Mapping[str, str]
    settings: Mapping[str, str]
    earlier: Mapping[str, Any] | None = None
    # The stale views whose SQL is still the manifest's.
    views: frozenset[str] = frozenset()


@dataclass(frozen=True)
class Baseline:
    """What a build starts from: for each node whose data a bundle describes,
    which of the two it is."""

    marts: Saved
    latest: Saved
    kept: Mapping[str, Saved]
    stale: Mapping[str, bool]
    versions: Mapping[str, str]
    # The digest of the vars this run reads.
    variables: str
    # The stale views that still hold the SQL a bundle gives them.
    views: Mapping[str, Saved] = MappingProxyType({})

    @property
    def served(self) -> str:
        return self.marts.run_id

    @property
    def built(self) -> str:
        return self.latest.run_id

    def has_rows(self, unique_id: str) -> bool:
        return unique_id in self.kept or self.stale.get(unique_id, False)


def whole_command(context: JobContext) -> str:
    """The command that builds everything, from the loaded rows when a chain has
    served before, would build from them, and either asked for that or has
    already loaded: a run that was going to load may have new pipeline code."""
    if context.warehouse.current_run() is None:
        return "mbr run chain"
    # A chain takes skip_load out of its transform's arguments, and records it as a
    # load it skipped.
    loaded = context.connection.execute(
        "select 1 from run_step where run_id = %s and kind = 'ops' "
        "and (name = %s or name = %s and status = 'skipped') limit 1",
        (context.run_id, load_job.LOAD_STARTED, LOAD_STEP),
    ).fetchone()
    if context.args.get("skip_load") is not True and loaded is None:
        return "mbr run chain"
    try:
        load_job.refuse_unless_complete(context)
    except RefusalError:
        return "mbr run chain"
    return "mbr run chain --args '{\"skip_load\": true}'"


def refusal(
    context: JobContext,
    code: str,
    value: str,
    rule: str,
    nothing: str = "Nothing was loaded or built.",
) -> RefusalError:
    command = whole_command(context)
    return RefusalError(
        [
            Refusal(
                code,
                "args.select",
                value[:256],
                rule,
                f"{nothing} Build everything once: {command}",
            )
        ],
        f"{code}: {value} Build everything once: {command}",
    )


def missing(context: JobContext, reason: str) -> RefusalError:
    return refusal(
        context,
        STATE_BASELINE_MISSING,
        reason,
        "A state: selector compares with what each model was built from, which the "
        "first published build of the whole project records.",
    )


def project_changed(
    context: JobContext, value: str, rule: str, **nothing: str
) -> RefusalError:
    return refusal(context, STATE_BASELINE_PROJECT_CHANGED, value, rule, **nothing)


def hooks_changed(context: JobContext, **nothing: str) -> RefusalError:
    return project_changed(
        context,
        "A macro or var that an on-run-start hook reads changed.",
        "An on-run-start hook can change what any model returns, and dbt's "
        "comparison does not see it.",
        **nothing,
    )


def overrides_changed(
    context: JobContext, macros: Sequence[str], **nothing: str
) -> RefusalError:
    """macros are unique ids, which no message shows more than three of."""
    names = [unique_id.removeprefix("macro.") for unique_id in macros]
    shown = ", ".join(names[:3])
    if len(names) > 3:
        shown += f" and {len(names) - 3} more"
    return project_changed(
        context,
        f"Changed, or reads a var that did: macro {shown}.",
        "dbt can build any model with a project's or a package's override of one of "
        "its own macros, a materialization or an incremental strategy, and with "
        "what that calls. So a change to one changes every model.",
        **nothing,
    )


def manifest_of(context: JobContext, run_id: str) -> tuple[dict[str, Any], object]:
    """The manifest the run's bundle holds, and its baseline or None.

    A cloud build puts each run's marts in a dataset of the run. The marts get the name
    they have in this run, or every one would count as moved, and so as changed."""
    document = read_bundle(context, run_id)
    manifest = fields(document, {"manifest": dict})["manifest"]
    validate(manifest)
    own, this = run_schema(run_id), run_schema(context.run_id)
    for unique_id in manifest_mart_nodes(manifest):
        node = manifest["nodes"][unique_id]
        if node.get("relation_name"):
            node["relation_name"] = node["relation_name"].replace(own, this)
    return manifest, document.get("baseline")


def settings_in(value: object) -> dict[str, str]:
    return fields(value, dict.fromkeys(("vars", *COMPARED_SETTINGS), str))


def saved(context: JobContext, run_id: str) -> Saved | None:
    """The run's bundle; None when it holds no baseline."""
    manifest, document = manifest_of(context, run_id)
    if document is None:
        return None
    held = fields(document, {"stale": dict, "versions": dict, "settings": dict})
    fields(held["stale"], dict.fromkeys(held["stale"], bool))
    fields(held["versions"], dict.fromkeys(held["versions"], str))
    earlier = held.get("earlier")
    if earlier is not None:
        settings_in(fields(earlier, {"run_id": str, "settings": dict})["settings"])
    # A core before this field says nothing of them.
    views = held.get("views", [])
    if not isinstance(views, list) or not all(isinstance(id, str) for id in views):
        raise ArtifactError("baseline views is incomplete")
    return Saved(
        run_id,
        manifest,
        held["stale"],
        held["versions"],
        settings_in(held["settings"]),
        earlier,
        frozenset(views),
    )


def from_earlier_core(
    context: JobContext, run_id: str, settings: Mapping[str, str]
) -> Saved:
    """A run that left nothing stale by the rule of the core that made it."""
    manifest, _ = manifest_of(context, run_id)
    versions = {
        unique_id: run_id
        for unique_id, _ in built_nodes(manifest)
        if unique_id.split(".", 1)[0] in READ_TYPES
    }
    earlier = {"run_id": run_id, "settings": dict(settings)}
    return Saved(run_id, manifest, {}, versions, settings, earlier)


def load(context: JobContext, project_digest: str) -> Baseline:
    """What every node was built from; refuses, with the command that builds
    everything, when that is not known."""
    served = context.warehouse.current_run()
    if served is None:
        raise missing(context, "No run has been published yet.")
    try:
        settings = project_settings(context.project.root / "transform")
        row = context.connection.execute(LATEST_BUILD).fetchone()
        if row is None:
            raise missing(context, "No build has saved what it was built from.")
        step, built = int(row[0]), str(row[1])
        latest = saved(context, built)
        if latest is None:
            if state_baseline(context, project_digest) != built:
                raise missing(
                    context,
                    f"The latest build, {built}, did not record what every model was "
                    "built from.",
                )
            latest = from_earlier_core(context, built, settings)
        (unknown,) = context.connection.execute(
            UNKNOWN_BUILD, {"latest": step, "run": built, "select": SELECT_STEP}
        ).fetchone() or (True,)
        if unknown:
            raise missing(
                context,
                "A build by an earlier version of Metrics Book ran after the latest "
                "saved one and left no record of what it built.",
            )
        marts: Saved | None = latest
        if served != built:
            marts = saved(context, served)
            earlier = latest.earlier
            if marts is None and earlier is not None and earlier["run_id"] == served:
                marts = from_earlier_core(context, served, earlier["settings"])
        if marts is None:
            raise missing(
                context,
                f"The served run, {served}, did not record what its marts were built "
                "from.",
            )
        cut_off = [
            None if building is None else frozenset(building)
            for (building,) in context.connection.execute(
                CUT_OFF_BUILDS, {"latest": step, "select": SELECT_STEP}
            )
        ]
    # validate names every shape read here. An error it let through is still a
    # bundle that cannot be read, and never a reason to stop a whole build.
    except (
        *(ArtifactError, AttributeError, LookupError),
        *(RecursionError, TypeError, ValueError),
    ) as error:
        cause = str(error) if isinstance(error, ArtifactError) else type(error).__name__
        raise refusal(
            context,
            STATE_BASELINE_UNREADABLE,
            f"What the served marts were built from cannot be read: {cause}.",
            "A state: selector reads the saved manifests of the served run and of "
            "the latest build.",
        ) from error
    for name in COMPARED_SETTINGS:
        if any(half.settings[name] != settings[name] for half in (latest, marts)):
            raise project_changed(
                context,
                f"{name} in dbt_project.yml changed.",
                f"{name} can change any model's SQL, and dbt's comparison does not "
                "see it.",
            )
    return compose(marts, latest, cut_off, settings["vars"])


def compose(
    marts: Saved,
    latest: Saved,
    cut_off: Collection[Collection[str] | None],
    variables: str,
) -> Baseline:
    """Marts from the served run, every other node from the latest build."""
    mart_ids = frozenset(manifest_mart_nodes(marts.manifest))
    latest_mart_ids = frozenset(manifest_mart_nodes(latest.manifest))
    kept: dict[str, Saved] = {}
    stale: dict[str, bool] = {}
    views: dict[str, Saved] = {}
    nodes: dict[str, Mapping[str, Any]] = {}

    def drop(unique_id: str) -> None:
        del kept[unique_id], nodes[unique_id]
        stale[unique_id] = True

    # A model that moved in or out of the marts is in neither half's place.
    moved = {u for u, _ in built_nodes(marts.manifest) if u not in mart_ids}
    moved = (moved & latest_mart_ids) | (
        mart_ids & {u for u, _ in built_nodes(latest.manifest)} - latest_mart_ids
    )
    for half, is_mart in ((marts, True), (latest, False)):
        own = mart_ids if is_mart else latest_mart_ids
        for unique_id, node in built_nodes(half.manifest):
            if (unique_id in own) is not is_mart:
                continue
            if unique_id in half.stale or unique_id in moved:
                stale[unique_id] = half.stale.get(unique_id, True)
                # Everything a view that is no mart inlines is in its own half too.
                if (
                    unique_id in half.views
                    and unique_id not in moved
                    and (marts is latest or not is_mart)
                ):
                    views[unique_id] = half
            else:
                kept[unique_id], nodes[unique_id] = half, node
    for building in cut_off:
        # The next build restores a mart, and nothing else. A node neither half
        # knows may have been built before the run died.
        for unique_id in kept.keys() | views if building is None else building:
            if unique_id in mart_ids:
                continue
            views.pop(unique_id, None)
            if unique_id in kept:
                drop(unique_id)
            else:
                stale[unique_id] = True
    if marts is not latest:
        # Judged on what each half recorded, so the order does not matter.
        for unique_id, half in list(kept.items()):
            for parent in depends_on(nodes[unique_id], "nodes"):
                upstream = kept.get(parent)
                if (
                    upstream is not None
                    and upstream is not half
                    and half.versions.get(parent) != upstream.versions.get(parent)
                ):
                    drop(unique_id)
                    break
    return Baseline(
        marts=marts,
        latest=latest,
        kept=kept,
        stale=stale,
        versions={
            unique_id: half.versions[unique_id]
            for unique_id, half in kept.items()
            if unique_id in half.versions
        },
        variables=variables,
        views=views,
    )


def state_request(start: Baseline, folder: Path) -> dict[str, object]:
    """What dbt_select.py makes the state manifest from: the latest manifest
    without the nodes a build runs, and the kept nodes beside the macros and
    sources of the manifest they come from."""
    base = {name: v for name, v in start.latest.manifest.items() if name != "macros"}
    run = {unique_id for unique_id, _ in built_nodes(start.latest.manifest)}
    for section in BUILT_SECTIONS:
        base[section] = {
            unique_id: node
            for unique_id, node in (base.get(section) or {}).items()
            if unique_id not in run
        }
    one = start.marts is start.latest
    return {
        "folder": str(folder),
        "base": base,
        "halves": [
            {
                "nodes": {
                    unique_id: half.manifest[section_of(unique_id)][unique_id]
                    for unique_id, of in start.kept.items()
                    if of is half
                },
                "views": {
                    unique_id: half.manifest[section_of(unique_id)][unique_id]
                    for unique_id, of in start.views.items()
                    if of is half
                },
                "macros": half.manifest["macros"],
                "sources": half.manifest["sources"],
                "columns": columns_of(half.manifest),
                "hooks": hooks_of(half.manifest),
                "vars_changed": half.settings["vars"] != start.variables,
            }
            for half in ([start.latest] if one else [start.marts, start.latest])
        ],
    }


def with_changed_sql(
    start: Baseline, manifest: Mapping[str, Any], changed: Collection[str]
) -> set[str]:
    """The nodes whose compiled SQL changed. dbt says which changed themselves. A
    node's SQL also holds the name of each parent's table, and the whole SQL of an
    ephemeral parent, which has no table."""
    nodes = dict(built_nodes(manifest))
    found = set(changed)
    readers: dict[str, list[str]] = {}
    for unique_id, node in nodes.items():
        parents = depends_on(node, "nodes") & nodes.keys()
        for parent in parents:
            readers.setdefault(parent, []).append(unique_id)
        # A node of neither is new to dbt, so it is in changed.
        half = start.kept.get(unique_id) or start.views.get(unique_id)
        if half is not None and any(
            table_of((half.manifest.get(section_of(parent)) or {}).get(parent, {}))
            != table_of(nodes[parent])
            for parent in parents
        ):
            found.add(unique_id)
    pending = list(found)
    while pending:
        unique_id = pending.pop()
        if materialized(nodes.get(unique_id, {})) == "ephemeral":
            inlined = set(readers.get(unique_id, ())) - found
            found |= inlined
            pending += inlined
    return found


def table_of(node: Mapping[str, Any]) -> object:
    return None if materialized(node) == "ephemeral" else node.get("relation_name")


def left_out_views(
    start: Baseline | None,
    manifest: Mapping[str, Any],
    building: Collection[str],
    changed_sql: Collection[str] | None,
) -> list[str]:
    """The models, seeds, snapshots and functions this build leaves out that are, or
    may still be, a view or a function with other SQL than this manifest gives it.
    The warehouse runs the old SQL over the parents this build makes, while the policy
    tag check traces the new SQL. What was a view and is a table now is still that view
    until it is built, and so is what takes a view's name. changed_sql None is no
    answer, which leaves every view in doubt.

    A bundle says what the project made, not what the warehouse has. A view no
    bundle names any more is for earlier_tags (jobs/policy_tag_lineage.py)."""
    manifests = [manifest]
    if start is not None:
        manifests += [start.marts.manifest, start.latest.manifest]
    stored = {
        name
        for each in manifests
        for unique_id, node in built_nodes(each)
        if materialized(node) == "view"
        for name in (unique_id, node.get("relation_name"))
        if name
    }
    return sorted(
        unique_id
        for unique_id, node in built_nodes(manifest)
        # A unit test's name is free text, and it leaves no view.
        if unique_id.split(".", 1)[0] in ("model", "seed", "snapshot", "function")
        and (
            unique_id.startswith("function.")
            or unique_id in stored
            or node.get("relation_name") in stored
        )
        and unique_id not in building
        # Nothing reads its relation any more.
        and materialized(node) != "ephemeral"
        and (changed_sql is None or unique_id in changed_sql)
    )


def after_build(
    run_id: str,
    manifest: Mapping[str, Any],
    results: Mapping[str, str],
    settings: Mapping[str, str],
    *,
    start: Baseline | None,
    building: Collection[str] | None,
    changed: Collection[str] | None,
    changed_sql: Collection[str] | None = None,
) -> dict[str, object]:
    """What the run's bundle says about its own manifest, as if it is served.

    results is each node's status in run_results.json. building is what dbt was
    asked to build and changed what differed from start, with everything
    downstream; None is every node. changed_sql is what differed itself, None
    where dbt was not asked."""
    validate(manifest)
    stale: dict[str, bool] = {}
    views: list[str] = []
    versions: dict[str, str] = {}
    for unique_id, node in built_nodes(manifest):
        differed = start is None or changed is None or unique_id in changed
        status = results.get(unique_id)
        cut_off = status is None and (building is None or unique_id in building)
        if materialized(node) == "ephemeral":
            # Never built itself: what inlines it is downstream, so in changed.
            current = True
        elif status is None:
            current = not differed and not cut_off
        elif status in UNRUN_STATUSES:
            current = not differed
        else:
            current = status in PASSED_STATUSES
        if not current:
            stale[unique_id] = cut_off or (
                start is not None and start.has_rows(unique_id)
            )
            if (
                materialized(node) == "view"
                and (status is None or status in UNRUN_STATUSES)
                and not cut_off
                and start is not None
                and changed_sql is not None
                and unique_id not in changed_sql
            ):
                views.append(unique_id)
        elif unique_id.split(".", 1)[0] in READ_TYPES:
            carried = (
                None if differed or start is None else start.versions.get(unique_id)
            )
            versions[unique_id] = carried or run_id
    return {
        "stale": stale,
        "views": views,
        "versions": versions,
        "settings": dict(settings),
        "earlier": None if start is None else start.latest.earlier,
    }


def old_rows(
    start: Baseline,
    manifest: Mapping[str, Any],
    building: Collection[str],
    changed: Collection[str] | None,
) -> list[str]:
    """The incremental models this build adds to although what their rows came
    from has changed: dbt leaves those rows as they are."""
    return sorted(
        unique_id
        for unique_id, node in built_nodes(manifest)
        if materialized(node) == "incremental"
        and unique_id in building
        and (changed is None or unique_id in changed)
        and start.has_rows(unique_id)
    )
