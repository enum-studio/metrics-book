"""The datasets a project serves, with what the access policies decide on.

`mb build` bakes this into the api image as `catalog/datasets.json`. anfra 0.18.0
does not give a dataset's tags through `show`, so the api reads them from here,
and the reader is the one `mb check` uses on the same files.
"""

import json
import re
import subprocess
from collections.abc import Iterable, Mapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from metrics_book.assets import ASSETS
from metrics_book.project import (
    SCHEMA_BY_FILE,
    STACK_FILE,
    parse_stack,
    parse_yaml,
    validate,
)
from metrics_book.project.domains import (
    Domain,
    first_segment,
    load_domains,
    tag_domains,
)
from metrics_book.project.inputs import definition_inputs
from metrics_book.project.labels import access_tags
from metrics_book.project.syncs import FILE as SYNCS_FILE
from metrics_book.project.syncs import parse_syncs, safe_input
from metrics_book.project.warehouse_traits import SERVING_WAREHOUSE
from metrics_book.semantic_roots import SEMANTIC_FOLDER
from metrics_book.semantic_rules.aml import AmlReadError, read_repo
from metrics_book.semantic_rules.row_permissions import (
    physical_field,
    validate_row_policy_sources,
)
from metrics_book.semantic_rules.rules import (
    INSTEAD_LINE,
    MOVES_LINE,
    metric_sections,
)
from metrics_book.semantic_source import semantic_source_catalog

TEMPLATE_TAG_PREFIX = "template:"
SYNC_EXAMPLES_FILE = "demo/syncs.example.yml"


def dataset_catalog(project_root: Path) -> list[dict[str, object]]:
    """Each dataset under the project's semantic/, by name: its tags as written but
    without labels, which never reach the access policies, its template
    (`ecommerce@1` from `@tag('template:ecommerce@1')`) or None, its domain (the
    one `domain:` tag, or None when it has none or several) and that domain's
    `restricted` flag from access/domains.yml (false for a domain it does not
    declare, which the api refuses at start).

    A project with no semantic/ folder has no datasets. A file that cannot be read
    raises AmlReadError, and so does a dataset name that is defined twice; an
    invalid access/domains.yml raises ProjectError."""
    datasets: dict[str, dict[str, object]] = {}
    declared = load_domains(project_root)
    semantic = project_root / SEMANTIC_FOLDER
    blocks = read_repo(semantic) if semantic.is_dir() else ()
    validate_row_policy_sources(blocks)
    models = {block.name: block for block in blocks if block.kind == "model"}
    for block in blocks:
        if block.kind != "dataset":
            continue
        if block.name in datasets:
            raise AmlReadError(f"{block.path}: dataset {block.name} is defined twice")
        template = next(
            (
                tag.removeprefix(TEMPLATE_TAG_PREFIX)
                for tag in block.tags
                if tag.startswith(TEMPLATE_TAG_PREFIX)
            ),
            None,
        )
        domains = tag_domains(block.tags)
        domain = domains[0] if len(domains) == 1 else None
        datasets[block.name] = {
            "name": block.name,
            # What the access policies decide on: a label never reaches them.
            "tags": access_tags(block.tags),
            "template": template,
            "domain": domain,
            "restricted": domain in declared and declared[domain].restricted,
        }
        if block.row_rules:
            rules = []
            for qualified, attribute in block.row_rules:
                model, field = qualified.split(".")
                physical = physical_field(models, model, field)
                if model not in block.models or not physical:
                    raise AmlReadError(
                        f"{block.path}: row permission {qualified} needs a dataset "
                        "model dimension bound to a source column"
                    )
                table, column = physical
                rules.append(
                    {
                        "field": qualified,
                        "attribute": attribute,
                        "table": table,
                        "column": column,
                    }
                )
            joins = []
            # Only one column equal to one column: the plan checker proves nothing
            # else, so an interval or composite join leaves a plan unproved.
            for (
                source,
                source_field,
                target,
                target_field,
                active,
                _direction,
                relation,
            ) in block.equality_joins():
                left = physical_field(models, source, source_field)
                right = physical_field(models, target, target_field)
                if (
                    active
                    and left
                    and right
                    and source in block.models
                    and target in block.models
                ):
                    joins.append(
                        {
                            "from_table": left[0],
                            "from_column": left[1],
                            "to_table": right[0],
                            "to_column": right[1],
                        }
                    )
                    if relation == "-":
                        joins.append(
                            {
                                "from_table": right[0],
                                "from_column": right[1],
                                "to_table": left[0],
                                "to_column": left[1],
                            }
                        )
            datasets[block.name]["row_rules"] = rules
            if len(joins) > 256:
                raise AmlReadError(
                    f"{block.path}: use at most 256 row permission joins"
                )
            datasets[block.name]["row_joins"] = joins
    return [datasets[name] for name in sorted(datasets)]


