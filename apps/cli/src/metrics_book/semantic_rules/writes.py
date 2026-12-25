"""Check write declarations against AML and each other's declared limits."""

import json
import math
import re
import sys
from collections.abc import Iterable, Sequence
from dataclasses import replace
from decimal import Decimal
from difflib import get_close_matches
from pathlib import Path
from typing import Any

from metrics_book.brand.check import CURRENCIES
from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.project import ProjectError
from metrics_book.project.action_handlers import (
    handler_path,
    handler_problems,
    load_handler,
    tests_path,
)
from metrics_book.project.action_kinds import (
    ActionLimits,
    ActionWaits,
    action_connections,
    action_deletes,
    action_does,
    action_from_row,
    action_steps,
    action_uses,
    starts_from_nothing,
)
from metrics_book.project.action_policies import (
    ALLOW,
    DENY,
    EVERYONE_LINES,
    FOLDER,
    PLACEHOLDER,
    TESTS,
    action_policy_files,
    everyone_fault,
    everyone_may_run,
    other_answers,
    read_action_policy,
    tested_answers,
    written_answers,
)
from metrics_book.project.action_questions import EVERYONE, for_everyone
from metrics_book.project.app_operations import app_documents
from metrics_book.project.assistant_tools import refused_code
from metrics_book.project.connection_operations import (
    connection_problems,
    operation_reads,
)
from metrics_book.project.connection_sign_in import ConnectionProblem, shape_problems
from metrics_book.project.domain_exposure import POLICIES, POLICIES_SUGGESTION
from metrics_book.project.metric_values import (
    expected_range,
    read_metric_values,
    resolve,
)
from metrics_book.project.owner_policies import (
    TEAM,
    matches_folders,
    owner_policy_gaps,
    owner_roles,
)
from metrics_book.project.policy_reads import (
    CORE_ATTRIBUTES,
    policy_attributes,
)
from metrics_book.project.policy_tags import load_policy_tags
from metrics_book.project.slack_channels import channel_targets, slack_channels
from metrics_book.project.syncs import origin_problem
from metrics_book.project.writes import (
    SCHEMAS,
    WriteDefinition,
    app_signing_key,
    connection_secret,
    read_writes,
)
from metrics_book.secrets.errors import SecretsError
from metrics_book.secrets.manifest import read_entries
from metrics_book.semantic_rules.aml import AmlBlock, AmlField
from metrics_book.semantic_rules.from_row import (
    app_rule,
    choice_rule,
    filled,
    held_choices,
    held_picks,
    held_tags,
    listed_by_apps,
    pick_rule,
    tagged_rule,
)
from metrics_book.semantic_rules.pages import datasets_holding
from metrics_book.semantic_rules.row_fill import names_of
from metrics_book.semantic_rules.rules import UNITS, Problem
from metrics_book.semantic_rules.terms import Document, read_document
from metrics_book.templates.library import MANIFEST as TEMPLATE_MANIFEST


def _bounds(number: float | Decimal) -> bool:
    """Whether a min or max can hold anything back."""
    try:
        return math.isfinite(number)
    except OverflowError:  # A whole number no double can hold.
        return False


def nearest(value: str, choices: Iterable[str], fallback: str) -> str:
    return next(
        iter(get_close_matches(value, sorted(choices), n=1, cutoff=0)), fallback
    )


PLAN_MODEL = "fct_planning_base__daily_targets"
# Tags a metric carries whether or not it takes a target, so carrying one says
# nothing about a list that leaves the metric out.
EVERY_METRIC_TAGS = {"domain", "owner"}


def split_plan_column(
    dataset: AmlBlock, models: dict[str, AmlBlock], breakdown: str
) -> str | None:
    """The plan contract dimension a breakdown's members join to, if the dataset
    has an active relationship from one to the breakdown's dimension."""
    target, _, target_field = breakdown.rpartition(".")
    for join in dataset.equality_joins():
        source, source_field, to_model, to_field, active = join[:5]
        if (
            active
            and source == PLAN_MODEL
            and (to_model, to_field) == (target, target_field)
            and any(f.name == source_field for f in models[PLAN_MODEL].fields)
        ):
            return source_field
    return None


def wider(action: dict[str, Any], record: dict[str, Any]) -> str | None:
    for key, fails in (
        ("type", action["type"] != record["type"]),
        (
            "required",
            record.get("required", False) and not action.get("required", False),
        ),
        (
            "max",
            "max" in record and ("max" not in action or action["max"] > record["max"]),
        ),
        (
            "min",
            "min" in record and ("min" not in action or action["min"] < record["min"]),
        ),
        (
            "options",
            "options" in record
            and not set(action.get("options", [])) <= set(record["options"]),
        ),
    ):
        if fails:
            return f"{key}: {json.dumps(record[key])}"
    return None


def follow_up_status(record: dict[str, Any]) -> bool:
    return any(
        field["name"] == "status"
        and field["type"] == "choice"
        and {"open", "done"} <= set(field["options"])
        for field in record["fields"]
    )


def target_metrics(blocks: Sequence[AmlBlock]) -> list[tuple[AmlBlock, AmlField]]:
    """The metrics `metrics: any` gives a target on an owner-edited type: every
    shown metric of one dataset, without the plans that read those targets. A
    name two datasets share is left out, since a record holds the bare name."""
    named: dict[str, list[tuple[AmlBlock, AmlField]]] = {}
    for block in blocks:
        for field in block.fields:
            if block.kind == "dataset" and field.kind == "metric":
                named.setdefault(field.name, []).append((block, field))
    return sorted(
        (
            found[0]
            for name, found in named.items()
            if len(found) == 1
            and not found[0][1].hidden
            and not name.startswith("plan_")
        ),
        key=lambda each: (each[0].name, each[1].name),
    )


def _problem(
    d: WriteDefinition,
    document: Document,
    code: str,
    field: str,
    value: object,
    rule: str,
    suggestion: str,
    severity: str = "error",
) -> Problem:
    where: list[str | int] = list(field.split("."))
    if len(where) > 1 and where[0] in ("fields", "allow"):
        name_key = "name" if where[0] == "fields" else "operation"
        for index, entry in enumerate(d.document[where[0]]):
            if entry[name_key] == where[1]:
                where[1] = index
                break
    line = document.problem(where, rule).line
    return Problem(
        d.path, line, rule, code, field, value, rule, suggestion, severity=severity
    )


def schema_findings(folder: str, document: Document) -> list[Problem]:
    """What a declaration's schema refuses, in the words of its own rules."""
    shapes = (
        shape_problems(document.value.get("auth"))
        if folder == "connections" and isinstance(document.value, dict)
        else {}
    )
    found: list[Problem] = []
    said: set[str] = set()
    for broken in document.schema_problems(SCHEMAS[folder]):
        shape = shapes.get(broken.field)
        if shape is None:
            found.append(
                replace(
                    broken,
                    code=refused_code(broken.field, broken.value, f"{folder}.invalid"),
                )
            )
        elif broken.field not in said:
            # Once, however many settings the method misses.
            said.add(broken.field)
            found.append(
                replace(
                    broken,
                    what=shape.rule,
                    code=f"{folder}.{shape.code}",
                    value=shape.value,
                    rule=shape.rule,
                    suggestion=shape.suggestion,
                )
            )
    return found


def connection_findings(d: WriteDefinition, document: Document) -> list[Problem]:
    """What a schema-valid connection gets wrong by itself, without the project."""
    doc = d.document
    unsound = connection_problems(d.name, doc)
    if problem := origin_problem(doc["origin"]):
        unsound.insert(
            0,
            ConnectionProblem(
                "origin_invalid",
                "origin",
                doc["origin"],
                problem,
                "https://crm.example.com",
            ),
        )
    if doc["kind"] != "http":
        unsound.insert(
            0,
            ConnectionProblem(
                "kind_unsupported",
                "kind",
                doc["kind"],
                "Only HTTP connections are supported",
                "http",
            ),
        )
    return [
        _problem(
            d,
            document,
            f"{d.folder}.{each.code}",
            each.field,
            each.value,
            each.rule,
            each.suggestion,
        )
        for each in unsound
    ]


