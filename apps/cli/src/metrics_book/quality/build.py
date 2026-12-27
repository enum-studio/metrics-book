"""quality.json: every in-git check of the quality score, per resource
(docs/specs/2026-11-30-quality-score.md, Q1 to Q5).

The project build writes it beside the page catalog. It reads the parsed AML
`mb check` reads and the dbt manifest `mb check` reads (`checks.domains`), so
there is no second parser. A check measured by the runner or set in the app
carries `earned: null`; stack/runner's `jobs/quality.py` fills it in.

Points of a type's documentation dimension split evenly, in whole points,
across the sections that apply to the resource; the remainder goes one point
each to the first sections in template order.
"""

import json
import re
from collections.abc import Mapping, Sequence
from dataclasses import replace
from pathlib import Path
from typing import Any

from metrics_book import __version__, block_about, page_about
from metrics_book.conventions.load import load_conventions
from metrics_book.dbt_rules.rules import model_layer
from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.project.domains import (
    Domain,
    first_segment,
    load_domains,
    tag_domains,
)
from metrics_book.project.model_domains import (
    dataset_node_id,
    metric_node_id,
    model_node_id,
    own_domain,
    own_domains,
    raw_table_node_id,
)
from metrics_book.project.pages import load_pages
from metrics_book.quality.model_text import HEADING, repeats_grain, section_text
from metrics_book.quality.model_text import grain_sentence as first_sentence
from metrics_book.quality.templates import (
    BLOCK_CHECK,
    LAYER_TAGS,
    Documentation,
    Section,
    Template,
    applies,
    split_points,
)
from metrics_book.semantic_rules.aml import AmlBlock, AmlField, read_repo
from metrics_book.semantic_rules.rules import metric_sections, owner_team, tags_of

FORMAT = 1
FILE = "quality.json"
DBT_PROJECT = "transform"
# Q4: what each type adds to the project score.
# The project score divides by the shares of the types the project has.
SHARES = {"metric": 0.4, "model": 0.25, "dataset": 0.2, "source": 0.15, "page": 0.15}
BANDS = {"good": 80, "fair": 50}
# Q1: points of each dimension, by type.
POINTS: Mapping[str, Mapping[str, int]] = {
    "metric": {"documentation": 55, "ownership": 15, "tests": 15, "freshness": 15},
    "dataset": {"documentation": 50, "ownership": 10, "tests": 20, "freshness": 20},
    "model": {"documentation": 45, "ownership": 10, "tests": 35, "freshness": 10},
    "source": {"documentation": 35, "ownership": 10, "tests": 20, "freshness": 35},
    "page": {"documentation": 100},
}
GRAIN = re.compile(r"one row (?:per|for each|of)\b", re.IGNORECASE)
Manifest = Mapping[str, Any]
Check = dict[str, Any]


def _check(
    dimension: str,
    check: str,
    points: int,
    earned: float | None,
    who: str,
    file: str | None,
    detail: str,
    *,
    required: bool = False,
    origin: str = "core",
) -> Check:
    return {
        "dimension": dimension,
        "check": check,
        "points": points,
        "earned": earned,
        "who": who,
        "file": file,
        "detail": detail,
        "required": required,
        "origin": origin,
    }


def labelled(text: str, name: str) -> bool:
    """A section the project added to a model, source or dataset: `**Name:**`
    with text after it, or a heading `Name` followed by text."""
    label = re.escape(name)
    return bool(
        re.search(
            rf"(?im)^\s*(?:[-*]\s*)?\*\*{label}(?::\*\*|\*\*\s*:)\s*\S"
            rf"|^\s*#{{1,6}}\s*{label}\s*:?\s*\n\s*\S",
            text,
        )
    )


def _documentation(
    type_: str,
    template: Template,
    tags: Sequence[str],
    file: str | None,
    evaluate: Any,
) -> list[Check]:
    """One check per section that applies and is asked for; `evaluate(section)`
    gives the share earned, 0 to 1, and a detail."""
    applying = [
        s for s in template.sections if (s.asked or s.required) and applies(s, tags)
    ]
    checks = []
    for section, points in zip(
        applying,
        split_points(POINTS[type_]["documentation"], len(applying)),
        strict=True,
    ):
        earned, detail = evaluate(section)
        checks.append(
            _check(
                "documentation",
                section.id,
                points,
                earned,
                "git",
                file,
                detail,
                required=section.required,
                origin=section.origin,
            )
        )
    return checks