def _sync_examples(project_root: Path) -> list[dict[str, object]]:
    path = safe_input(project_root, SYNC_EXAMPLES_FILE, optional=True)
    if not path.is_file():
        return []
    approved = (ASSETS / "demo_sync_examples.yml").read_bytes()
    if path.read_bytes() != approved:
        raise AmlReadError(
            f"{SYNC_EXAMPLES_FILE}: restore the shipped sample examples byte for byte"
        )
    document = parse_yaml(SYNC_EXAMPLES_FILE, approved.decode())
    validate(SYNC_EXAMPLES_FILE, document, SCHEMA_BY_FILE[SYNCS_FILE])
    dbt_path = safe_input(project_root, "transform/dbt_project.yml")
    package = parse_yaml("dbt_project.yml", dbt_path.read_text()).get("name")
    blocks = read_repo(project_root / SEMANTIC_FOLDER)
    model_names = {block.name for block in blocks if block.kind == "model"}
    examples: list[dict[str, object]] = []
    for sync in parse_syncs(document):
        _, model_package, model = sync.model.split(".")
        datasets = sorted(
            block.name
            for block in blocks
            if block.kind == "dataset" and model in block.models
        )
        if model_package != package or model not in model_names or not datasets:
            raise AmlReadError(
                f"{path}: example {sync.name} needs a project model "
                "in a published dataset"
            )
        examples.append(
            {
                "name": sync.name,
                "model": sync.model,
                "trigger": sync.trigger,
                "owner": sync.owner,
                "destination": sync.destination.adapter,
                "purpose": sync.purpose,
                "primary_key": list(sync.primary_key),
                "mappings": [
                    {"source": source, "target": target}
                    for source, target in sync.columns.items()
                ],
                "datasets": datasets,
            }
        )
    return examples


def compile_context(project_root: Path) -> bytes:
    """What anfra compiles for besides the AML: DuckDB, which serves every project,
    and the warehouse settings in stack.yml. anfra's version and the week's first
    day are in the api's compiler stamp, and the timezone is always UTC."""
    stack = project_root / STACK_FILE
    warehouse = (
        parse_stack(stack.read_text(), allow_missing_search=True).warehouse
        if stack.is_file()
        else None
    )
    return json.dumps(
        {
            "warehouse": SERVING_WAREHOUSE,
            "settings": dict(warehouse.settings) if warehouse else {},
        },
        sort_keys=True,
        default=str,
    ).encode()


def catalog_json(project_root: Path, *, anonymous: bool = False) -> str:
    """The file's text. ASCII preserves lookalike tags exactly in the image. A demo
    open without sign-in gets the sample's sync examples and no git history, whose
    commit subjects are the project's own words."""
    datasets = dataset_catalog(project_root)
    examples = _sync_examples(project_root) if anonymous else []
    source = semantic_source_catalog(
        project_root / SEMANTIC_FOLDER,
        compile_context=compile_context(project_root),
    )
    return json.dumps(
        {
            "semantic_source_digest": source.digest,
            **(
                {"dataset_digests": dict(source.dataset_digests)}
                if source.dataset_digests
                else {}
            ),
            **({"calendar_replay_version": 1} if source.fixed_calendar_source else {}),
            **({"text_fields": list(source.text_fields)} if source.text_fields else {}),
            "datasets": datasets,
            "metrics": metric_documentation(project_root, history=not anonymous),
            **({"sync_examples": examples} if examples else {}),
        },
        ensure_ascii=True,
        separators=(",", ":"),
    )


