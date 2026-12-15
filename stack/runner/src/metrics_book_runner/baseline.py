"""What each dbt node was built from: the manifest a `state:` selector reads.

The build file and the lake age apart. A mart has the code of the served run,
because every build starts by restoring the lake's marts from the served
generation. Any other node lives in the build file, which nothing restores, so
it has the code of the latest build that ran it, published or not. The baseline
is put together from two bundles: marts from the served run's, everything else
from the latest build's (docs/specs/2026-12-15-deploy-only-what-changed.md, D1).

A bundle holds its run's own manifest, and beside it `baseline`:

- `stale`: the nodes whose data that manifest does not describe, because the
  node or something upstream changed and it was not rebuilt, or because its
  last build failed or was cut off. They are left out of the manifest dbt
  compares with, so dbt sees them as new. The value is the checksum of the code
  their rows came from, or null.
- `versions`: for every other node a later one can read, the run that last built
  it from changed code or on changed upstream code. A node whose upstream has
  another version in the other bundle was built from other code, so it is stale:
  a mart of the served run over a staging table a failed build rewrote.
- `settings`: digests of what dbt's comparison never sees, `vars`, `dispatch`
  and `quoting`.
- `earlier`: the served run of a core without all this, while it counts as a
  baseline (artifacts.state_baseline), and its settings.

Which nodes changed is dbt's own answer (dbt_select.py), never a second
comparison: after a build every node dbt called unchanged is described by the
new manifest as well as by the old one, macros and sources included.
"""

import hashlib
import json
import re
from collections.abc import Collection, Iterator, Mapping
from dataclasses import dataclass, field
from pathlib import Path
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
from metrics_book_runner.warehouses import manifest_mart_nodes

# The step that asks dbt what a build will run. Its `building` detail, written
# just before dbt starts, is all a run that died without results leaves behind.
SELECT_STEP = "dbt select"
# mb check builds dbt_project_evaluator on its own to lint the project; a run
# builds and reads none of it.
EVALUATOR_PACKAGE = "dbt_project_evaluator"
# What dbt build runs, and what another node can read.
BUILT_TYPES = frozenset({"model", "seed", "snapshot", "test", "unit_test", "function"})
READ_TYPES = frozenset({"model", "seed", "snapshot", "function"})
BUILT_SECTIONS = ("nodes", "unit_tests", "functions")
PASSED_STATUSES = frozenset({"success", "pass", "warn"})
UNRUN_STATUSES = frozenset({"skipped", "no-op"})
# var("x") and var.has_var("x"), in SQL, a macro or a config.
VAR_CALL = re.compile(r"\bvar\s*[(.]")
# The project settings dbt reads beside a node's own files.
COMPARED_SETTINGS = ("dispatch", "quoting")

# Builds after it that started dbt and saved nothing.
CUT_OFF_BUILDS = (
    "select s.detail->'building' from run_step s join run r on r.id = s.run_id "
    "where r.trigger <> 'bench' and s.kind = 'dbt_build' and s.name = %(select)s "
    "and s.id > %(latest)s and s.detail ? 'building' "
    "and not exists (select 1 from run_step b where b.run_id = s.run_id "
    "and b.kind = 'dbt_build' and b.detail ? 'nothing_built')"
)
# A build after it that never said what it would run: one by an earlier core.
UNKNOWN_BUILD = (
    "select exists (select 1 from run_step s join run r on r.id = s.run_id "
    "where r.trigger <> 'bench' and s.kind = 'dbt_build' and s.id > %(latest)s "
    "and s.run_id <> %(run)s::uuid and not exists (select 1 from run_step k "
    "where k.run_id = s.run_id and k.kind = 'dbt_build' and k.name = %(select)s))"
)


def digest(value: object) -> str:
    text = json.dumps(value, sort_keys=True, default=str)
    return hashlib.sha256(text.encode()).hexdigest()


def project_settings(transform: Path) -> dict[str, str]:
    """Digests of what decides a node's SQL without dbt's comparison seeing it:
    the vars of the project and its packages, and the project's dispatch and
    quoting. Digests, so no value is copied into a bundle."""
    root: dict[str, object] = {}
    variables: dict[str, object] = {}
    packages = sorted((transform / "dbt_packages").glob("*/dbt_project.yml"))
    for path in (transform / "dbt_project.yml", *packages):
        try:
            document = yaml.safe_load(path.read_bytes())
            # dbt reads vars.yml in place of the project file's vars.
            own = path.with_name("vars.yml")
            named = yaml.safe_load(own.read_bytes()) if own.is_file() else None
        except yaml.YAMLError as error:
            raise ArtifactError(f"{path.name} or its vars.yml is no YAML") from error
        document = document if isinstance(document, dict) else {}
        named = named if isinstance(named, dict) else {}
        if path.parent == transform:
            root = document
        variables[path.parent.name if path.parent != transform else ""] = (
            named.get("vars") or document.get("vars") or {}
        )
    return {
        "vars": digest(variables),
        **{name: digest(root.get(name)) for name in COMPARED_SETTINGS},
    }