def _team(tags: Sequence[str]) -> tuple[float, str]:
    """The owning team a metric names: its `owner:<team>` tag
    (docs/standards/naming.md)."""
    teams = [t.removeprefix("owner:") for t in tags if t.startswith("owner:")]
    teams = [t for t in teams if owner_team(t) == t]
    return (1.0, f"owned by {teams[0]}") if teams else (0.0, "no owning team declared")


def _domain_team(
    domains: Mapping[str, Domain], names: Sequence[str], where: str
) -> tuple[float, str]:
    """A dataset or source is owned by its domain's owner in
    `access/domains.yml`; `where` names the line that carries the domain."""
    if not names:
        return 0.0, f"no {where} on the resource"
    for name in names:
        if name not in domains:
            return 0.0, f"the domain {name} is not declared in access/domains.yml"
    return 1.0, f"owned through the domain {names[0]}"


def _model_team(manifest: Manifest, node: Mapping[str, Any]) -> tuple[float, str]:
    """A model is owned through its dbt group, whose owner `mb domains sync`
    writes from `access/domains.yml` (docs/standards/sql.md)."""
    group = own_domain(node)
    if not group:
        return 0.0, "no dbt group on the model"
    for candidate in (manifest.get("groups") or {}).values():
        if isinstance(candidate, Mapping) and candidate.get("name") == group:
            owner = candidate.get("owner")
            if isinstance(owner, Mapping) and (owner.get("name") or owner.get("email")):
                return 1.0, f"owned through the dbt group {group}"
            return 0.0, f"the dbt group {group} has no owner"
    return 0.0, f"the dbt group {group} is not declared"


def _share(done: int, total: int, noun: str) -> tuple[float, str]:
    if total == 0:
        return 0.0, f"no {noun} declared"
    return done / total, f"{done} of {total} {noun} described"


def _relative(root: Path, path: Path) -> str:
    return path.resolve().relative_to(root.resolve()).as_posix()


# --- dbt manifest ------------------------------------------------------------


def _meta(node: Mapping[str, Any]) -> Mapping[str, Any]:
    merged: dict[str, Any] = {}
    config = node.get("config")
    for value in (
        config.get("meta") if isinstance(config, Mapping) else None,
        node.get("meta"),
    ):
        if isinstance(value, Mapping):
            merged.update(value)
    return merged


def _node_tags(node: Mapping[str, Any]) -> list[str]:
    tags = list(node.get("tags") or [])
    config = node.get("config")
    if isinstance(config, Mapping):
        tags += [t for t in config.get("tags") or [] if t not in tags]
    return [str(t) for t in tags]


def _node_file(node: Mapping[str, Any]) -> str:
    patch = node.get("patch_path")
    path = (
        patch.split("://", 1)[1]
        if isinstance(patch, str) and "://" in patch
        else str(node.get("original_file_path", ""))
    )
    return f"{DBT_PROJECT}/{path}"


SOURCE_CALL = re.compile(r"source\(\s*'([^']+)'\s*,\s*'([^']+)'\s*\)")


def _attached_to(node: Mapping[str, Any], meta: Mapping[str, Any]) -> str | None:
    """A test dbt gives no `attached_node` (a source's): the source its `model`
    argument names, which is always one of the test's dependencies."""
    call = SOURCE_CALL.search(str((meta.get("kwargs") or {}).get("model", "")))
    if call is None:
        return None
    suffix = f".{call[1]}.{call[2]}"
    return next((d for d in node["depends_on"]["nodes"] if d.endswith(suffix)), None)


def _tests(
    manifest: Manifest,
) -> dict[str, list[tuple[str, str | None, Mapping[str, Any]]]]:
    """dbt tests by the node they are attached to: (test name, column, kwargs)."""
    found: dict[str, list[tuple[str, str | None, Mapping[str, Any]]]] = {}
    for node in manifest.get("nodes", {}).values():
        if node.get("resource_type") != "test":
            continue
        meta = node.get("test_metadata") or {}
        attached = node.get("attached_node") or _attached_to(node, meta)
        if not attached or not meta.get("name"):
            continue
        found.setdefault(attached, []).append(
            (str(meta["name"]), node.get("column_name"), meta.get("kwargs") or {})
        )
    return found