def check_writes(
    root: Path,
    blocks: Sequence[AmlBlock],
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    exceptions: Exceptions | None = None,
) -> list[Problem]:
    definitions: dict[str, dict[str, WriteDefinition]] = {
        folder: {} for folder in SCHEMAS
    }
    found: list[Problem] = []
    documents: dict[Path, Document] = {}
    policy = root.parent / POLICIES / "team_alert.yaml"
    if (root.parent / "stack.yml").is_file() and not policy.is_file():
        found.append(
            Problem(
                policy,
                1,
                "Team alerts require the team_alert policy",
                "alerts.policies_outdated",
                "access.policies",
                "team_alert.yaml",
                "The reachable team alert API needs its Cerbos policy",
                "mb access policies sync --dry-run",
            )
        )

    def refuse(
        d: WriteDefinition,
        code: str,
        field: str,
        value: object,
        rule: str,
        suggestion: str,
        area: str | None = None,
        severity: str = "error",
    ) -> None:
        found.append(
            _problem(
                d,
                documents[d.path],
                f"{area or d.folder}.{code}",
                field,
                value,
                rule,
                suggestion,
                severity,
            )
        )

    for folder in SCHEMAS:
        for d in read_writes(root.parent, folder):
            document = read_document(d.path, d.source)
            documents[d.path] = document
            problems = schema_findings(folder, document)
            found += problems
            if not problems:
                definitions[folder][d.name] = d
    dimensions = {
        f"{b.name}.{f.name}": f
        for b in blocks
        for f in b.fields
        if f.kind == "dimension"
    }
    datasets = {b.name: b for b in blocks if b.kind == "dataset"}
    metrics = {
        f.name: b.name
        for b in datasets.values()
        for f in b.fields
        if f.kind == "metric"
    }
    metrics.update(
        {
            f"{b.name}.{f.name}": b.name
            for b in datasets.values()
            for f in b.fields
            if f.kind == "metric"
        }
    )
    records, connections = definitions["records"], definitions["connections"]

    def unknown(
        d: WriteDefinition, field: str, value: str, known: Iterable[str], kind: str
    ) -> bool:
        choices = set(known)
        if value in choices:
            return False
        refuse(
            d,
            f"unknown_{kind}",
            field,
            value,
            f"{field} must name an existing {kind.replace('_', ' ')}",
            nearest(
                value,
                choices,
                f"Declare a {kind.replace('_', ' ')} before referring to it.",
            ),
        )
        return True

    def permits(record: dict[str, Any], metric: str) -> bool:
        attach = record.get("attach")
        if not attach:
            return False
        allowed = attach["metrics"]
        return (
            allowed == "any"
            or metric in allowed
            or any(name.split(".")[-1] == metric.split(".")[-1] for name in allowed)
        )

    def qualified_metrics(names: list[str]) -> set[str]:
        return {
            name if "." in name else f"{metrics.get(name)}.{name}" for name in names
        }

    for folder in ("actions", "records"):
        for d in definitions[folder].values():
            names = [f["name"] for f in d.document["fields"]]
            for name in sorted({n for n in names if names.count(n) > 1}):
                refuse(
                    d,
                    "field_duplicate",
                    "fields",
                    name,
                    "Field names are unique within a definition",
                    f"Keep one field named {name}.",
                )
            for field in d.document["fields"]:
                for side in ("min", "max"):
                    if side in field and not _bounds(field[side]):
                        refuse(
                            d,
                            "field_bound",
                            f"fields.{field['name']}.{side}",
                            str(field[side]),
                            f"{side} is a finite number: .nan holds nothing back, "
                            "and the api takes neither .nan nor .inf",
                            f"Write a number, or leave {side} out.",
                        )
                if "min" in field and "max" in field and field["min"] > field["max"]:
                    refuse(
                        d,
                        "field_limits",
                        f"fields.{field['name']}.min",
                        field["min"],
                        "min must not exceed max",
                        f"Set min to at most {field['max']}.",
                    )
            if "entity" in d.document:
                unknown(d, "entity", d.document["entity"], dimensions, "dimension")

    def primary_keys(entity: str) -> list[str]:
        field = dimensions.get(entity)
        if field is None:
            return []
        model = field.model or field.owner
        return sorted(
            name
            for name, field in dimensions.items()
            if field.owner == model and field.primary_key
        )

    metric_fields = {
        f.name: (b, f)
        for b in datasets.values()
        for f in b.fields
        if f.kind == "metric"
    }

    def bound_fields(metric: str, key: str) -> list[str]:
        """The fields a breakdown key binds to in every dataset holding the metric."""
        name = metric.rsplit(".", 1)[-1]
        fields: set[str] = set()
        for b in datasets.values():
            for f in b.fields:
                if f.kind != "metric" or f.name != name:
                    continue
                resolved = resolve(values, b.name, f"{b.name}.{f.name}").values
                breakdowns = resolved["breakdowns"]
                if isinstance(breakdowns, dict) and key in breakdowns:
                    fields.add(str(breakdowns[key]))
        return sorted(fields)

    def tag_values(field: AmlField, key: str) -> list[str]:
        return [
            tag.split(":", 1)[1]
            for tag in field.tags
            if tag.startswith(f"{key}:") and len(tag) > len(key) + 1
        ]

    by_folder = (root.parent / TEMPLATE_MANIFEST).is_file() or matches_folders(
        root.parent
    )

    def one_owner(d: WriteDefinition, keys: list[str], field: AmlField) -> list[str]:
        """The teams the metric's owner tags name, refused when there are two."""
        owners = sorted({team for key in keys for team in tag_values(field, key)})
        if len(owners) > 1:
            tags = ", ".join(f"@tag('{keys[0]}:{team}')" for team in owners)
            refuse(
                d,
                "several_owner_tags",
                "attach.metrics",
                owners,
                f"Every listed metric carries one {keys[0]}: tag, so one "
                f"team sets its budget; {field.name} names {len(owners)}",
                f"Keep one of {tags} on {field.name}, naming the team that "
                "sets it, and remove the others.",
                area="budgets",
            )
        for team in owners:
            # Policies that match a team by its whole name read a flat team
            # however it is spelt, so a project that keeps them keeps its tags.
            if not TEAM.fullmatch(team) and ("." in team or by_folder):
                refuse(
                    d,
                    "owner_tag_invalid",
                    "owners_from",
                    team,
                    "An owner tag names a team in lower case words joined by single "
                    "underscores, with a dot between folders. A role spells that dot "
                    "as two underscores, so any other spelling could name another "
                    f"folder's role, and gives {field.name} to admin alone",
                    f"Rename the team on {field.name}'s tag, such as "
                    f"@tag('{keys[0]}:sales.orders').",
                    area="budgets",
                )
        return owners

    def check_owned(
        d: WriteDefinition,
        known: dict[str, tuple[AmlBlock, AmlField]],
    ) -> None:
        """A type whose owners come from a metric tag, such as budget: every
        listed metric names its team, has a plan metric and sums over days, and
        no unlisted metric carries the tag. With `metrics: any`, every metric
        takes a target, read from its record: one without the tag is admin's to
        set, and one that does not sum takes a level, so neither is refused."""
        doc = d.document
        keys: list[str] = doc["owners_from"]
        listed = doc["attach"]["metrics"]
        if listed == "any":
            for _, field in sorted(known.values(), key=lambda each: each[1].name):
                one_owner(d, keys, field)
            return
        names = {name.rsplit(".", 1)[-1] for name in listed}
        teams = sorted(
            {
                team
                for _, field in known.values()
                for key in keys
                for team in tag_values(field, key)
            }
        )
        for name in listed:
            found = known.get(name.rsplit(".", 1)[-1])
            if found is None:
                continue
            block, field = found
            if not one_owner(d, keys, field):
                refuse(
                    d,
                    "no_owner_tag",
                    "attach.metrics",
                    name,
                    f"Every listed metric carries a {keys[0]}: tag naming the "
                    "team whose <team>_budget_owner role sets it",
                    (
                        f"Tag {field.name} @tag('{keys[0]}:{teams[0]}')"
                        + (f"; teams in use: {', '.join(teams)}." if teams else ".")
                        if teams
                        else f"Tag {field.name} @tag('{keys[0]}:finance'), "
                        "naming the team that sets it."
                    ),
                    area="budgets",
                )
            if f"plan_{field.name}" not in known:
                refuse(
                    d,
                    "no_plan_metric",
                    "attach.metrics",
                    name,
                    "Every listed metric has plan_<metric> in the semantic layer",
                    f"Add plan_{field.name} and plan_variance_of_{field.name} to "
                    f"{block.name}, or remove {name} from attach.metrics.",
                    area="budgets",
                )
            rollups = [
                tag.split(":", 1)[1] for tag in field.tags if tag.startswith("rollup:")
            ]
            if rollups != ["sum"]:
                refuse(
                    d,
                    "not_additive",
                    "attach.metrics",
                    rollups[0] if rollups else None,
                    f"Every listed metric sums over days (rollup:sum); {name} "
                    "cannot be spread evenly over a period's days",
                    f"Remove {name} from attach.metrics, or set attach.metrics: "
                    "any, where a metric that does not sum takes a target level.",
                    area="budgets",
                )
        for key in keys:
            if key in EVERY_METRIC_TAGS:
                continue
            for _, field in sorted(known.values(), key=lambda each: each[1].name):
                if field.name in names or not tag_values(field, key):
                    continue
                refuse(
                    d,
                    "owner_tag_unlisted",
                    "attach.metrics",
                    field.name,
                    f"A metric with a {key}: tag is listed in attach.metrics",
                    f"Add {field.name} to attach.metrics, or remove its {key}: tag.",
                    area="budgets",
                )

    models_by_name = {b.name: b for b in blocks if b.kind == "model"}
    plan_model = models_by_name.get(PLAN_MODEL)
    values = read_metric_values(root)
    for definition in records.values():
        document = definition.document
        attached = document.get("attach", {}).get("metrics", [])
        for metric, requested in document.get("split_by", {}).items():
            field_name = f"split_by.{metric}"
            if attached != "any" and metric not in attached:
                refuse(
                    definition,
                    "split_unlisted",
                    field_name,
                    metric,
                    "A split_by metric is listed in attach.metrics",
                    f"Add {metric} to attach.metrics, or remove {field_name}.",
                    area="budgets",
                )
                continue
            entry = metric_fields.get(metric.rsplit(".", 1)[-1])
            if entry is None:
                continue  # The attached metric's unknown-reference refusal names it.
            block, field = entry
            dataset = values.get("datasets", {}).get(block.name, {})
            breakdowns = dataset.get("breakdowns", {})
            override = values.get("metrics", {}).get(f"{block.name}.{field.name}", {})
            offered = sorted(
                set(breakdowns) & set(override.get("breakdowns", breakdowns))
            )
            planned = {
                key: split_plan_column(block, models_by_name, breakdowns[key])
                for key in offered
            }
            for dimension in requested:
                # The API refuses a row-limited reader's budget read when the
                # catalog nodes of one metric bind the key to different fields.
                bound = bound_fields(metric, dimension)
                if len(bound) > 1:
                    refuse(
                        definition,
                        "split_binding_conflict",
                        field_name,
                        ", ".join(bound),
                        f"A split key binds to one field in every dataset that "
                        f"holds {metric}; {dimension} binds to {len(bound)}",
                        f"Bind the breakdown {dimension} of {metric} to the same "
                        "model field in every dataset that holds it, in "
                        "metric_values.yml, or remove the split key.",
                        area="budgets",
                    )
                    continue
                if dimension in offered:
                    # Under `any` a target is read from its record, so only a
                    # metric with a plan needs the plan to carry the split.
                    if (
                        plan_model is None
                        or planned[dimension]
                        or (
                            attached == "any"
                            and f"plan_{field.name}" not in metric_fields
                        )
                    ):
                        continue
                    carried = sorted(key for key, column in planned.items() if column)
                    refuse(
                        definition,
                        "split_not_in_plan",
                        field_name,
                        dimension,
                        f"{metric} can split only by a key the plan contract "
                        f"({PLAN_MODEL}) carries: an active relationship from "
                        f"a {PLAN_MODEL} dimension to the breakdown's dimension "
                        f"in {block.name}",
                        f"Use one of: {', '.join(carried)}."
                        if carried
                        else f"Remove {field_name}; the plan contract carries no "
                        f"key for this metric. Or relate a {PLAN_MODEL} "
                        f"dimension to {breakdowns[dimension]} in {block.name}.",
                        area="budgets",
                    )
                    continue
                refuse(
                    definition,
                    "split_not_a_dimension",
                    field_name,
                    dimension,
                    f"{metric} can split only by its metric_values.yml breakdown keys",
                    f"Use one of: {', '.join(offered)}."
                    if offered
                    else f"Remove {field_name}; this metric offers no breakdowns.",
                    area="budgets",
                )

    by_entity: dict[str, list[WriteDefinition]] = {}
    for d in records.values():
        if "entity" in d.document:
            by_entity.setdefault(d.document["entity"], []).append(d)
    for entity, types in by_entity.items():
        keys = sorted({d.document["key"] for d in types})
        if len(keys) < 2:
            continue
        common = nearest(keys[0], set(keys) & set(primary_keys(entity)), keys[0])
        for d in types:
            if d.document["key"] != common:
                refuse(
                    d,
                    "entity_key_conflict",
                    "key",
                    keys,
                    f"Record types on {entity} must share one key",
                    nearest(d.document["key"], [common], common),
                )

    for d in records.values():
        doc = d.document
        if "attach" in doc:
            attach = doc["attach"]
            if attach["metrics"] != "any":
                for metric in attach["metrics"]:
                    unknown(d, "attach.metrics", metric, metrics, "metric")
            for dim in attach.get("narrow_by", []):
                unknown(d, "attach.narrow_by", dim, dimensions, "dimension")
            if "owners_from" in doc:
                check_owned(d, metric_fields)
            # A template ships no policies: the project it is installed into
            # supplies them and is checked with its own.
            if (
                doc.get("edit") == "owner"
                and not (root.parent / TEMPLATE_MANIFEST).is_file()
                and (
                    gaps := owner_policy_gaps(
                        root.parent,
                        nested=any(
                            "." in team
                            for _, field in metric_fields.values()
                            for key in doc.get("owners_from", [])
                            for team in tag_values(field, key)
                        ),
                    )
                )
            ):
                refuse(
                    d,
                    "policies_outdated",
                    "edit",
                    gaps,
                    f"{d.name} is written by its metric's owners (edit: owner), "
                    f"but {POLICIES} lacks the budget_owner role, its rule's "
                    "output or the writers rule's exclusion of edit: owner, or "
                    "matches no role on a metric's folder, so "
                    "no owner write is decided as the core decides it",
                    POLICIES_SUGGESTION,
                    area="budgets",
                )
        else:
            entity, key = doc["entity"], doc["key"]
            if (
                unknown(d, "key", key, dimensions, "dimension")
                or entity not in dimensions
            ):
                continue
            model = dimensions[entity].model or dimensions[entity].owner
            keys = primary_keys(entity)
            key_field = dimensions[key]
            other_model = (key_field.model or key_field.owner) != model
            if other_model or not key_field.primary_key:
                refuse(
                    d,
                    "key_other_model" if other_model else "key_not_unique",
                    "key",
                    key,
                    "The key must be a primary key dimension in the entity's AML model",
                    nearest(
                        key, keys, f"Declare a primary_key: true dimension in {model}."
                    ),
                )

    declared_secrets: set[str] | None = set()
    app_actions = [
        d for d in definitions["actions"].values() if "app" in d.document["target"]
    ]
    if connections or app_actions:
        manifest = root.parent / "secrets.yml"
        try:
            declared_secrets = (
                {secret.name for secret in read_entries(manifest)}
                if manifest.is_file()
                else None
            )
        except SecretsError:
            declared_secrets = None
        if declared_secrets is None:
            for d in connections.values():
                refuse(
                    d,
                    "secrets_invalid",
                    "secret_names",
                    "invalid" if manifest.is_file() else "missing",
                    "Connection secret names require a valid secrets.yml manifest",
                    "Create or correct secrets.yml using names only, "
                    "with used_by: [jobs].",
                )
    for d in connections.values():
        doc = d.document
        found += connection_findings(d, documents[d.path])
        if "query" in doc.get("auth", {}):
            refuse(
                d,
                "key_in_address",
                "auth.query",
                doc["auth"]["query"]["name"],
                "A key in the address can end up in the service's own logs",
                "Send it in a header under auth.headers if the service takes one.",
                severity="warning",
            )
        for name in doc["secret_names"]:
            if (
                connection_secret(d.name, name)
                and declared_secrets is not None
                and name not in declared_secrets
            ):
                refuse(
                    d,
                    "secret_undeclared",
                    "secret_names",
                    name,
                    "Every connection secret name is declared in secrets.yml",
                    f"Declare {name} in secrets.yml with used_by: [jobs].",
                )
        operation_names = [entry["operation"] for entry in doc["allow"]]
        for name in sorted(
            {n for n in operation_names if operation_names.count(n) > 1}
        ):
            refuse(
                d,
                "operation_duplicate",
                "allow.operation",
                name,
                "Operation names are unique in a connection",
                f"Keep one operation named {name}.",
            )

    for name, d in records.items():
        if d.document["edit"] != "owner":
            continue
        # The tab and `mb budgets` set targets through this one action, whatever
        # other action, such as an approval, writes the type too.
        setter = definitions["actions"].get("set_budget")
        # `owners` in the file says what is meant, false included.
        if (
            setter is None
            or setter.document["target"].get("records") != name
            or "owners" in setter.document
        ):
            continue
        attached = d.document.get("attach", {}).get("metrics", [])
        owned = (
            [field for _, field in target_metrics(blocks)]
            if attached == "any"
            else [
                metric_fields[metric.rsplit(".", 1)[-1]][1]
                for metric in attached
                if metric.rsplit(".", 1)[-1] in metric_fields
            ]
        )
        closed = {
            role
            for field in owned
            for key in d.document.get("owners_from", [])
            for team in tag_values(field, key)
            for role in owner_roles(team)
        }.difference(setter.document["roles"])
        if closed:
            refuse(
                setter,
                "owner_cannot_run",
                "roles",
                sorted(closed),
                f"The owners of {name} records can run set_budget, which sets them",
                "Add owners: true so every owner can run it, or owners: false "
                "to keep it for its roles.",
                area="budgets",
                severity="warning",
            )

    def check_uses(
        d: WriteDefinition, does: str | None, operations: dict[str, dict[str, Any]]
    ) -> None:
        """Every operation the action may call is on a connection of its own and,
        for a read, reads."""
        target = d.document["target"]
        own = action_connections(d.document)
        uses = action_uses(d.document)
        if "operation" in target and (own[0], target["operation"]) not in uses:
            refuse(
                d,
                "unknown_operation",
                "uses",
                target["operation"],
                "uses lists the operation in target too",
                f"Add {target['operation']} to uses, or remove uses.",
            )
        for connection, operation in uses:
            listed = "uses" in d.document
            field = "uses" if listed else "target.operation"
            allow = (
                connections[connection].document["allow"]
                if connection in connections
                else []
            )
            entry = next((e for e in allow if e["operation"] == operation), None)
            if does == "read" and entry is not None and not operation_reads(entry):
                refuse(
                    d,
                    "read_writes",
                    field,
                    operation,
                    "An action with does: read uses only operations that read: a GET, "
                    f"or a POST with reads: true. {connection}.{operation} is a "
                    f"{entry['method']}",
                    f"If {operation} changes nothing at the service, "
                    + (
                        "remove reads: false from it"
                        if entry["method"] == "GET"
                        else "add reads: true to it"
                    )
                    + f" in connections/{connection}.yml. Otherwise say what the "
                    "action does: create, update or delete.",
                )
            if connection not in own:
                refuse(
                    d,
                    "unknown_operation",
                    field,
                    f"{connection}.{operation}",
                    f"An action uses operations of its own connection, "
                    f"{', '.join(own)}",
                    f"Remove {connection}.{operation} from uses."
                    if "handler" not in target
                    else f"Remove {connection}.{operation} from uses, or add "
                    f"{connection} to connections in target.",
                )
            elif listed:
                unknown(d, field, operation, operations[connection], "operation")
        for connection in own if "handler" in target else ():
            if connection in connections and connection not in {c for c, _ in uses}:
                refuse(
                    d,
                    "unknown_connection",
                    "target.connections",
                    connection,
                    "A handler's connection has an operation under uses",
                    f"Add an operation of {connection} to uses, or remove it here.",
                )
        if does != "read":
            check_it_writes(d, does, own, uses)

    def check_it_writes(
        d: WriteDefinition,
        does: str | None,
        own: tuple[str, ...],
        uses: tuple[tuple[str, str], ...],
    ) -> None:
        """An action that changes something calls an operation that writes. A
        handler may call everything it uses and writes no record of ours; any
        other action sends the one operation in target and nothing else."""
        target = d.document["target"]
        handler = "handler" in target
        called = uses if handler else ((own[0], target.get("operation")),)
        entries = [
            (connection, entry)
            for connection, operation in called
            if connection in connections
            for entry in connections[connection].document["allow"]
            if entry["operation"] == operation
        ]
        if len(entries) != len(called) or not all(
            operation_reads(entry) for _, entry in entries
        ):
            return
        named = ", ".join(f"{c}.{entry['operation']}" for c, entry in entries)
        ways = " or ".join(
            (
                "add reads: false to "
                if entry["method"] == "GET"
                else "take reads: true off "
            )
            + f"{entry['operation']} in connections/{c}.yml"
            for c, entry in entries
        )
        only = (
            f"all it uses only reads: {named}"
            if handler
            else f"the one it sends only reads: {named}"
        )
        missing = (
            "add the operation that writes to uses"
            if handler
            else "name the operation that writes in target"
        )
        refuse(
            d,
            "write_reads",
            "uses" if handler else "target.operation",
            named if handler else target.get("operation"),
            f"An action with does: {does} changes something, so it must use at least "
            f"one operation that writes, and {only}",
            f"If it does change something at the service, {ways}, or {missing}. If "
            "it only reads, say does: read in the action.",
        )

    def check_row(d: WriteDefinition, field: dict[str, Any]) -> None:
        """`of` is the key of a model that a dataset holds, `label` names its rows."""
        at = f"fields.{field['name']}"
        key = field["of"]
        keys = {name for name, each in dimensions.items() if each.primary_key}
        if key not in keys or not datasets_holding(blocks, key):
            refuse(
                d,
                "row_of_invalid",
                f"{at}.of",
                key,
                "of names the primary_key dimension of a model that a dataset holds",
                nearest(key, keys - {key}, "Declare primary_key: true on the key."),
            )
            return
        model = key.split(".")[0]
        own = {name for name in dimensions if name.split(".")[0] == model}
        label = field.get("label")
        if label is not None and label not in own:
            refuse(
                d,
                "row_of_invalid",
                f"{at}.label",
                label,
                f"label names a dimension of {model}, the model of of",
                nearest(label, own - {key}, "Leave label out."),
            )
            return
        # The form finds a row with `contains`, which only a text answers.
        searched = label or key
        if dimensions[searched].type not in (None, "text"):
            texts = {name for name in own if dimensions[name].type == "text"}
            refuse(
                d,
                "row_of_invalid",
                f"{at}.label",
                searched,
                "The form searches rows by their label, or by their key without "
                "one, and only a text can be searched",
                nearest(label or key, texts, f"Add a text dimension to {model}."),
            )

    def check_options_from(d: WriteDefinition, field: dict[str, Any]) -> None:
        """A read the api can run when the form opens, with one table of choices."""
        at = f"fields.{field['name']}.options_from"
        given = field["options_from"]
        wanted = {"action": given} if isinstance(given, str) else given
        name = wanted["action"]

        def no(rule: str, suggestion: str, value: str = name) -> None:
            refuse(d, "options_from_invalid", at, value, rule, suggestion)

        reads = {
            each.name: each.document
            for each in definitions["actions"].values()
            if each.document.get("does") == "read" and each.name != d.name
        }
        if name not in reads:
            no(
                "options_from names another action of this project with does: read",
                nearest(name, reads, "Declare an action with does: read first."),
            )
            return
        read = reads[name]
        doc = d.document
        if "records" in doc["target"] or for_everyone(doc):
            no(
                "options_from belongs to an action on a connection or an app, run "
                "by named roles",
                "Write the choices under options.",
            )
        elif read.get("entity") not in (None, doc.get("entity")):
            no(
                "The read starts from nothing or from the entity of this action",
                "Give both actions the same entity, or remove it from the read.",
            )
        elif any(each.get("required") for each in read["fields"]):
            no(
                f"The read runs when the form opens, so {name} has no required field",
                "Remove required: true from its fields.",
            )
        elif "from_row" in read:
            no(
                f"The read runs before anybody confirms a row, so {name} has no "
                "from_row",
                "Remove from_row from the read.",
            )
        elif any("options_from" in each for each in read["fields"]):
            no(
                f"{name} takes options_from itself, and a chain is not followed",
                "Write the read's choices under options.",
            )
        else:
            tables = [
                each for each in read.get("result", ()) if each["type"] == "table"
            ]
            if len(tables) != 1:
                no(
                    f"{name} gives back one result of type table, the choices",
                    "Declare one result with type: table.",
                )
                return
            columns = [each["name"] for each in tables[0]["columns"]]
            for part in ("value", "label"):
                column = wanted.get(part)
                if column is not None and column not in columns:
                    no(
                        f"{part} names a column of the table of {name}",
                        nearest(column, columns, "Declare the column."),
                        column,
                    )

    def check_list(d: WriteDefinition, field: dict[str, Any]) -> None:
        """Several choices reach a service in a JSON body only."""
        name = field["name"]
        doc = d.document
        target = doc["target"]

        def no(part: str, value: object, rule: str, suggestion: str) -> None:
            refuse(d, "list_invalid", f"fields.{name}.{part}", value, rule, suggestion)

        if "records" in target:
            no(
                "type",
                "list",
                "A record has no list field, so an action on a record takes none",
                "Use type: choice, or send it with an action on a connection.",
            )
            return
        options = field.get("options")
        least = field.get("min", 1 if field.get("required") else 0)
        most = field.get("max", min(len(options or ()) or 50, 50))
        if least > most or (options is not None and least > len(options)):
            no(
                "min",
                least,
                "min is at most max and at most the number of options",
                f"Set min to at most {min(most, len(options or ()) or most)}.",
            )
        for connection, operation in operations_of(doc):
            path = operation.get("path", "")
            if f"{{{name}}}" in path:
                no(
                    "type",
                    "list",
                    f"A list goes in a JSON body, never in the path of {connection}",
                    f"Remove {{{name}}} from the path, or use type: choice.",
                )

    def operations_of(doc: dict[str, Any]) -> list[tuple[str, dict[str, Any]]]:
        """Each operation the action may call whose file is there, by connection."""
        target = doc["target"]
        if "app" in target:
            try:
                declared = app_documents(root.parent)
            except ProjectError:
                return []  # The apps check names what is wrong with the file.
            found = declared.get(target["app"], {}).get("operations", {})
            entry = found.get(target.get("operation"))
            return [(target["app"], entry)] if entry is not None else []
        return [
            (connection, entry)
            for connection, name in action_uses(doc)
            if (file := connections.get(connection)) is not None
            for entry in file.document["allow"]
            if entry["operation"] == name
        ]

    def check_picks(d: WriteDefinition) -> None:
        for name, key, held in held_picked(d) if tags else ():
            refuse(
                d,
                "row_of_tagged",
                f"fields.{name}.of",
                key,
                *pick_rule(key, held, d.document["target"]),
            )
        for name, column, held in held_fetched(d):
            refuse(
                d,
                "options_from_tagged",
                f"fields.{name}.options_from",
                column,
                *choice_rule(column, held, d.document["target"]),
            )
        for field in d.document["fields"]:
            if field["type"] == "list":
                check_list(d, field)
            if field["type"] == "row":
                check_row(d, field)
                if for_everyone(d.document):
                    refuse(
                        d,
                        "row_of_invalid",
                        f"fields.{field['name']}.of",
                        field["of"],
                        "A row is picked by a person with named roles, never under "
                        "roles: everyone",
                        "Use type: text, or name the roles.",
                    )
            elif "options_from" in field:
                check_options_from(d, field)

    def held_picked(d: WriteDefinition) -> list[tuple[str, str, str]]:
        """None where an app's file cannot be read: its own check says so."""
        try:
            return [
                each
                for each in held_picks(root.parent, blocks, d.document)
                if each[1] in dimensions
            ]
        except ProjectError:
            return []

    def held_fetched(d: WriteDefinition) -> list[tuple[str, str, str]]:
        """As held_picked, for the choices of a read."""
        try:
            return list(held_choices(root.parent, d.document))
        except ProjectError:
            return []

    def check_reserved(d: WriteDefinition) -> None:
        if any(field["name"] == "entity_key" for field in d.document["fields"]):
            refuse(
                d,
                "field_reserved",
                "fields.entity_key",
                "entity_key",
                "entity_key is the row's key, so no field takes that name",
                "Rename the field.",
            )

    def check_app(d: WriteDefinition) -> None:
        """The operation is one that the app's file declares, and its key has a name."""
        name, operation = (d.document["target"][key] for key in ("app", "operation"))
        key = app_signing_key(name)
        if declared_secrets is not None and key not in declared_secrets:
            refuse(
                d,
                "secret_undeclared",
                "target.app",
                key,
                "What is sent to an app is signed, and the name of its key is "
                "declared in secrets.yml",
                f"Declare {key} in secrets.yml with used_by: [jobs]. Its value is "
                "whsec_ and base64, as Standard Webhooks writes one.",
            )
        try:
            apps = app_documents(root.parent)
        except ProjectError:
            return  # The apps check names what is wrong with the file.
        if unknown(d, "target.app", name, apps, "app"):
            return
        operations = apps[name].get("operations", {})
        if unknown(d, "target.operation", operation, operations, "operation"):
            return
        listed = apps[name].get("actions")
        if listed is not None and d.name not in listed:
            refuse(
                d,
                "app_unlisted",
                "target.app",
                name,
                f"apps/{name}.yml lists the actions its page may ask for, and this "
                "one on its own operation is not among them",
                f"Add {d.name} under actions in apps/{name}.yml.",
            )

    def check_handler(d: WriteDefinition) -> None:
        """The handler's file, read and not run: `mb actions test` runs it."""
        name = d.document["target"]["handler"]
        limits = ActionLimits.of(d.document)
        # A token may take seven seconds before the first call.
        if limits.timeout_seconds < limits.call_seconds + 5:
            refuse(
                d,
                "invalid",
                "limits.timeout_seconds",
                limits.timeout_seconds,
                "A run has time for one call and 5 seconds more",
                f"timeout_seconds: {limits.call_seconds + 5}",
            )
        waits = ActionWaits.of(d.document)
        if waits is not None and waits.pause_seconds >= waits.total_seconds:
            refuse(
                d,
                "invalid",
                "waits.pause_seconds",
                waits.pause_seconds,
                f"The shortest wait is below total_seconds, which is "
                f"{waits.total_seconds}"
                + ("" if "total_seconds" in d.document["waits"] else " unless given"),
                f"total_seconds: {min(3600, waits.pause_seconds * 2)}",
            )
        path = handler_path(name)
        if not (root.parent / path).is_file():
            refuse(
                d,
                "handler_missing",
                "target.handler",
                name,
                f"{path} is a file",
                f"Write {path} with def run(action, call), or correct the name.",
            )
            return
        try:
            handler = load_handler(root.parent, name)
        except ProjectError as error:
            refuse(
                d,
                "handler_invalid",
                "target.handler",
                name,
                str(error),
                f"Replace {path} with a regular UTF-8 file of at most 256 KiB.",
            )
            return
        for each in handler_problems(
            handler,
            action_connections(d.document),
            action_uses(d.document),
            action_steps(d.document),
            # Where the two do not fit, which is refused above, the fix stands.
            None
            if waits is None
            else (
                waits.pause_seconds,
                max(waits.total_seconds, waits.pause_seconds + 1),
            ),
            d.document.get("does") == "read",
        ):
            found.append(
                Problem(
                    root.parent / path,
                    each.line,
                    each.rule,
                    f"actions.{each.code}",
                    path,
                    each.value,
                    each.rule,
                    each.suggestion,
                )
            )
        if not (root.parent / tests_path(d.name)).is_file():
            refuse(
                d,
                "handler_untested",
                "target.handler",
                name,
                "An action with a handler has a test",
                f"Write {tests_path(d.name)}, and run mb actions test {d.name}.",
            )

    def check_scope(
        d: WriteDefinition,
        does: str | None,
        operations: dict[str, dict[str, dict[str, Any]]],
    ) -> None:
        """What a create or a read reaches is narrowed, or the file says why not."""
        doc = d.document
        within = {f["within"]: f["name"] for f in doc["fields"] if "within" in f}
        for name, field in within.items():
            if name not in assigned:
                refuse(
                    d,
                    "within_unknown",
                    f"fields.{field}.within",
                    name,
                    "within names an assigned value that a row rule of a dataset or "
                    "a policy in access/policies reads",
                    nearest(
                        name,
                        assigned,
                        "Remove within, or first write a row rule or a policy that "
                        f"reads {name}.",
                    ),
                )
        if does not in ("create", "read") or "unscoped" in doc:
            return
        entity = doc.get("entity")
        ruled: set[str] = set()
        if does == "create" and entity in dimensions:
            field = dimensions[entity]
            owner = field.model or field.owner
            ruled = {
                attribute
                for b in datasets.values()
                if b.name == field.owner or owner in b.models
                for _, attribute in b.row_rules
            }
        if "handler" in doc["target"]:
            # It builds each request itself, so the sender asks of each call what is
            # asked of an operation here (`metrics_book.handlers.host.check_scope`).
            reached: list[dict[str, Any] | None] = [None]
        else:
            # One that is not there is named by check_uses.
            reached = [
                entry
                for connection, name in action_uses(doc)
                if (entry := operations.get(connection, {}).get(name)) is not None
            ]
        for operation in reached:
            check_reach(d, does, operation, within, ruled)

    def check_reach(
        d: WriteDefinition,
        does: str,
        operation: dict[str, Any] | None,
        within: dict[str, str],
        ruled: set[str],
    ) -> None:
        """One operation, or a handler's calls as far as the file can tell."""
        doc = d.document
        entity = doc.get("entity")
        method = operation["method"] if operation else ""
        path = operation.get("path", "") if operation else ""

        def is_sent(name: str) -> bool:
            # A GET and a DELETE carry no body, so only what is in their path is sent.
            # A value the service never gets narrows nothing there.
            return method not in ("GET", "DELETE") or f"{{{name}}}" in path

        sent = {
            f["within"] for f in doc["fields"] if "within" in f and is_sent(f["name"])
        }

        def narrow(attribute: str, otherwise: str) -> str:
            if operation is None or attribute not in within:
                return otherwise
            return (
                f"{method} sends no body, so what is typed in {within[attribute]} "
                f"never reaches the service. Put {{{within[attribute]}}} in the path "
                f"of {operation['operation']}, or say "
                "unscoped: <why everyone with the role may>."
            )

        if entity is None:
            if not sent:
                attribute = min(within or assigned, default="<assigned value>")
                refuse(
                    d,
                    "unscoped",
                    "entity",
                    "missing",
                    f"A {does} with no entity has no row rule to narrow it, so it "
                    "says within on a field that is sent, or unscoped with the reason",
                    narrow(
                        attribute,
                        f"Add within: {attribute} to a field, or "
                        "unscoped: <why everyone with the role may>.",
                    ),
                )
        elif does == "read" and operation and not sent and not is_sent("entity_key"):
            refuse(
                d,
                "unscoped",
                "entity",
                entity,
                f"{method} sends no body, so {operation['operation']} never gets the "
                "key of the row the person may see, and can answer about any other",
                f"Put {{entity_key}} in the path of {operation['operation']}, or a "
                "field with within, or say "
                "unscoped: <why everyone with the role may>.",
            )
        for attribute in sorted(ruled - sent):
            refuse(
                d,
                "unscoped",
                "entity",
                entity,
                f"The rows of {entity} are narrowed by {attribute}, and a new "
                "one has no row to check yet",
                narrow(
                    attribute,
                    f"Add within: {attribute} to the field that holds it, or "
                    "unscoped: <why everyone with the role may>.",
                ),
            )

    def check_totals(
        d: WriteDefinition, totals: dict[str, dict[str, Any]], asked: list[str]
    ) -> set[str]:
        """Each total is asked about, and nothing typed can lower it or count as
        nothing. Gives the fields that are summed."""
        for name in sorted(set(totals) - set(asked)):
            refuse(
                d,
                "decide_on_missing",
                "decide_on.totals",
                name,
                f"totals declares {name}, and decide_on.totals does not list it, so "
                "it limits nothing",
                f"Add {name} under decide_on.totals, and compare "
                f"R.attr.totals.{name} in the policy.",
            )
        for name in sorted(set(asked) - set(totals)):
            refuse(
                d,
                "total_invalid",
                "decide_on.totals",
                name,
                "decide_on.totals names totals of this action",
                nearest(name, totals, "Declare it under totals, or remove the name."),
            )
        fields = {field["name"]: field for field in d.document["fields"]}
        summed = {each["sum"]: name for name, each in totals.items() if "sum" in each}
        for field, name in summed.items():
            given = fields.get(field, {})
            if (
                given.get("type") != "number"
                or not given.get("required", False)
                or given.get("min", -1) < 0
            ):
                refuse(
                    d,
                    "total_invalid",
                    f"totals.{name}.sum",
                    field,
                    "A total sums a number field with required: true and min: 0 or "
                    "more, or a press could take from it or count as nothing",
                    f"Declare {{name: {field}, type: number, min: 0, required: true}} "
                    "under fields."
                    if field in fields
                    else nearest(field, fields, f"Declare {field} under fields."),
                )
        return set(summed)

    def check_units(d: WriteDefinition, columns: set[str], summed: set[str]) -> None:
        """A number a policy decides on, itself or as a total, says what it counts:
        1,000 of nothing is no limit anybody can read."""
        doc = d.document
        asked = {*doc.get("decide_on", {}).get("fields", []), *summed}
        words = [word for word in UNITS if word != "money"]
        for field in doc["fields"]:
            at = f"fields.{field['name']}.unit"
            unit = field.get("unit")
            if unit is None:
                if field["type"] == "number" and field["name"] in asked:
                    refuse(
                        d,
                        "unit_missing",
                        at,
                        "missing",
                        "A number a policy decides on or a total sums says its unit",
                        "Add unit: EUR or another currency, one of "
                        f"{', '.join(words)}, or {{column: <column under "
                        "decide_on.row>} where each row says it.",
                    )
            elif isinstance(unit, dict):
                column = unit["column"]
                if column not in columns:
                    refuse(
                        d,
                        "unit_unknown",
                        at,
                        column,
                        "A unit from the row names a column under decide_on.row, never "
                        "a field somebody types",
                        nearest(
                            column,
                            columns,
                            f"List <model>.{column} under decide_on.row.",
                        ),
                    )
                    continue
                for record, action in unit_writers(doc, column):
                    refuse(
                        d,
                        "unit_editable",
                        at,
                        column,
                        "Whoever is held to a limit does not choose what it counts",
                        f"{action} lets the same roles write {column} of {record}. "
                        "Take the unit from a column they cannot write, or give the "
                        "two actions different roles.",
                        severity="warning",
                    )
            elif unit == "money":
                refuse(
                    d,
                    "unit_unknown",
                    at,
                    unit,
                    "money does not say which currency",
                    "Write the currency, such as unit: EUR, or {column: "
                    "currency_code} where each row says it.",
                )
            elif unit not in words and unit not in CURRENCIES:
                refuse(
                    d,
                    "unit_unknown",
                    at,
                    unit,
                    f"A unit is one of {', '.join(words)}, or an ISO 4217 code",
                    unit.upper()
                    if unit.upper() in CURRENCIES
                    else "Write the currency's ISO 4217 code, such as EUR."
                    if re.fullmatch("[A-Za-z]{3}", unit)
                    else nearest(unit, words, "Write unit: count, or EUR."),
                )

    def unit_writers(doc: dict[str, Any], column: str) -> list[tuple[str, str]]:
        """The record types about the same thing with a field of the column's name,
        each with an action by which one of these roles writes it."""
        entity = dimensions.get(str(doc.get("entity")))
        model = (entity.model or entity.owner) if entity else None
        found = []
        for other in definitions["actions"].values():
            record = records.get(other.document["target"].get("records", ""))
            if record is None:
                continue
            # Whoever may write the record may run an action for everyone.
            if not for_everyone(doc) and not (
                set(other.document["roles"]) & set(doc.get("roles", ()))
            ):
                continue
            about = dimensions.get(str(record.document.get("entity")))
            if (
                model is not None
                and about is not None
                and (about.model or about.owner) == model
                and any(f["name"] == column for f in other.document["fields"])
            ):
                found.append((record.name, other.name))
        return found

    def check_everyone(d: WriteDefinition) -> None:
        """`roles: everyone` stands alone, and only where a policy decides."""
        doc = d.document
        if not for_everyone(doc):
            if EVERYONE in doc.get("roles", ()):
                others = [role for role in doc["roles"] if role != EVERYONE]
                refuse(
                    d,
                    "everyone_invalid",
                    "roles",
                    doc["roles"],
                    "everyone is a word of its own: in a list it is only a role of "
                    "that name, and beside it no other role would mean anything",
                    "Write roles: everyone for every signed-in person"
                    + (f", or roles: [{', '.join(others)}]." if others else "."),
                    # Without a policy it means what it did before the word was there.
                    severity="error" if "policy" in doc else "warning",
                )
            return
        if fault := everyone_fault(d.name, doc):
            refuse(
                d,
                "everyone_invalid",
                fault.field,
                fault.value,
                fault.rule,
                fault.suggestion,
            )
            return
        limits = {field["name"]: field for field in doc["fields"]}
        for name, total in doc.get("totals", {}).items():
            if total["per"] != "everyone":
                continue
            summed = total.get("sum")
            unlimited = "max" not in limits.get(summed, {}) if summed else False
            refuse(
                d,
                "everyone_total",
                f"totals.{name}",
                name,
                "Whoever may sign in can see what is left of this one total, and a "
                "press counts in it until its policy refuses it",
                (
                    f"Give {summed} a max:, so one press holds no more than that. "
                    if unlimited
                    else ""
                )
                + "Write per: person, or list the roles that may run it, if they may "
                "not see or hold up what all did together.",
                severity="warning",
            )

    def check_decide_on(d: WriteDefinition) -> None:
        """What the action tells its policy is its own, and exactly what it reads."""
        doc = d.document
        asked = doc.get("decide_on", {})
        typed = asked.get("fields", [])
        columns = asked.get("row", [])
        declared = [field["name"] for field in doc["fields"]]
        for name in typed:
            if name not in declared:
                refuse(
                    d,
                    "field_unknown",
                    "decide_on.fields",
                    name,
                    "decide_on.fields names fields of this action",
                    nearest(name, declared, "Declare the field, or remove the name."),
                )
        totals = doc.get("totals", {})
        summed = check_totals(d, totals, asked.get("totals", []))
        if columns and starts_from_nothing(doc):
            refuse(
                d,
                "invalid",
                "decide_on.row",
                columns,
                "An action that starts from no row has none to read",
                "Remove decide_on.row and decide on decide_on.fields.",
            )
            return
        written = records.get(doc["target"].get("records", ""))
        if columns and written is not None and "attach" in written.document:
            refuse(
                d,
                "invalid",
                "decide_on.row",
                columns,
                f"A {written.name} is on a metric and a date, and has no row",
                "Remove decide_on.row and decide on decide_on.fields.",
            )
            return
        entity = dimensions.get(doc.get("entity"))
        model = (entity.model or entity.owner) if entity else None
        named: set[str] = set()
        for name in columns:
            if unknown(d, "decide_on.row", name, dimensions, "dimension"):
                continue
            field = dimensions[name]
            column = name.rsplit(".", 1)[1]
            if model and (field.model or field.owner) != model:
                refuse(
                    d,
                    "entity_mismatch",
                    "decide_on.row",
                    name,
                    "decide_on.row reads columns of the row the action starts from",
                    f"Name a dimension of {model}, the model of {doc['entity']}.",
                )
            elif column in named:
                refuse(
                    d,
                    "field_duplicate",
                    "decide_on.row",
                    name,
                    f"The policy reads a column by its name, R.attr.row.{column}",
                    f"Keep one column named {column}.",
                )
            named.add(column)
        if columns and model and len(primary_keys(doc["entity"])) != 1:
            # The api finds the row by this key, and answers not found without one.
            refuse(
                d,
                "invalid",
                "decide_on.row",
                columns,
                "decide_on.row finds the row by its model's primary key",
                f"Declare one primary_key: true dimension in {model}, or remove "
                "decide_on.row.",
            )
        check_units(d, named, summed)
        if "policy" not in doc:
            return
        name = doc["policy"]
        file = f"{FOLDER}/{name}.yaml"
        read = own_policies.get(root.parent / file)
        if read is None:
            refuse(
                d,
                "policy_missing",
                "policy",
                name,
                f"policy: names {FOLDER}/<policy>.yaml",
                f"Write {file} with resource: action, version: {name} and a rule "
                "on submit; mb help actions has an example.",
            )
            return
        if read.faults:
            return  # Each is named on the policy's own file.
        units = {
            field["unit"]["column"]
            for field in doc["fields"]
            if isinstance(field.get("unit"), dict)
        }
        for column, text in sorted(read.texts):
            if column in units and text != (unit := text.strip().upper()):
                refuse(
                    d,
                    "unit_unknown",
                    f"decide_on.row.{column}",
                    text,
                    f"{file} compares R.attr.row.{column} with "
                    f"{json.dumps(text, ensure_ascii=False)}, and "
                    "the policy meets a unit trimmed and in capitals, so they are "
                    "never equal",
                    f"Write {json.dumps(unit, ensure_ascii=False)} in {file}.",
                )
        listed = {("fields", each) for each in typed}
        listed |= {("row", each.rsplit(".", 1)[1]) for each in columns}
        listed |= {("totals", each) for each in asked.get("totals", [])}
        # A total that is declared and not listed is named by check_totals.
        named_already = {("totals", each) for each in totals}
        for kind, value in sorted(read.reads - listed - named_already):
            if kind == "row":
                add = f"Add {model or '<model>'}.{value} under decide_on.row"
            elif kind == "totals":
                add = f"Declare {value} under totals and list it in decide_on.totals"
            elif value in declared:
                add = f"Add {value} under decide_on.fields"
            else:
                add = f"Declare a field {value} and list it under decide_on.fields"
            refuse(
                d,
                "decide_on_missing",
                f"decide_on.{kind}",
                value,
                f"{file} reads R.attr.{kind}.{value}, which Cerbos is not told",
                f"{add}, or stop reading it in {file}.",
            )
        for kind, value in sorted(listed - read.reads):
            refuse(
                d,
                "decide_on_unused",
                f"decide_on.{kind}",
                value,
                f"decide_on lists {value}, which {file} never reads",
                f"Remove {value} from decide_on.{kind}"
                f"{' and from totals' if kind == 'totals' else ''}, or read "
                f"R.attr.{kind}.{value} in {file}.",
            )
        if (
            written is not None
            and written.name == "budget"
            and "explanation" not in doc["target"]
        ):
            # Up to 400 budgets are sent together, and each is asked about.
            for field in doc["fields"]:
                amount = field["name"]
                if (
                    field["type"] == "number"
                    and ("fields", amount) in read.reads
                    and amount not in summed
                ):
                    refuse(
                        d,
                        "batch_unlimited",
                        "totals",
                        amount,
                        f"{file} limits {amount} of each budget, and one request may "
                        "send 400 of them",
                        f"Add totals: {{planned: {{sum: {amount}, per: person, "
                        "within: 1d}}, list planned in decide_on.totals and compare "
                        f"R.attr.totals.planned in {file}.",
                        severity="warning",
                    )
        everyone = for_everyone(doc)
        answers = tested_answers(root.parent, name, refused_person=everyone)
        answers |= written_answers(
            root.parent,
            d.name,
            root.parent / FOLDER / f"{name}.yaml",
            refused_person=everyone,
        )
        for answer, word, expect in (
            (ALLOW, "allowed", "{outcome: done}"),
            (DENY, "refused", "{outcome: refused, by: policy}"),
        ):
            if answer not in answers:
                person = everyone and answer == DENY
                refuse(
                    d,
                    "missing",
                    "policy",
                    name,
                    "The policy of an action for everyone has a test that refuses a "
                    "person, since a service account is refused without it"
                    if person
                    else f"A policy has a test for both answers, and none is {word}",
                    f"Add a test with expect: {expect} to {tests_path(d.name)}"
                    + (" for a person" if person else "")
                    + (
                        " who has every value the policy reads"
                        if answer == DENY
                        else ""
                    )
                    + f". A suite in {TESTS}/ counts here too: submit: {answer} of a "
                    f"resource with kind: action and policyVersion: {name}"
                    + (
                        ", for a principal with principal_kind: person"
                        if person
                        else ""
                    )
                    + "; mb help actions has an example.",
                    area="scenarios",
                )

    def check_from_row(d: WriteDefinition) -> None:
        """What leaves of the row is a column of that row, may leave, and is asked of
        the api alone. The api asks each of them again at the press."""
        doc = d.document
        columns = action_from_row(doc)
        if not columns:
            return
        if starts_from_nothing(doc):
            refuse(
                d,
                "invalid",
                "from_row",
                ", ".join(columns),
                "An action that starts from no row has none to read",
                "Remove from_row, or add the entity whose row it starts from.",
            )
            return
        entity = dimensions.get(doc["entity"])
        model = (entity.model or entity.owner) if entity else None
        for name in columns:
            if unknown(d, "from_row", name, dimensions, "dimension"):
                continue
            field = dimensions[name]
            if model and (field.model or field.owner) != model:
                refuse(
                    d,
                    "entity_mismatch",
                    "from_row",
                    name,
                    "from_row reads columns of the row the action starts from",
                    f"Name a dimension of {model}, the model of {doc['entity']}.",
                )
        # Without tags its file cannot be read, and that file's own check says so.
        for name, held in held_tags(root.parent, blocks, doc) if tags else ():
            refuse(d, "from_row_tagged", "from_row", name, *tagged_rule(name, held))
        if model and len(primary_keys(doc["entity"])) != 1:
            # The api finds the row by this key, and answers not found without one.
            refuse(
                d,
                "invalid",
                "from_row",
                ", ".join(columns),
                "from_row finds the row by its model's primary key",
                f"Declare one primary_key: true dimension in {model}, or remove "
                "from_row.",
            )
        for page, field_name, named in filled(root.parent, d.name, names_of(blocks)):
            if named in columns:
                refuse(
                    d,
                    "from_row_filled",
                    "from_row",
                    named,
                    "If the person may change it, it is a field; if it must be what "
                    "our data says, the api reads it",
                    f"Remove {named} from from_row, or {field_name} from the fill of "
                    f"{d.name} in {page}.",
                )

    def check_unmask(d: WriteDefinition) -> None:
        """The tags are the project's, and what they let out reaches no app's page."""
        if not (unmask := d.document.get("unmask", [])):
            return
        for tag in unmask:
            # Unknown when the file cannot be read; its own check says so.
            if tags is not None:
                unknown(d, "unmask", tag, tags, "policy_tag")
        for name in listed_by_apps(root.parent, d.name):
            refuse(d, "unmask_in_app", "unmask", name, *app_rule(name, d.name))

    def check_result(d: WriteDefinition) -> None:
        given = [result["name"] for result in d.document.get("result", [])]
        for name in sorted({n for n in given if given.count(n) > 1}):
            refuse(
                d,
                "field_duplicate",
                "result",
                name,
                "Names are unique within a result",
                f"Keep one result named {name}.",
            )
        for result in d.document.get("result", []):
            names = [column["name"] for column in result.get("columns", [])]
            for name in sorted({n for n in names if names.count(n) > 1}):
                refuse(
                    d,
                    "field_duplicate",
                    "result",
                    name,
                    "Column names are unique within a table",
                    f"Keep one column named {name}.",
                )
            for column in result.get("columns", []):
                for tag in column.get("policy_tags", []):
                    # Unknown when the file cannot be read; its own check says so.
                    if tags is not None:
                        unknown(d, "result", tag, tags, "policy_tag")

    assigned = (
        {attribute for b in datasets.values() for _, attribute in b.row_rules}
        | policy_attributes(root.parent)
    ) - CORE_ATTRIBUTES
    own_policies = {
        file: read_action_policy(root.parent, file)
        for file in action_policy_files(root.parent)
    }
    faults = [
        (file, fault) for file, read in own_policies.items() for fault in read.faults
    ]
    if own_policies:  # Without one, nothing is ever asked submit.
        faults += other_answers(root.parent)
    found += [
        Problem(
            file,
            1,
            fault.rule,
            "actions.policy_invalid",
            fault.field,
            fault.value,
            fault.rule,
            fault.suggestion,
        )
        for file, fault in faults
    ]
    least = "An assigned number is the most a person may, never the least"
    found += [
        Problem(
            file,
            1,
            least,
            "actions.assigned_minimum",
            "condition",
            comparison,
            least,
            "Of several assignments the largest number counts, so one more would "
            "ask for more. Write the minimum in the policy, such as "
            "R.attr.fields.margin >= 10.0, or compare with <= where it is a limit.",
            severity="warning",
        )
        for file, read in own_policies.items()
        for comparison in read.minimums
    ]
    # Nothing but the policy stands between these and whoever may sign in.
    decides_alone = {
        root.parent / FOLDER / f"{d.document.get('policy')}.yaml"
        for d in definitions["actions"].values()
        if for_everyone(d.document)
    }
    found += [
        Problem(
            file,
            1,
            "Nobody finished this rule",
            "actions.policy_placeholder",
            "resourcePolicy.rules.output",
            PLACEHOLDER,
            "A rule says in its own words what it allows",
            "Write the rule and its sentence. As mb access policies new wrote it, it "
            "compares with made-up values, or lets in every person with the role."
            + (
                " An action with roles: everyone names it, so that is whoever may "
                "sign in."
                if file in decides_alone
                else ""
            ),
            severity="error" if file in decides_alone else "warning",
        )
        for file, read in own_policies.items()
        if read.unfinished
    ]
    found += [
        Problem(
            file,
            1,
            "No assistant comes through this door",
            "actions.assistant_door",
            "resourcePolicy.rules.condition",
            "assistant",
            "No action with this policy is a tool of an assistant, and an agent that "
            "uses mb counts as the person",
            "Do not count on this rule to hold an agent back. Limit the person, or "
            "do not give the role that may run it to whoever hands their sign-in "
            "to an agent. An action comes through this door once its file says "
            "assistants: look, for one that reads, or assistants: ask.",
            severity="warning",
        )
        for file, read in own_policies.items()
        if read.names_assistant
        and not any(
            d.document.get("policy") == file.stem
            and d.document.get("assistants") in ("look", "ask")
            for d in definitions["actions"].values()
        )
    ]
    if any(
        for_everyone(d.document) for d in definitions["actions"].values()
    ) and not everyone_may_run(root.parent):
        shared = "The policy all actions share has no rule for roles: everyone"
        found.append(
            Problem(
                root.parent / POLICIES / "actions.yaml",
                1,
                shared,
                "actions.everyone_closed",
                "resourcePolicy.rules",
                "missing",
                f"{shared}, so an action that says it runs for nobody",
                f"Add under rules: {EVERYONE_LINES}",
            )
        )
    tags: set[str] | None
    try:
        tags = set(load_policy_tags(root.parent))
    except ProjectError:
        tags = None
    for d in definitions["actions"].values():
        doc = d.document
        target = doc["target"]
        if doc.get("owners") and (
            "records" not in target
            or (
                target["records"] in records
                and records[target["records"]].document["edit"] != "owner"
            )
        ):
            refuse(
                d,
                "owners_not_owned",
                "owners",
                True,
                "owners: true names the owners of an edit: owner record type",
                f"Remove owners from actions/{d.name}.yml and list its roles.",
            )
        check_everyone(d)
        check_picks(d)
        check_decide_on(d)
        check_from_row(d)
        check_unmask(d)
        if "app" in target:
            check_app(d)
            check_scope(d, "update", {})
            check_reserved(d)
            continue
        if "records" in target:
            if unknown(d, "target.records", target["records"], records, "record_type"):
                continue
            record = records[target["records"]].document
            if "attach" not in record and record.get("entity") != doc["entity"]:
                compatible = [
                    name
                    for name, r in records.items()
                    if r.document.get("entity") == doc["entity"]
                ]
                refuse(
                    d,
                    "entity_mismatch",
                    "target.records",
                    target["records"],
                    "An action and its record type attach to the same entity",
                    nearest(
                        target["records"],
                        compatible,
                        "Use a record type on the action's entity.",
                    ),
                )
            field_record = record
            if explanation := target.get("explanation"):
                if unknown(
                    d, "target.explanation", explanation, records, "record_type"
                ):
                    continue
                field_record = records[explanation].document
                source = record.get("attach")
                attachment = field_record.get("attach")
                if (
                    explanation == target["records"]
                    or not source
                    or not follow_up_status(record)
                    or not attachment
                    or (
                        attachment["metrics"] != "any"
                        and (
                            source["metrics"] == "any"
                            or not qualified_metrics(source["metrics"]).issubset(
                                qualified_metrics(attachment["metrics"])
                            )
                        )
                    )
                    or (source["date"] == "range" and attachment["date"] == "point")
                    or any(
                        field.get("required", False) and field["name"] != "text"
                        for field in field_record["fields"]
                    )
                ):
                    refuse(
                        d,
                        "invalid",
                        "target.explanation",
                        explanation,
                        "An explanation attaches a text annotation to every metric "
                        "and date accepted by its follow-up type",
                        "Declare annotation on the follow-up's metrics and dates.",
                    )
                    continue
                if (
                    len(doc["fields"]) != 1
                    or doc["fields"][0]["name"] != "text"
                    or doc["fields"][0]["type"] != "text"
                    or not doc["fields"][0].get("required", False)
                ):
                    refuse(
                        d,
                        "invalid",
                        "fields",
                        doc["fields"],
                        "A follow-up explanation requires one text field called text",
                        "Declare text as type: text with required: true.",
                    )
                    continue
            fields = {f["name"]: f for f in field_record["fields"]}
            for field in doc["fields"]:
                name = field["name"]
                if name not in fields:
                    refuse(
                        d,
                        "field_unknown",
                        f"fields.{name}",
                        name,
                        "Every action field exists on the record type",
                        nearest(
                            name, fields, "Declare the field on the record type first."
                        ),
                    )
                elif suggestion := wider(field, fields[name]):
                    refuse(
                        d,
                        "field_wider",
                        f"fields.{name}",
                        field,
                        "Action types and limits must be no wider than the record type",
                        suggestion,
                    )
        else:
            handled = "handler" in target
            field = (
                "target.connections"
                if "connections" in target
                else ("target.connection")
            )
            # Each one that is unknown is named, before the rest is looked at.
            absent = [
                unknown(d, field, connection, connections, "connection")
                for connection in action_connections(doc)
            ]
            if any(absent):
                continue
            operations = {
                name: {e["operation"]: e for e in connections[name].document["allow"]}
                for name in action_connections(doc)
            }
            connection = connections[action_connections(doc)[0]]
            operation = None
            if not handled:
                own = operations[connection.name]
                if unknown(
                    d, "target.operation", target["operation"], own, "operation"
                ):
                    continue
                operation = own[target["operation"]]
            does = action_does(doc, operation)
            if (
                action_deletes(doc, {n: c.document for n, c in connections.items()})
                and doc.get("confirm") is not True
            ):
                refuse(
                    d,
                    "delete_unconfirmed" if "confirm" in doc else "confirm_required",
                    "confirm",
                    doc.get("confirm", False),
                    "An action that deletes asks the person to confirm it",
                    "confirm: true",
                )
            check_uses(d, does, operations)
            check_scope(d, does, operations)
            check_result(d)
            if handled:
                check_handler(d)
            check_reserved(d)
            declared = {f["name"] for f in doc["fields"]}
            # A create, or a read about nothing in the warehouse, has no row.
            action_fields = declared | (
                set() if starts_from_nothing(doc) else {"entity_key"}
            )
            # A handler fills every path itself.
            path = operation.get("path", "") if operation is not None else ""
            for name in re.findall(r"\{([^{}]+)\}", path):
                if name not in action_fields:
                    refuse(
                        connection,
                        "path_field_unknown",
                        f"allow.{target['operation']}.path",
                        name,
                        f"{d.name} starts from no row, so it has no entity_key"
                        if name == "entity_key"
                        else f"Every action using this operation must declare {name}; "
                        f"{d.name} does not",
                        "Give the operation a path without {entity_key}."
                        if name == "entity_key"
                        else f"Add field {name} to actions/{d.name}.yml "
                        "or remove its placeholder.",
                    )

    values = read_metric_values(root) if definitions["alerts"] else {}
    naming = any(channel_targets(d.document) for d in definitions["alerts"].values())
    listed = slack_channels(root.parent) if naming else {}
    for d in definitions["alerts"].values():
        doc, metric = d.document, d.document["metric"]
        missing = unknown(d, "metric", metric, metrics, "metric")
        dataset = datasets[metrics[metric]] if not missing else None
        if dataset and any(
            f.kind == "metric" and f.name == metric.rsplit(".", 1)[-1] and f.hidden
            for f in dataset.fields
        ):
            # A warning: a project that passed before still passes.
            refuse(
                d,
                "hidden_metric",
                "metric",
                metric,
                "The catalog lists no hidden metric, so this alert is refused "
                "when it runs",
                "Watch a listed metric, or remove hidden: true from this one.",
                severity="warning",
            )
        available = {
            name
            for name, f in dimensions.items()
            if dataset and (f.owner in dataset.models or f.owner == dataset.name)
        }
        for dim in doc.get("by", []):
            if (
                not unknown(d, "by", dim, dimensions, "dimension")
                and dataset
                and dim not in available
            ):
                refuse(
                    d,
                    "dimension_other_dataset",
                    "by",
                    dim,
                    "Alert breakdown dimensions belong to the metric's dataset",
                    nearest(dim, available, "Omit by to check the total."),
                )
        channels = channel_targets(doc)
        for name in channels:
            if name not in listed:
                refuse(
                    d,
                    "channel_unlisted",
                    "notify",
                    f"channel:{name}",
                    "An alert names only a channel listed under "
                    "notifications.slack_channels in stack.yml",
                    nearest(
                        f"channel:{name}",
                        [f"channel:{each}" for each in listed],
                        f"Add {name}: <Slack channel id> under "
                        "notifications.slack_channels in stack.yml.",
                    ),
                )
        ids = [listed[name] for name in channels if name in listed]
        if len(set(ids)) < len(ids):
            refuse(
                d,
                "channel_twice",
                "notify",
                ", ".join(f"channel:{name}" for name in channels),
                "An alert sends one message to a Slack channel, and two of these "
                "names stand for the same one in stack.yml",
                "Keep one of the names in notify.",
            )
        if channels and dataset and dataset.row_rules:
            refuse(
                d,
                "channel_row_rule",
                "notify",
                f"channel:{channels[0]}",
                f"{dataset.name} shows each reader their own rows, and a channel's "
                "readers are not known. A channel gets only what every viewer may see",
                "Notify people or roles instead of the channel, or use a metric of "
                "a dataset without row rules.",
            )
        when = doc["when"]
        # JSON has no NaN or infinity, and JavaScript reads a larger integer as one.
        finite = True
        for edge in ("above", "below", "at_most", "at_least"):
            if edge in when and not (abs(when[edge]) <= sys.float_info.max):
                finite = False
                refuse(
                    d,
                    "invalid",
                    f"when.{edge}",
                    str(when[edge]),
                    f"{edge} must be a finite number, which JSON can carry",
                    "Use a number such as 100.",
                )
        for near, far, order in (("above", "at_most", ">"), ("below", "at_least", "<")):
            if far not in when or not finite:
                continue
            # The schema keeps the far bound with its own near one; here it must
            # lie past it. The API reads both as JavaScript numbers, so compare
            # as floats: two values that read as one number are no range.
            low, high = float(when[near]), float(when[far])
            if (low >= high) if order == ">" else (low <= high):
                refuse(
                    d,
                    "invalid",
                    f"when.{far}",
                    when[far],
                    f"{far} must be {'greater' if order == '>' else 'less'} than "
                    f"{near}: {near} leaves out its value and {far} keeps its own",
                    f"Set {far} to a value {'above' if order == '>' else 'below'} "
                    f"{when[near]}, or drop {far} for a single threshold.",
                )
        if doc.get("skip_empty") and not doc.get("by"):
            refuse(
                d,
                "invalid",
                "skip_empty",
                True,
                "skip_empty leaves out a group whose by values are all empty, so "
                "it needs by",
                "Add by: [<dimension>] or remove skip_empty.",
            )
        if (
            dataset
            and doc["when"].get("outside") == "expected"
            and expected_range(values, f"{dataset.name}.{metric.rsplit('.', 1)[-1]}")
            is None
        ):
            refuse(
                d,
                "expected_range_undeclared",
                "when.outside",
                doc["when"]["outside"],
                f"Set a valid metrics.{dataset.name}.{metric.rsplit('.', 1)[-1]}"
                ".expected range in semantic/metric_values.yml",
                "use above or below with a threshold",
            )
        if "follow_up" not in doc:
            continue
        name = doc["follow_up"]["records"]
        if unknown(d, "follow_up.records", name, records, "record_type"):
            continue
        record = records[name].document
        if not permits(record, metric) or not follow_up_status(record):
            compatible = [
                n
                for n, r in records.items()
                if permits(r.document, metric) and follow_up_status(r.document)
            ]
            refuse(
                d,
                "follow_up_type",
                "follow_up.records",
                name,
                "Follow-up records attach to this metric and have a choice status "
                "with open and done",
                nearest(
                    name,
                    compatible,
                    "Use attach: {metrics: any, date: point, narrow_by: []} "
                    "and declare "
                    "{name: status, type: choice, options: [open, done]}.",
                ),
            )
    return found