def who_may_see(root: Path, dataset: str) -> str:
    fallback = f"Decided by the project's policy for {dataset}"
    path = root / "access/policies/dataset.yaml"
    if not path.is_file():
        return fallback
    document = parse_yaml(str(path), path.read_text())
    policy = document.get("resourcePolicy", {})
    if set(document) - {"apiVersion", "resourcePolicy"}:
        return fallback
    if set(policy) - {"resource", "version", "rules", "importDerivedRoles"}:
        return fallback
    if policy.get("resource") != "dataset" or policy.get("version") != "default":
        return fallback
    # Other dataset policies can override this one. Their audience stays in Cerbos.
    for other in sorted(definition_inputs(root, "access/policies")):
        if other != path and other.suffix in (".yaml", ".yml", ".json"):
            extra = parse_yaml(str(other), other.read_text())
            if (
                "principalPolicy" in extra
                or extra.get("resourcePolicy", {}).get("resource") == "dataset"
            ):
                return fallback
    rules = policy.get("rules", [])
    applicable = [
        r for r in rules if set(r.get("actions", [])) & {"query", "describe", "*"}
    ]
    # A separate unconditional admin grant does not describe the business audience.
    applicable = [
        r
        for r in applicable
        if not (
            r.get("roles") == ["admin"]
            and set(r) <= {"actions", "effect", "roles", "name"}
            and r.get("effect") == "EFFECT_ALLOW"
        )
    ]
    if len(applicable) != 1:
        return fallback
    rule = applicable[0]
    if rule.get("effect") != "EFFECT_ALLOW" or set(rule) - {
        "actions",
        "effect",
        "roles",
        "derivedRoles",
        "condition",
        "name",
    }:
        return fallback
    if set(rule["actions"]) not in ({"describe", "query"}, {"*"}):
        return fallback
    roles = rule.get("roles", [])
    condition = rule.get("condition")
    if "derivedRoles" in rule:
        derived_path = root / "access/policies/dataset_readers.yaml"
        if not derived_path.is_file() or roles or condition:
            return fallback
        readers_document = parse_yaml(str(derived_path), derived_path.read_text())
        shipped = ASSETS / "project/access/policies"
        if document == parse_yaml(
            "dataset.yaml", (shipped / "dataset.yaml").read_text()
        ) and readers_document == parse_yaml(
            "dataset_readers.yaml", (shipped / "dataset_readers.yaml").read_text()
        ):
            return _domain_audience(root, dataset) or fallback
        if len(rule["derivedRoles"]) != 1:
            return fallback
        derived = readers_document["derivedRoles"]
        if policy.get("importDerivedRoles") != [derived.get("name")]:
            return fallback
        definitions = [
            d for d in derived["definitions"] if d["name"] == rule["derivedRoles"][0]
        ]
        if len(definitions) != 1 or set(definitions[0]) - {
            "name",
            "parentRoles",
            "condition",
        }:
            return fallback
        roles = definitions[0]["parentRoles"]
        condition = definitions[0].get("condition")
    if len(roles) != 1 or not re.fullmatch(r"[a-z][a-z0-9_]*|\*", roles[0]):
        return fallback
    words = (
        "Everyone signed in"
        if roles == ["*"]
        else f"People with the {_role_label(roles[0])} role"
    )
    if condition is None:
        return words
    match = condition.get("match", {})
    attribute = re.fullmatch(
        r"R\.attr\.([a-z][a-z0-9_]*) == P\.attr\.([a-z][a-z0-9_]*)",
        match.get("expr", ""),
    )
    if (
        set(condition) != {"match"}
        or set(match) != {"expr"}
        or not attribute
        or attribute[1] != attribute[2]
    ):
        return fallback
    return (
        f"{words}, when the dataset {attribute[1]} matches their "
        f"assigned {attribute[2]} attribute"
    )


def _role_label(role: str) -> str:
    return role.replace("_", " ").capitalize()