def _key(tests: Sequence[tuple[str, str | None, Mapping[str, Any]]]) -> list[str]:
    """Columns tested unique and not null, or a combination tested unique.

    The combination test groups by its columns, so it also finds two rows that
    agree on an empty one: it proves the grain without a not_null on each."""
    unique = {c for n, c, _ in tests if n == "unique" and c}
    not_null = {c for n, c, _ in tests if n == "not_null" and c}
    keys = sorted(unique & not_null)
    for name, _, kwargs in tests:
        columns = kwargs.get("combination_of_columns")
        if (
            name == "unique_combination_of_columns"
            and isinstance(columns, list)
            and columns
        ):
            keys.append("+".join(map(str, columns)))
    return keys


def _primary_key_named(
    node: Mapping[str, Any],
    keys: Sequence[str],
    declared: Sequence[str] = (),
) -> tuple[float, str]:
    """The key is named by an AML `primary_key: true` (`declared`), a dbt
    primary_key constraint, or the tested key of one or several columns."""
    if declared:
        return 1.0, f"primary_key: true on {declared[0]}"
    for constraint in node.get("constraints") or []:
        if constraint.get("type") == "primary_key":
            return 1.0, "primary_key constraint"
    for name, column in (node.get("columns") or {}).items():
        if any(c.get("type") == "primary_key" for c in column.get("constraints") or []):
            return 1.0, f"primary_key constraint on {name}"
    if keys:
        return 1.0, _key_detail(keys)
    return 0.0, "no primary_key, constraint or tested key"


def _key_detail(keys: Sequence[str]) -> str:
    if not keys:
        return "no column is tested unique and not null, and no combination unique"
    columns = keys[0].split("+")
    return (
        f"{columns[0]} is tested unique and not null"
        if len(columns) == 1
        else f"{', '.join(columns)} are tested unique together"
    )


def _columns(node: Mapping[str, Any]) -> tuple[float, str]:
    columns = node.get("columns") or {}
    done = sum(1 for c in columns.values() if str(c.get("description") or "").strip())
    return _share(done, len(columns), "columns")


class _ForeignKeys:
    """Which foreign keys a model is asked to have tested, and which are.

    A mart is asked; a staging or intermediate model only passes a key on, so it
    is not (a project without those folders is asked of every model). A foreign
    key is a `*_id` column that ends in the tested key of a mart: an id no mart
    is keyed by has nothing to be tested against. It counts when the mart tests
    it, or when a model the mart takes the column from does, because the mart's
    values are then among the tested ones."""

    def __init__(
        self,
        models: Mapping[str, Mapping[str, Any]],
        tests: Mapping[str, Sequence[tuple[str, str | None, Mapping[str, Any]]]],
    ) -> None:
        self.models = models
        self.keys = {u: _key(tests.get(u, [])) for u in models}
        self.tested = {
            u: {c for n, c, _ in tests.get(u, []) if n == "relationships"}
            for u in models
        }
        layers = {u: model_layer(m.get("fqn") or []) for u, m in models.items()}
        self.asked = {u for u, layer in layers.items() if layer in (None, "marts")}
        self.targets = {
            key for u in self.asked for key in self.keys[u] if "+" not in key
        }

    def score(self, unique_id: str) -> tuple[float, str]:
        if unique_id not in self.asked:
            return 1.0, "the marts test the keys this model passes on"
        foreign = [
            name
            for name in (self.models[unique_id].get("columns") or {})
            if name.endswith("_id")
            and name not in self.keys[unique_id]
            and any(name == t or name.endswith(f"_{t}") for t in self.targets)
        ]
        if not foreign:
            return 1.0, "no column points at a mart's key"
        missing = [name for name in foreign if not self._covered(unique_id, name)]
        return (
            1 - len(missing) / len(foreign),
            f"{len(foreign) - len(missing)} of {len(foreign)} foreign keys are "
            "tested here or where they come from"
            + (f"; not {', '.join(missing)}" if missing else ""),
        )

    def _covered(self, unique_id: str, column: str) -> bool:
        seen: set[str] = set()
        queue = [unique_id]
        while queue:
            current = queue.pop()
            if current in seen or column not in (
                self.models.get(current, {}).get("columns") or {}
            ):
                continue
            seen.add(current)
            if column in self.tested[current]:
                return True
            queue += (self.models[current].get("depends_on") or {}).get("nodes") or []
        return False