def built_nodes(manifest: Mapping[str, Any]) -> Iterator[tuple[str, Mapping[str, Any]]]:
    """The nodes dbt build runs, the evaluator's left out."""
    for section in BUILT_SECTIONS:
        for unique_id, node in manifest.get(section, {}).items():
            if (
                unique_id.split(".", 1)[0] in BUILT_TYPES
                and node.get("package_name") != EVALUATOR_PACKAGE
            ):
                yield unique_id, node


def materialized(node: Mapping[str, Any]) -> object:
    return (node.get("config") or {}).get("materialized")


def checksum(node: Mapping[str, Any]) -> str | None:
    """dbt's digest of the node's own file."""
    value = (node.get("checksum") or {}).get("checksum")
    return value if isinstance(value, str) else None


def parents(node: Mapping[str, Any]) -> list[str]:
    return [str(name) for name in (node.get("depends_on") or {}).get("nodes") or []]


def macros_of(manifest: Mapping[str, Any], node: Mapping[str, Any]) -> dict[str, str]:
    """The SQL of every macro the node calls, directly or through another."""
    found: dict[str, str] = {}
    pending = [node]
    while pending:
        for name in (pending.pop().get("depends_on") or {}).get("macros") or []:
            macro = manifest["macros"].get(name)
            if name not in found and macro is not None:
                found[name] = macro["macro_sql"]
                pending.append(macro)
    return found


def same_macros(
    node: Mapping[str, Any], own: Mapping[str, Any], other: Mapping[str, Any]
) -> bool:
    return all(
        name in other["macros"] and other["macros"][name]["macro_sql"] == sql
        for name, sql in macros_of(own, node).items()
    )


def sources_of(
    manifest: Mapping[str, Any], node: Mapping[str, Any]
) -> list[Mapping[str, Any]]:
    return [
        manifest["sources"][name]
        for name in parents(node)
        if name in manifest["sources"]
    ]


def same_sources(
    node: Mapping[str, Any], own: Mapping[str, Any], other: Mapping[str, Any]
) -> bool:
    return all(
        (found := other["sources"].get(source["unique_id"])) is not None
        and all(
            found.get(name) == source.get(name)
            for name in ("database", "schema", "identifier", "quoting", "external")
        )
        for source in sources_of(own, node)
    )


def reads_var(manifest: Mapping[str, Any], node: Mapping[str, Any]) -> bool:
    """Whether a changed var can change what the node builds: its code, its
    configuration, a macro it calls or the source it reads names var()."""
    texts = [
        node.get("raw_code") or "",
        json.dumps([node.get("unrendered_config"), node.get("test_metadata")]),
        *macros_of(manifest, node).values(),
        *(
            json.dumps([s.get("unrendered_database"), s.get("unrendered_schema")])
            for s in sources_of(manifest, node)
        ),
    ]
    return any(VAR_CALL.search(text) for text in texts)


@dataclass(frozen=True)
class Saved:
    """One bundle as a baseline: its manifest and what it does not describe."""

    run_id: str
    manifest: Mapping[str, Any]
    stale: Mapping[str, str | None]
    versions: Mapping[str, str]
    settings: Mapping[str, str]
    earlier: Mapping[str, Any] | None = None


@dataclass(frozen=True)
class Baseline:
    """What a build starts from. `manifest` is what dbt compares with."""

    served: str
    built: str
    manifest: Mapping[str, Any]
    stale: Mapping[str, str | None]
    versions: Mapping[str, str]
    # Stale because a var or macro they read changed, not their own file.
    surroundings: Collection[str] = field(default_factory=frozenset)
    earlier: Mapping[str, Any] | None = None


def whole_command(context: JobContext) -> str:
    """The command that builds everything, from the loaded rows when a chain has
    served before."""
    if context.warehouse.current_run() is None:
        return "mbr run chain"
    return "mbr run chain --args '{\"skip_load\": true}'"