def _domain_audience(root: Path, dataset: str) -> str | None:
    """Who the shipped reader rules let read a dataset, from its declared domain:
    viewer when the domain is declared and not restricted, and its domain's
    viewer. A dataset without exactly one declared domain is admin's alone."""
    if not (root / SEMANTIC_FOLDER).is_dir():
        return None
    block = next(
        (
            block
            for block in read_repo(root / SEMANTIC_FOLDER)
            if block.kind == "dataset" and block.name == dataset
        ),
        None,
    )
    if block is None:
        return None
    declared = load_domains(root)
    domains = tag_domains(block.tags)
    domain = domains[0] if len(domains) == 1 and domains[0] in declared else None
    open_reader = domain is not None and not declared[domain].restricted
    anonymous = root / "access/anonymous.yml"
    if anonymous.is_file() and parse_yaml(str(anonymous), anonymous.read_text()) != {
        "version": 1,
        "roles": ["viewer"],
    }:
        return None
    roles = (
        (["viewer"] if open_reader else [])
        + ([f"{domain}_viewer"] if domain is not None else [])
        + ["admin"]
    )
    labels = [_role_label(role) for role in roles]
    return (
        "People with the "
        + (
            ", ".join(labels[:-1]) + " or " + labels[-1]
            if len(labels) > 1
            else labels[0]
        )
        + " role"
        + (
            " (and visitors, when anonymous access is on)"
            if open_reader and anonymous.is_file()
            else ""
        )
    )


def metric_documentation(
    root: Path, *, history: bool = True
) -> dict[str, dict[str, object]]:
    semantic = root / SEMANTIC_FOLDER
    blocks = read_repo(semantic) if semantic.is_dir() else ()
    metrics = {
        field.name: (block, field)
        for block in blocks
        if block.kind == "dataset"
        for field in block.fields
        if field.kind == "metric"
    }
    domains = load_domains(root)
    files = {_relative(root, field.path) for _, field in metrics.values()}
    commits = definition_history(root, files) if history else None
    edges: list[dict[str, Any]] = []
    roots: set[str] = set()
    for path in (
        *definition_inputs(root, f"{SEMANTIC_FOLDER}/metric_tree.yml"),
        *sorted(definition_inputs(root, f"{SEMANTIC_FOLDER}/metric_tree")),
    ):
        tree = parse_yaml(str(path), path.read_text())
        edges.extend(tree["edges"])
        roots.update(tree["roots"])
    # Prefer the additive decomposition when the tree also carries drivers.
    edges.sort(key=lambda edge: edge["operator"] != "sum")
    result: dict[str, dict[str, object]] = {}
    sections = {
        name: metric_sections(field.description or "")
        for name, (_, field) in metrics.items()
    }
    moves: dict[str, list[dict[str, object]]] = {name: [] for name in metrics}
    audiences = {
        block.name: who_may_see(root, block.name)
        + "".join(
            f". Rows require {field} to match the assigned {attribute} attribute"
            for field, attribute in block.row_rules
        )
        for block in blocks
        if block.kind == "dataset"
    }
    for name, (block, field) in metrics.items():
        parent = next(
            (e for e in edges if any(c["metric"] == name for c in e["children"])), None
        )
        own = next(
            (e for e in edges if e["parent"] == name and e["operator"] == "sum"), None
        )
        in_tree = (
            name in roots
            or parent is not None
            or any(e["parent"] == name for e in edges)
        )
        result[name] = {
            "dataset": block.name,
            "who_may_see": audiences[block.name],
            "where_it_sits": {
                "parent": parent["parent"] if parent else None,
                "siblings": [
                    c["metric"] for c in parent["children"] if c["metric"] != name
                ]
                if parent
                else [],
                "children": [
                    {
                        "metric": c["metric"],
                        "sign": c.get("sign", 1),
                        "dataset": metrics[c["metric"]][0].name,
                    }
                    for c in own["children"]
                ]
                if own
                else [],
            }
            if in_tree
            else None,
            "documentation": sections[name],
            "moves_with": moves[name],
            "use_instead": [
                {
                    "metric": match["metric"],
                    "dataset": metrics[match["metric"]][0].name,
                    "label": metrics[match["metric"]][1].label,
                    "reason": match["reason"],
                }
                for line in sections[name].get("Use instead", "").splitlines()
                if (match := INSTEAD_LINE.fullmatch(line.strip()))
                and match["metric"] in metrics
            ],
            "technical_owner": technical_owner(domains, block.tags),
            **(
                {"changes": commits.get(_relative(root, field.path), NO_CHANGES)}
                if commits is not None
                else {}
            ),
        }
    pairs: set[frozenset[str]] = set()
    for name in metrics:
        for line in sections[name].get("When it moves", "").splitlines():
            match = MOVES_LINE.fullmatch(line.strip())
            if match and match["metric"] in metrics:
                linked = match["metric"]
                pair = frozenset((name, linked))
                if pair in pairs:
                    continue
                pairs.add(pair)
                for source, target in ((name, linked), (linked, name)):
                    block, other = metrics[target]
                    moves[source].append(
                        {
                            "metric": target,
                            "dataset": block.name,
                            "label": other.label,
                            "importance": next(
                                (
                                    tag.removeprefix("importance:")
                                    for tag in other.tags
                                    if tag.startswith("importance:")
                                ),
                                "low",
                            ),
                            "direction": match["way"],
                            "reason": match["reason"],
                        }
                    )
    return result