def _grain(node: Mapping[str, Any]) -> tuple[float, str]:
    text = str(node.get("description") or "")
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    body = [line for line in lines if not HEADING.match(line)]
    if not body:
        return 0.0, "no description"
    if GRAIN.match(body[0]):
        return 1.0, "starts with the grain"
    return 0.0, "the description does not start with 'One row per ...'"


def _upstream(manifest: Manifest, start: Sequence[str]) -> set[str]:
    seen: set[str] = set()
    queue = list(start)
    nodes, sources = manifest.get("nodes", {}), manifest.get("sources", {})
    while queue:
        unique_id = queue.pop()
        if unique_id in seen:
            continue
        seen.add(unique_id)
        node = nodes.get(unique_id) or sources.get(unique_id) or {}
        queue += (node.get("depends_on") or {}).get("nodes") or []
    return seen


# --- the document ------------------------------------------------------------


def _metric_resources(
    root: Path, blocks: Sequence[AmlBlock], documentation: Documentation
) -> list[dict[str, Any]]:
    template = documentation.template("metric")
    resources, seen = [], set()
    for block in blocks:
        if block.kind != "dataset":
            continue
        for field in block.fields:
            if field.kind != "metric" or (block.name, field.name) in seen:
                continue
            seen.add((block.name, field.name))
            resources.append(_metric(root, block, field, template))
    return resources


def _metric(
    root: Path, block: AmlBlock, field: AmlField, template: Template
) -> dict[str, Any]:
    file = _relative(root, field.path)
    sections = metric_sections(field.description or "")

    def evaluate(section: Section) -> tuple[float, str]:
        if sections.get(section.name):
            return 1.0, "written"
        return 0.0, f"no **{section.name}:** line in the description"

    tags = field.tags
    points = POINTS["metric"]
    checks = _documentation("metric", template, tags, file, evaluate)
    team, detail = _team(tags)
    checks += [
        _check("ownership", "business_owner", 10, None, "app", None, "set in the app"),
        _check("ownership", "owning_team", 5, team, "git", file, detail),
        _check(
            "tests",
            "tests_pass",
            points["tests"],
            None,
            "measured",
            None,
            "measured by the runner",
        ),
        _check(
            "freshness",
            "inputs_fresh",
            points["freshness"],
            None,
            "measured",
            None,
            "measured by the runner",
        ),
    ]
    importance = next(iter(tags_of(field, "importance:")), None)
    tier = next(iter(tags_of(field, "tier:")), None)
    weight = (
        3
        if importance == "critical" or tier == "north_star"
        else 2
        if importance == "high" or tier == "guardrail"
        else 1
    )
    area = next((t.split(".")[0] for t in tags_of(field, "domain:")), None)
    return {
        "kind": "metric",
        "key": metric_node_id(block.name, field.name),
        "name": field.name,
        "label": field.label or field.name,
        "area": area,
        "weight": weight,
        "template_file": template.file,
        "checks": checks,
        "_critical": importance == "critical",
        "_dataset": block.name,
    }


def _dataset_resources(
    root: Path,
    blocks: Sequence[AmlBlock],
    documentation: Documentation,
    feeds: Mapping[str, int],
    domains: Mapping[str, Domain],
) -> list[dict[str, Any]]:
    template = documentation.template("dataset")
    models = {b.name: b for b in blocks if b.kind == "model"}
    resources = []
    for block in blocks:
        if block.kind != "dataset":
            continue
        file = _relative(root, block.path)
        dimensions = [
            f
            for source in (block, *(models[m] for m in block.models if m in models))
            for f in source.fields
            if f.kind == "dimension" and not f.hidden
        ]
        text = block.description or ""

        def evaluate(
            section: Section,
            text: str = text,
            dimensions: list[AmlField] = dimensions,
        ) -> tuple[float, str]:
            if section.id == "description":
                return (1.0, "written") if text.strip() else (0.0, "no description")
            if section.id == "dimensions_described":
                done = sum(1 for d in dimensions if (d.description or "").strip())
                return _share(done, len(dimensions), "dimensions")
            written = labelled(text, section.name)
            return (1.0, "written") if written else (0.0, f"no {section.name} section")

        points = POINTS["dataset"]
        team, detail = _domain_team(
            domains,
            [first_segment(d) for d in tag_domains(block.tags)],
            "domain: tag",
        )
        checks = _documentation("dataset", template, block.tags, file, evaluate)
        checks += [
            _check(
                "ownership",
                "owning_team",
                points["ownership"],
                team,
                "git",
                file,
                detail,
            ),
            _check(
                "tests",
                "tests_pass",
                points["tests"],
                None,
                "measured",
                None,
                "measured by the runner",
            ),
            _check(
                "freshness",
                "inputs_fresh",
                points["freshness"],
                None,
                "measured",
                None,
                "measured by the runner",
            ),
        ]
        resources.append(
            {
                "kind": "dataset",
                "key": dataset_node_id(block.name),
                "name": block.name,
                "label": block.label or block.name,
                "area": None,
                "weight": 2,
                "template_file": template.file,
                "checks": checks,
            }
        )
    return resources