def refusal(context: JobContext, code: str, value: str, rule: str) -> RefusalError:
    command = whole_command(context)
    return RefusalError(
        [
            Refusal(
                code,
                "args.select",
                value[:256],
                rule,
                f"Nothing was loaded or built. Build everything once: {command}",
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


def saved(context: JobContext, run_id: str) -> Saved | None:
    """The run's bundle; None when it holds no baseline."""
    document = read_bundle(context, run_id)
    manifest = document.get("manifest")
    if not isinstance(manifest, dict):
        raise ArtifactError("build bundle has no manifest")
    validate_manifest(manifest)
    fields(manifest, {"macros": dict})
    if document.get("baseline") is None:
        return None
    held = fields(
        document["baseline"], {"stale": dict, "versions": dict, "settings": dict}
    )
    return Saved(
        run_id,
        manifest,
        held["stale"],
        held["versions"],
        held["settings"],
        held.get("earlier"),
    )


def from_earlier_core(
    context: JobContext, run_id: str, settings: Mapping[str, str]
) -> Saved:
    """A run that left nothing stale by the rule of the core that made it."""
    manifest = read_bundle(context, run_id)["manifest"]
    if not isinstance(manifest, dict):
        raise ArtifactError("build bundle has no manifest")
    validate_manifest(manifest)
    fields(manifest, {"macros": dict})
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
                context, "An earlier version's build ended without saying what it ran."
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
    except ArtifactError as error:
        raise refusal(
            context,
            STATE_BASELINE_UNREADABLE,
            f"What the served marts were built from cannot be read: {error}.",
            "A state: selector reads the saved manifests of the served run and of "
            "the latest build.",
        ) from error
    for name in COMPARED_SETTINGS:
        if any(half.settings[name] != settings[name] for half in (latest, marts)):
            raise refusal(
                context,
                STATE_BASELINE_PROJECT_CHANGED,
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
    stale: dict[str, str | None] = {}
    surroundings: set[str] = set()
    nodes: dict[str, Mapping[str, Any]] = {}

    def drop(unique_id: str) -> None:
        del kept[unique_id]
        stale[unique_id] = checksum(nodes.pop(unique_id))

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
                stale[unique_id] = half.stale.get(unique_id, checksum(node))
            else:
                kept[unique_id], nodes[unique_id] = half, node
    for unique_id, half in list(kept.items()):
        node = nodes[unique_id]
        new_var = half.settings["vars"] != variables and reads_var(half.manifest, node)
        # dbt compares macros and sources per manifest, and this one's are the
        # latest build's.
        if new_var or not (
            same_macros(node, half.manifest, latest.manifest)
            and same_sources(node, half.manifest, latest.manifest)
        ):
            surroundings.add(unique_id)
        elif unique_id not in mart_ids and any(
            building is None or unique_id in building for building in cut_off
        ):
            # The next build restores a mart, and nothing else.
            drop(unique_id)
    for unique_id in surroundings:
        drop(unique_id)
    if marts is not latest:
        # Judged on what each half recorded, so the order does not matter.
        for unique_id, half in list(kept.items()):
            for parent in parents(nodes[unique_id]):
                upstream = kept.get(parent)
                if (
                    upstream is not None
                    and upstream is not half
                    and half.versions.get(parent) != upstream.versions.get(parent)
                ):
                    drop(unique_id)
                    break
    manifest = dict(latest.manifest)
    for section in BUILT_SECTIONS:
        others = {
            unique_id: node
            for unique_id, node in latest.manifest.get(section, {}).items()
            if unique_id.split(".", 1)[0] not in BUILT_TYPES
            or node.get("package_name") == EVALUATOR_PACKAGE
        }
        manifest[section] = others | {
            unique_id: node
            for unique_id, node in nodes.items()
            if (section == "unit_tests") == unique_id.startswith("unit_test.")
            and (section == "functions") == unique_id.startswith("function.")
        }
    return Baseline(
        served=marts.run_id,
        built=latest.run_id,
        manifest=manifest,
        stale=stale,
        versions={
            unique_id: half.versions[unique_id]
            for unique_id, half in kept.items()
            if unique_id in half.versions
        },
        surroundings=frozenset(surroundings),
        earlier=latest.earlier,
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
) -> dict[str, object]:
    """What the run's bundle says about its own manifest, as if it is served.

    results is each node's status in run_results.json. building is what dbt was
    asked to build and changed what differed from start, with everything
    downstream; None is every node."""
    stale: dict[str, str | None] = {}
    versions: dict[str, str] = {}
    for unique_id, node in built_nodes(manifest):
        differed = start is None or changed is None or unique_id in changed
        status = results.get(unique_id)
        if materialized(node) == "ephemeral":
            # Never built itself: what inlines it is downstream, so in changed.
            current = True
        elif status is None:
            cut_off = building is None or unique_id in building
            current = not differed and not cut_off
        elif status in UNRUN_STATUSES:
            current = not differed
        else:
            current = status in PASSED_STATUSES
        if not current:
            stale[unique_id] = None
            if start is not None:
                before = start.manifest.get("nodes", {}).get(unique_id)
                stale[unique_id] = (
                    start.stale.get(unique_id) if before is None else checksum(before)
                )
        elif unique_id.split(".", 1)[0] in READ_TYPES:
            carried = (
                None if differed or start is None else start.versions.get(unique_id)
            )
            versions[unique_id] = carried or run_id
    return {
        "stale": stale,
        "versions": versions,
        "settings": dict(settings),
        "earlier": None if start is None else start.earlier,
    }


def old_rows(
    start: Baseline, manifest: Mapping[str, Any], building: Collection[str]
) -> list[str]:
    """The incremental models this build adds to although the code their rows
    came from has changed: dbt leaves those rows as they are."""
    named = []
    for unique_id, node in built_nodes(manifest):
        if unique_id not in building or materialized(node) != "incremental":
            continue
        before = start.manifest["nodes"].get(unique_id)
        if before is None:
            rows = start.stale.get(unique_id)
            if rows is not None and (
                rows != checksum(node) or unique_id in start.surroundings
            ):
                named.append(unique_id)
        elif checksum(before) != checksum(node) or not (
            same_macros(before, start.manifest, manifest)
            and same_macros(node, manifest, start.manifest)
        ):
            named.append(unique_id)
    return sorted(named)