NO_CHANGES: dict[str, object] = {"count": 0, "latest": None}
HISTORY_SECONDS = 60


def technical_owner(domains: Mapping[str, Domain], tags: Iterable[str]) -> str | None:
    """The owner `access/domains.yml` gives a dataset's domain, by the rule the
    quality score uses for dataset ownership: the first `domain:` tag's first
    segment, and only when every domain the dataset names is declared."""
    names = [first_segment(domain) for domain in tag_domains(tags)]
    if not names or any(name not in domains for name in names):
        return None
    return domains[names[0]].owner


def _relative(root: Path, path: Path) -> str:
    return path.resolve().relative_to(root.resolve()).as_posix()


def definition_history(
    root: Path, paths: Iterable[str]
) -> dict[str, dict[str, object]] | None:
    """The git history of each AML file that defines a metric, by its path
    relative to the project root: how many commits touched the file and the
    latest one's subject and committer date. A file's history stands in for
    its metric block's, which `git log -L` would read once per metric.

    None when git cannot say: no git, a project that is not its own repository
    (a folder inside another one, whose commits are that repository's), a
    shallow clone, whose counts would be wrong, or a log that fails or runs
    past HISTORY_SECONDS."""
    wanted = set(paths)

    def git(*arguments: str) -> str | None:
        try:
            completed = subprocess.run(
                ["git", "-c", "core.quotePath=false", *arguments],
                cwd=root,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                check=False,
                timeout=HISTORY_SECONDS,
            )
        except (OSError, subprocess.SubprocessError):
            return None
        return completed.stdout if completed.returncode == 0 else None

    top = git("rev-parse", "--show-toplevel")
    if top is None or Path(top.rstrip("\n")).resolve() != root.resolve():
        return None
    if git("rev-parse", "--is-shallow-repository") != "false\n":
        return None
    log = git(
        "log",
        "--relative",
        "--no-renames",
        "--name-only",
        # A subject can hold any byte but NUL, so NUL starts each commit.
        "--format=%x00%cI%x1f%s",
        "--",
        SEMANTIC_FOLDER,
    )
    if log is None:
        return None
    counts: dict[str, int] = {}
    latest: dict[str, dict[str, str]] = {}
    for entry in log.split("\x00")[1:]:
        head, _, names = entry.partition("\n")
        at, _, subject = head.partition("\x1f")
        try:
            at = _utc(at)
        except ValueError:
            continue
        for name in names.splitlines():
            if name not in wanted:
                continue
            counts[name] = counts.get(name, 0) + 1
            # The log runs newest first: the first commit seen is the latest.
            latest.setdefault(name, {"subject": subject, "at": at})
    return {
        name: {"count": count, "latest": latest[name]} for name, count in counts.items()
    }


def _utc(stamp: str) -> str:
    """A committer date as the api's timestamps read: UTC, ending in Z."""
    return (
        datetime.fromisoformat(stamp)
        .astimezone(UTC)
        .isoformat(timespec="seconds")
        .replace("+00:00", "Z")
    )