def _model_resources(
    manifest: Manifest,
    blocks: Sequence[AmlBlock],
    documentation: Documentation,
    feeds: Mapping[str, int],
) -> list[dict[str, Any]]:
    template = documentation.template("model")
    declared: dict[str, list[str]] = {}
    for block in blocks:
        if block.kind == "model":
            declared.setdefault(block.name, []).extend(
                f.name for f in block.fields if f.primary_key
            )
    tests = _tests(manifest)
    project = (manifest.get("metadata") or {}).get("project_name")
    models = {
        unique_id: node
        for unique_id, node in sorted(manifest.get("nodes", {}).items())
        if node.get("resource_type") == "model"
        and (not project or node.get("package_name") == project)
    }
    foreign_keys = _ForeignKeys(models, tests)
    resources = []
    for unique_id, node in models.items():
        file = _node_file(node)
        attached = tests.get(unique_id, [])
        keys = _key(attached)

        def evaluate(
            section: Section,
            node: Mapping[str, Any] = node,
            keys: list[str] = keys,
        ) -> tuple[float, str]:
            if section.id == "grain":
                return _grain(node)
            if section.id == "columns_described":
                return _columns(node)
            if section.id == "primary_key_named":
                return _primary_key_named(
                    node, keys, declared.get(str(node["name"]), ())
                )
            text = str(node.get("description") or "")
            if not labelled(text, section.name):
                return 0.0, f"no {section.name} section"
            if section.id == "purpose" and repeats_grain(
                section_text(text, section.name), first_sentence(text)
            ):
                return 0.0, "the purpose only says again what one row is"
            return 1.0, "written"

        points = POINTS["model"]
        team, detail = _model_team(manifest, node)
        foreign, foreign_detail = foreign_keys.score(unique_id)
        layer = LAYER_TAGS.get(model_layer(node.get("fqn") or []) or "")
        tags = [*_node_tags(node), *([layer] if layer else [])]
        checks = _documentation("model", template, tags, file, evaluate)
        checks += [
            _check(
                "ownership",
                "owning_team",
                points["ownership"],
                team,
                "git",
                file,
                detail,
            ),
            _check(
                "tests",
                "key_tested",
                15,
                1.0 if keys else 0.0,
                "git",
                file,
                _key_detail(keys),
            ),
            _check(
                "tests", "foreign_keys_tested", 5, foreign, "git", file, foreign_detail
            ),
            _check(
                "tests",
                "tests_pass",
                15,
                None,
                "measured",
                None,
                "measured by the runner",
            ),
            _check(
                "freshness",
                "built_in_last_run",
                points["freshness"],
                None,
                "measured",
                None,
                "measured by the runner",
            ),
        ]
        name = str(node["name"])
        resources.append(
            {
                "kind": "model",
                "key": model_node_id(name),
                "name": name,
                "label": name,
                "area": None,
                "weight": 1 + feeds.get(unique_id, 0),
                "template_file": template.file,
                "checks": checks,
            }
        )
    return resources


def _pipeline_schedule(root: Path, schema: str) -> tuple[float, str]:
    """The pipeline `<name>` loads schema `raw_<name>`; its README says when in
    a `## Schedule` section (docs/standards/pipelines.md)."""
    name = schema.casefold().removeprefix("raw_")
    readme = root / "pipelines" / name / "README.md"
    if not schema.casefold().startswith("raw_") or not readme.is_file():
        return 0.0, f"no pipelines/{name}/README.md loads this source"
    text = readme.read_text(encoding="utf-8", errors="replace")
    found = re.search(r"(?im)^##[ \t]+Schedule[ \t]*\n+(?P<body>[^\n#]\S*)", text)
    if found is None:
        return 0.0, f"pipelines/{name}/README.md has no ## Schedule section"
    return 1.0, f"pipelines/{name}/README.md has a ## Schedule section"


def _source_resources(
    root: Path,
    manifest: Manifest,
    documentation: Documentation,
    feeds: Mapping[str, int],
    domains: Mapping[str, Domain],
) -> list[dict[str, Any]]:
    template = documentation.template("source")
    tests = _tests(manifest)
    project = (manifest.get("metadata") or {}).get("project_name")
    resources = []
    for unique_id, node in sorted(manifest.get("sources", {}).items()):
        if project and node.get("package_name") != project:
            continue
        file = _node_file(node)
        attached = tests.get(unique_id, [])
        keys = _key(attached)

        def evaluate(
            section: Section,
            node: Mapping[str, Any] = node,
        ) -> tuple[float, str]:
            if section.id == "description":
                filled = str(node.get("description") or "").strip()
                return (1.0, "written") if filled else (0.0, "no description")
            if section.id == "columns_described":
                return _columns(node)
            if section.id == "loader_and_schedule":
                return _pipeline_schedule(root, str(node.get("schema") or ""))
            text = str(node.get("description") or "")
            written = labelled(text, section.name)
            return (1.0, "written") if written else (0.0, f"no {section.name} section")

        freshness = node.get("freshness") or {}
        declared = any(
            isinstance(freshness.get(k), Mapping)
            and freshness[k].get("count") is not None
            for k in ("warn_after", "error_after")
        )
        points = POINTS["source"]
        team, detail = _domain_team(domains, own_domains(node), "meta.domain")
        checks = _documentation("source", template, _node_tags(node), file, evaluate)
        checks += [
            _check(
                "ownership",
                "owning_team",
                points["ownership"],
                team,
                "git",
                file,
                detail,
            ),
            _check(
                "tests",
                "key_tested",
                10,
                1.0 if keys else 0.0,
                "git",
                file,
                _key_detail(keys),
            ),
            _check(
                "tests",
                "tests_pass",
                10,
                None,
                "measured",
                None,
                "measured by the runner",
            ),
            _check(
                "freshness",
                "freshness_declared",
                10,
                1.0 if declared else 0.0,
                "git",
                file,
                "freshness target declared"
                if declared
                else "no warn_after or error_after",
            ),
            _check(
                "freshness",
                "loaded_within_target",
                25,
                None,
                "measured",
                None,
                "measured by the runner",
            ),
        ]
        schema = str(node.get("schema") or "")
        identifier = str(node.get("identifier") or node.get("name"))
        key = raw_table_node_id(schema, identifier)
        resources.append(
            {
                "kind": "source",
                "key": key,
                "name": f"{schema}.{identifier}",
                "label": f"{node.get('source_name')}.{node.get('name')}",
                "area": None,
                "weight": 1 + feeds.get(unique_id, 0),
                "template_file": template.file,
                "checks": checks,
            }
        )
    return resources


def _page_resources(
    root: Path, documentation: Documentation, *, count_blocks: bool
) -> list[dict[str, Any]]:
    """The reports: each page but a guide. One that answers for itself
    (metrics_book.page_about) is scored on its sections. With count_blocks,
    every page with blocks something is asked of has one check more
    (metrics_book.block_about). A page the templates ask nothing of is not
    scored."""
    template = documentation.template("page")
    block_template = documentation.template("block")
    resources = []
    for page in load_pages(root):
        if page.kind == "guide":
            continue
        file = f"pages/{page.path}.yml"
        tags = page_about.page_tags(page)
        rows = page_about.rows_of(page)

        answer = (
            block_about.quality_answer(page, block_template) if count_blocks else None
        )
        sections = template.sections if page_about.answers_for_itself(page) else ()
        if answer is not None:
            sections += (Section(BLOCK_CHECK, "Block answers"),)

        def evaluate(
            section: Section,
            rows: list[dict[str, str]] = rows,
            tags: list[str] = tags,
            answer: tuple[float, str] | None = answer,
        ) -> tuple[float, str]:
            if section.id == BLOCK_CHECK and answer is not None:
                return answer
            return page_about.answered(section, template, tags, rows)

        checks = _documentation(
            "page", replace(template, sections=sections), tags, file, evaluate
        )
        if not checks:
            continue
        resources.append(
            {
                "kind": "page",
                "key": f"page:{page.path}",
                "name": page.path,
                "label": page.title,
                "area": None,
                "weight": 1,
                "template_file": template.file,
                "checks": checks,
            }
        )
    return resources


def quality_document(
    root: Path,
    manifest: Manifest | None = None,
    *,
    build_sha: str | None = None,
    count_blocks: bool = False,
) -> dict[str, Any]:
    """The quality.json document of the project at root. `manifest` is dbt's;
    None means a project with no dbt models or sources.

    count_blocks adds each page's check of its blocks, for who reads the
    project's own files. The written document leaves it out: the api serves a
    page's score to everyone who may open the page, and a count over blocks
    would tell of one they may not see."""
    manifest = manifest or {}
    loaded = load_conventions(root)
    documentation = loaded.documentation if loaded else Documentation()
    # A broken access/domains.yml refuses, as a broken manifest does: scoring
    # every owner check 0 in silence would hide the error.
    domains = load_domains(root)
    semantic = root / "semantic"
    blocks = read_repo(semantic) if semantic.is_dir() else ()
    metrics = _metric_resources(root, blocks, documentation)
    # Q4: a model or source weighs 1 plus the critical metrics it feeds.
    critical: dict[str, set[str]] = {}
    for metric in metrics:
        if metric["_critical"]:
            critical.setdefault(metric["_dataset"], set()).add(metric["name"])
    project = (manifest.get("metadata") or {}).get("project_name")
    by_name = {
        node["name"]: unique_id
        for unique_id, node in manifest.get("nodes", {}).items()
        if node.get("resource_type") == "model"
        and (not project or node.get("package_name") == project)
    }
    fed: dict[str, set[str]] = {}
    for block in blocks:
        if block.kind != "dataset" or block.name not in critical:
            continue
        start = [by_name[m] for m in block.models if m in by_name]
        for unique_id in _upstream(manifest, start):
            fed.setdefault(unique_id, set()).update(critical[block.name])
    feeds = {unique_id: len(names) for unique_id, names in fed.items()}
    datasets = _dataset_resources(root, blocks, documentation, feeds, domains)
    models = _model_resources(manifest, blocks, documentation, feeds)
    sources = _source_resources(root, manifest, documentation, feeds, domains)
    pages = _page_resources(root, documentation, count_blocks=count_blocks)
    for metric in metrics:
        metric.pop("_critical")
        metric.pop("_dataset")
    return {
        "format": FORMAT,
        "core_version": __version__,
        "build_sha": build_sha,
        "shares": SHARES,
        "bands": BANDS,
        "templates": {
            type_: {
                "file": template.file,
                "sections": [
                    {
                        "id": s.id,
                        "name": s.name,
                        "required": s.required,
                        "applies_to": list(s.applies_to)
                        if isinstance(s.applies_to, tuple)
                        else s.applies_to,
                        "share": s.share,
                        "origin": s.origin,
                    }
                    for s in template.sections
                ],
            }
            for type_ in SHARES
            for template in [documentation.template(type_)]
        },
        "resources": [*metrics, *datasets, *models, *sources, *pages],
    }


def quality_json(
    root: Path, manifest: Manifest | None = None, *, build_sha: str | None = None
) -> str:
    """The document as ASCII-safe JSON, as the project build writes it."""
    return json.dumps(
        quality_document(root, manifest, build_sha=build_sha),
        ensure_ascii=True,
        separators=(",", ":"),
    )


def manifest_for(root: Path) -> Manifest:
    """dbt's manifest for the project: parsed, never compiled, since the score
    reads descriptions, tests and config. Empty for a project with no dbt."""
    from metrics_book.checks.domains import ManifestUnavailableError, dbt_manifest

    if not (root / DBT_PROJECT / "dbt_project.yml").is_file():
        return {}
    try:
        return dbt_manifest(root / DBT_PROJECT, compiled=False)
    except ManifestUnavailableError as error:
        raise refuse(
            codes.QUALITY_MANIFEST_UNAVAILABLE,
            f"dbt could not parse the project: {error}",
            field="transform/dbt_project.yml",
            value=str(error)[:200],
            suggestion="Run mb check --only dbt_rules to see dbt's error, fix it, "
            "or pass --manifest with a manifest.json from dbt parse.",
        ) from error
