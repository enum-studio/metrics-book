"""Validated calendar-year plans and the shared direction-aware pace status."""

import json
import re
from collections.abc import Sequence
from dataclasses import dataclass
from decimal import Decimal
from difflib import get_close_matches
from pathlib import Path
from typing import Any, Literal

import yaml

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.project import (
    FLOAT,
    ProjectError,
    ProjectLoader,
    parse_yaml,
    schema_errors,
)
from metrics_book.project.inputs import definition_inputs
from metrics_book.project.pages import load_shell
from metrics_book.project.writes import load_writes
from metrics_book.semantic_rules.aml import AmlBlock, read_repo

Direction = Literal["higher_is_better", "lower_is_better", "in_band"]
GoalStatus = Literal["on_track", "at_risk", "off_track"]
TargetKind = Literal["budget", "level", "vs_last_year"]
TargetGap = Literal["absolute", "percent"]
TARGET_GAPS: tuple[TargetGap, ...] = ("absolute", "percent")
SplitSort = Literal["name", "so_far", "gap"]
SPLIT_SORTS: tuple[SplitSort, ...] = ("name", "so_far", "gap")
DIRECTIONS: dict[str, Direction] = {
    name: name for name in ("higher_is_better", "lower_is_better", "in_band")
}
TEAM_NAME = re.compile(r"[a-z][a-z0-9_]*")


@dataclass(frozen=True)
class StatusThresholds:
    at_risk: Decimal = Decimal("0.98")
    off_track: Decimal = Decimal("0.93")
    band_on_track: Decimal = Decimal("0.03")
    band_at_risk: Decimal = Decimal("0.08")


DEFAULT_STATUS = StatusThresholds()


@dataclass(frozen=True)
class GoalTarget:
    kind: TargetKind
    # A budget's value is read from the governed plan metric, never this file.
    value: Decimal | None


@dataclass(frozen=True)
class GoalNode:
    metric: str
    direction: Direction
    target: GoalTarget
    children: tuple["GoalNode", ...] = ()


@dataclass(frozen=True)
class GoalPlan:
    year: int
    title: str
    objective: str
    root: str
    tree: GoalNode
    guardrails: tuple[GoalNode, ...]
    status: StatusThresholds
    team: str | None = None
    # How the Goals screen opens: the gap to target as a number or as a percent.
    target_gap: TargetGap = "percent"
    # Where a goal's split opens: by name, by size or the furthest behind first;
    # None keeps the order the plan lists. The reader can sort by any column.
    split_sort: SplitSort | None = None


@dataclass(frozen=True)
class GoalDefinition:
    path: Path
    year: int
    team: str | None
    document: dict[str, Any]


class GoalsError(ProjectError, RefusalError):
    def __init__(self, path: Path, refusals: list[Refusal]) -> None:
        self.path = path
        RefusalError.__init__(self, refusals)
        self.field = refusals[0].field
        self.value = refusals[0].value
        self.suggestion = refusals[0].suggestion


def pace_status(
    pace: Decimal, direction: str, thresholds: StatusThresholds = DEFAULT_STATUS
) -> GoalStatus:
    """Classify a pace, including equality at every threshold."""
    if not pace.is_finite():
        raise ValueError("Pace must be finite")
    if direction == "in_band":
        distance = abs(pace - 1)
        if distance <= thresholds.band_on_track:
            return "on_track"
        return "at_risk" if distance <= thresholds.band_at_risk else "off_track"
    if direction == "lower_is_better":
        pace = 2 - pace
    elif direction != "higher_is_better":
        raise ValueError(f"A goal needs a direction, got {direction!r}")
    if pace >= thresholds.at_risk:
        return "on_track"
    return "at_risk" if pace >= thresholds.off_track else "off_track"


class _DecimalLoader(ProjectLoader):
    pass


def _decimal(loader: ProjectLoader, node: yaml.ScalarNode) -> Decimal:
    text = loader.construct_scalar(node).lower()
    return Decimal(text.replace(".inf", "Infinity").replace(".nan", "NaN"))


_DecimalLoader.add_constructor(FLOAT, _decimal)


def goal_files(root: Path) -> tuple[Path, ...]:
    return tuple(sorted(definition_inputs(root, "goals")))


def _check_goal_path(root: Path, path: Path) -> tuple[int, str | None]:
    parts = path.relative_to(root / "goals").parts
    if path.suffix != ".yml" or not (
        (len(parts) == 1 and re.fullmatch(r"[0-9]{4}", path.stem))
        or (len(parts) == 2 and re.fullmatch(r"[0-9]{4}", parts[0]))
    ):
        raise GoalsError(
            path,
            [
                Refusal(
                    codes.GOALS_YEAR_INVALID,
                    "file",
                    path.relative_to(root).as_posix(),
                    "A plan is goals/<year>.yml or goals/<year>/<team>.yml "
                    "with a four-digit year",
                    "Use goals/2026.yml or goals/2026/marketing.yml.",
                )
            ],
        )
    if len(parts) == 2:
        _check_team_name(path, path.relative_to(root).as_posix(), path.stem)
        return int(parts[0]), path.stem
    return int(path.stem), None


def _check_team_name(path: Path, field: str, team: str) -> None:
    if not TEAM_NAME.fullmatch(team):
        raise GoalsError(
            path,
            [
                Refusal(
                    codes.GOALS_INVALID_TEAM,
                    field,
                    team,
                    "A team name follows snake_case access role naming",
                    "Use an existing role such as marketing.",
                )
            ],
        )


def _team_roles(root: Path) -> set[str]:
    roles: set[str] = set()

    def collect(values: object) -> None:
        if isinstance(values, list):
            roles.update(
                name
                for name in values
                if isinstance(name, str) and TEAM_NAME.fullmatch(name)
            )

    for path in sorted(definition_inputs(root, "access/policies")):
        parts = path.relative_to(root / "access/policies").parts
        if (
            path.suffix in (".yaml", ".yml", ".json")
            and not path.stem.endswith("_test")
            and "testdata" not in parts
            and not any(part.startswith(".") for part in parts)
        ):
            document = parse_yaml(str(path), path.read_text())
            if not isinstance(document, dict):
                continue
            for kind in ("resourcePolicy", "rolePolicy", "principalPolicy"):
                policy = document.get(kind)
                if not isinstance(policy, dict):
                    continue
                if kind == "rolePolicy":
                    collect([policy.get("role")])
                    collect(policy.get("parentRoles"))
                for rule in policy.get("rules", []):
                    if isinstance(rule, dict):
                        collect(rule.get("roles"))
            derived = document.get("derivedRoles")
            if isinstance(derived, dict):
                for definition in derived.get("definitions", []):
                    if isinstance(definition, dict):
                        collect(definition.get("parentRoles"))
    for group in load_shell(root).get("groups", []):
        roles.update(group.get("teams", []))
    return roles


def load_goal_plans(root: Path) -> tuple[GoalPlan, ...]:
    """Read company and team plans by year, company first; absent goals/ is empty."""
    return tuple(
        sorted(
            (load_goal_file(root, path) for path in goal_files(root)),
            key=lambda plan: (plan.year, plan.team or ""),
        )
    )


def load_goal_plan(root: Path, year: int | str, team: str | None = None) -> GoalPlan:
    """Read and validate one plan against its project's metrics and budget type.

    Raises GoalsError with actionable refusals, or FileNotFoundError when the
    requested plan is absent. Numeric targets retain their written precision.
    """
    if not re.fullmatch(r"[0-9]{4}", str(year)):
        raise GoalsError(
            root / "goals",
            [
                Refusal(
                    codes.GOALS_YEAR_INVALID,
                    "year",
                    str(year),
                    "The plan year has four digits",
                    "Use 2026.",
                )
            ],
        )
    path = root / "goals" / f"{year}.yml"
    if team is not None:
        _check_team_name(root / "goals" / str(year), "team", team)
        path = root / "goals" / str(year) / f"{team}.yml"
    if path not in goal_files(root):
        raise FileNotFoundError(path)
    return load_goal_file(root, path)


def load_goal_definitions(root: Path) -> tuple[GoalDefinition, ...]:
    """Read only file names and schemas, without loading semantic definitions."""
    return tuple(read_goal_definition(root, path) for path in goal_files(root))


def read_goal_definition(root: Path, path: Path) -> GoalDefinition:
    year, team = _check_goal_path(root, path)
    findings: list[Refusal] = []

    def refuse(
        code: str, field: str, value: object, rule: str, suggestion: str
    ) -> None:
        measured = (
            str(value)
            if isinstance(value, (str, Decimal))
            else json.dumps(value, default=str)
        )
        findings.append(Refusal(code, field, measured, rule, suggestion))

    source = path.read_text(newline="")
    try:
        # The common parser enforces YAML 1.2, duplicate keys and alias limits.
        parse_yaml(str(path), source)
    except ProjectError as error:
        refuse(
            codes.GOALS_INVALID,
            error.field or "document",
            error.value,
            str(error),
            error.suggestion or "Write valid YAML using the goals schema.",
        )
        raise GoalsError(path, findings) from error
    document: Any = yaml.load(source, Loader=_DecimalLoader)
    for schema_error in schema_errors(document, "goals"):
        schema_location = list(schema_error.absolute_path)
        if schema_location[:1] in (["target_gap"], ["split_sort"]):
            # The schema declares the values; goals.target_gap and
            # goals.split_sort refuse them below, with a suggestion that passes.
            continue
        measured = schema_error.instance
        if schema_error.validator == "additionalProperties":
            known = schema_error.schema["properties"]
            unknown = next(key for key in measured if key not in known)
            schema_location.append(unknown)
            measured = measured[unknown]
        field = ""
        for part in schema_location:
            field += (
                f"[{part}]" if isinstance(part, int) else ("." if field else "") + part
            )
        refuse(
            codes.GOALS_INVALID,
            field or "document",
            measured,
            schema_error.message,
            "Use the keys and types in goals.schema.json.",
        )
    if findings:
        raise GoalsError(path, findings)
    return GoalDefinition(path, year, team, document)


def load_goal_file(
    root: Path, path: Path, *, blocks: Sequence[AmlBlock] | None = None
) -> GoalPlan:
    """Validate one file, using already-read AML when called by semantic checks."""
    definition = read_goal_definition(root, path)
    year, team, document = definition.year, definition.team, definition.document
    findings: list[Refusal] = []

    def refuse(
        code: str, field: str, value: object, rule: str, suggestion: str
    ) -> None:
        measured = (
            str(value)
            if isinstance(value, (str, Decimal))
            else json.dumps(value, default=str)
        )
        findings.append(Refusal(code, field, measured, rule, suggestion))

    if team is not None and team not in (roles := _team_roles(root)):
        shell_teams = [
            name
            for group in load_shell(root).get("groups", [])
            for name in group.get("teams", [])
        ]
        system = {
            "admin",
            "agent_readonly",
            "alerts",
            "monitoring",
            "ops_reader",
            "viewer",
        }
        suggested = list(dict.fromkeys([*sorted(shell_teams), *sorted(roles - system)]))
        refuse(
            codes.GOALS_UNKNOWN_TEAM,
            path.relative_to(root).as_posix(),
            team,
            "A team plan names an access role referenced in policies or shell teams",
            "Use an existing role: " + ", ".join(suggested)
            if suggested
            else f"Add {team} to a shell.yml group's teams.",
        )

    graph: dict[str, set[str]] = {}
    nodes: set[str] = set()
    for tree_path in sorted((root / "semantic").rglob("metric_tree.yml")):
        try:
            tree = parse_yaml(str(tree_path), tree_path.read_text())
            nodes.update(tree["roots"])
            for edge in tree["edges"]:
                tree_children = {child["metric"] for child in edge["children"]}
                graph.setdefault(edge["parent"], set()).update(tree_children)
                nodes.update((edge["parent"], *tree_children))
        except (ProjectError, OSError, UnicodeError, KeyError, TypeError) as error:
            raise GoalsError(
                tree_path,
                [
                    Refusal(
                        codes.GOALS_INVALID,
                        "document",
                        str(error),
                        "The metric tree must be readable as roots "
                        "and parent/children edges",
                        "Restore roots: [metric_name] and edges: [] "
                        "or valid metric edges.",
                    )
                ],
            ) from error

    metrics = {
        metric.name: metric
        for block in (read_repo(root / "semantic") if blocks is None else blocks)
        if block.kind == "dataset"
        for metric in block.fields
        if metric.kind == "metric"
    }
    budget: set[str] = set()
    for write_definition in load_writes(root):
        if write_definition.folder == "records" and write_definition.name == "budget":
            listed = write_definition.document.get("attach", {}).get("metrics", [])
            # Goals read a budget from plan_<metric>. Where every metric takes a
            # target, one without a plan keeps its level in the plan file.
            budget.update(
                {name for name in metrics if f"plan_{name}" in metrics}
                if listed == "any"
                else (name.rsplit(".", 1)[-1] for name in listed)
            )

    plan_root: str = document["root"]
    show: dict[str, list[str]] = document["show"]
    guardrails: list[str] = document["guardrails"]
    levels: dict[str, Decimal | int] = document.get("levels", {})
    changes: dict[str, Decimal | int] = document.get("vs_last_year", {})
    shown = {plan_root}
    locations = {plan_root: "root"}
    for parent, children in show.items():
        for index, child in enumerate(children):
            field = f"show.{parent}[{index}]"
            if child in shown:
                refuse(
                    codes.GOALS_SHOWN_TWICE,
                    field,
                    child,
                    "A metric appears at most once in the shown tree",
                    f"Keep {child} only at {locations[child]}.",
                )
            else:
                locations[child] = field
            shown.add(child)

    reached = {plan_root}
    while (
        more := {child for parent in reached for child in show.get(parent, [])}
        - reached
    ):
        reached.update(more)
    for parent in show:
        if parent not in reached:
            refuse(
                codes.GOALS_NOT_CONNECTED,
                f"show.{parent}",
                parent,
                "Every show key belongs to the one tree under root",
                f"Remove show.{parent}, or show it beneath {plan_root}.",
            )
    if plan_root not in nodes:
        refuse(
            codes.GOALS_NOT_IN_TREE,
            "root",
            plan_root,
            "The root is a node of semantic/metric_tree.yml",
            "Use a tree node: " + ", ".join(sorted(nodes)),
        )
    for parent, children in show.items():
        descendants: set[str] = set()
        pending = set(graph.get(parent, ()))
        while pending:
            child = pending.pop()
            if child not in descendants:
                descendants.add(child)
                pending.update(graph.get(child, ()))
        for index, child in enumerate(children):
            if child not in descendants or child == parent:
                parents = sorted(p for p, kids in graph.items() if child in kids)
                ancestors = set(parents)
                while (
                    more := {
                        ancestor for ancestor, kids in graph.items() if kids & ancestors
                    }
                    - ancestors
                ):
                    ancestors.update(more)
                available = sorted((ancestors & reached) - {child})
                refuse(
                    codes.GOALS_NOT_IN_TREE,
                    f"show.{parent}[{index}]",
                    child,
                    "A shown child is a descendant of its shown parent "
                    "in metric_tree.yml",
                    "Show it under a shown ancestor: " + ", ".join(available)
                    if available
                    else f"Remove {child} from show.{parent}.",
                )

    selected = shown | set(guardrails)
    for index, name in enumerate(guardrails):
        if name in shown:
            refuse(
                codes.GOALS_SHOWN_TWICE,
                f"guardrails[{index}]",
                name,
                "A metric appears once across the shown tree and guardrails",
                f"Remove guardrails[{index}] and keep {name} in the tree.",
            )
        else:
            locations[name] = f"guardrails[{index}]"
    directions: dict[str, Direction] = {}
    targets: dict[str, GoalTarget] = {}
    for name in sorted(selected):
        location = locations[name]
        if name not in metrics:
            refuse(
                codes.GOALS_UNKNOWN_METRIC,
                location,
                name,
                "Every goal and guardrail is a semantic metric",
                "Use a semantic metric: "
                + ", ".join(get_close_matches(name, sorted(metrics), n=3, cutoff=0))
                if metrics
                else "Declare a semantic metric before referencing it.",
            )
            continue
        tags = metrics[name].tags
        direction_tags = [
            tag.removeprefix("direction:")
            for tag in tags
            if tag.startswith("direction:")
        ]
        if len(direction_tags) != 1 or direction_tags[0] not in DIRECTIONS:
            refuse(
                codes.GOALS_NO_DIRECTION,
                location,
                direction_tags,
                "A goal has its own higher_is_better, lower_is_better "
                "or in_band direction",
                f"Set one direction tag on {name}, "
                "such as @tag('direction:higher_is_better').",
            )
        else:
            directions[name] = DIRECTIONS[direction_tags[0]]
        kinds = [
            kind
            for kind, present in (
                ("budget", name in budget),
                ("level", name in levels),
                ("vs_last_year", name in changes),
            )
            if present
        ]
        if not kinds:
            refuse(
                codes.GOALS_NO_TARGET,
                location,
                name,
                "Every goal and guardrail has exactly one target",
                f"Set levels.{name} to a target in the metric's unit.",
            )
        elif len(kinds) > 1 and not (name in budget and name in levels):
            refuse(
                codes.GOALS_TWO_TARGETS,
                location,
                kinds,
                "Every goal and guardrail has exactly one target",
                f"Keep only {'the budget' if name in budget else kinds[0]} for {name}.",
            )
        elif name in budget:
            targets[name] = GoalTarget("budget", None)
        elif name in levels:
            targets[name] = GoalTarget("level", Decimal(levels[name]))
        else:
            targets[name] = GoalTarget("vs_last_year", Decimal(changes[name]))
    for kind, values in (("levels", levels), ("vs_last_year", changes)):
        for name, value in values.items():
            if name not in selected:
                refuse(
                    codes.GOALS_TARGET_NOT_SHOWN,
                    f"{kind}.{name}",
                    name,
                    "Targets belong to a shown metric or guardrail",
                    f"Remove {kind}.{name}.",
                )
            if not Decimal(value).is_finite():
                refuse(
                    codes.GOALS_INVALID,
                    f"{kind}.{name}",
                    value,
                    "Targets are finite numbers",
                    "Use a finite decimal number.",
                )
            if kind == "levels" and name in budget:
                refuse(
                    codes.GOALS_LEVEL_ON_BUDGET,
                    f"levels.{name}",
                    value,
                    "A metric listed by records/budget.yml cannot have a level",
                    f"Remove levels.{name}"
                    + (f" and vs_last_year.{name}" if name in changes else "")
                    + " and use its budget.",
                )
            if kind == "vs_last_year":
                if name in metrics and "rollup:sum" not in metrics[name].tags:
                    refuse(
                        codes.GOALS_NOT_ADDITIVE,
                        f"vs_last_year.{name}",
                        metrics[name].tags,
                        "A change on last year requires rollup:sum",
                        f"Use levels.{name} instead.",
                    )
                if Decimal(value).is_finite() and Decimal(value) <= -1:
                    refuse(
                        codes.GOALS_INVALID_CHANGE,
                        f"vs_last_year.{name}",
                        value,
                        "A change on last year is a decimal fraction greater than -1",
                        "Use -0.10 for a 10% decrease.",
                    )

    status = document.get("status", {})
    band = status.get("band", {})
    thresholds = StatusThresholds(
        Decimal(status.get("at_risk", "0.98")),
        Decimal(status.get("off_track", "0.93")),
        Decimal(band.get("on_track", "0.03")),
        Decimal(band.get("at_risk", "0.08")),
    )
    threshold_values = {
        "status.at_risk": thresholds.at_risk,
        "status.off_track": thresholds.off_track,
        "status.band.on_track": thresholds.band_on_track,
        "status.band.at_risk": thresholds.band_at_risk,
    }
    defaults = {
        "status.at_risk": "0.98",
        "status.off_track": "0.93",
        "status.band.on_track": "0.03",
        "status.band.at_risk": "0.08",
    }
    for field, value in threshold_values.items():
        if not value.is_finite() or not 0 < value < 1:
            refuse(
                codes.GOALS_STATUS_THRESHOLDS,
                field,
                value,
                "A threshold is a finite number in (0, 1)",
                f"Set {field} to {defaults[field]}.",
            )
    if all(value.is_finite() for value in threshold_values.values()):
        if thresholds.off_track >= thresholds.at_risk:
            field = "status.off_track" if "off_track" in status else "status.at_risk"
            suggestion = (
                f"Set status.off_track below {thresholds.at_risk}."
                if "off_track" in status
                else f"Set status.at_risk above {thresholds.off_track} and below 1."
            )
            refuse(
                codes.GOALS_STATUS_THRESHOLDS,
                field,
                threshold_values[field],
                "status.off_track is less than status.at_risk",
                suggestion,
            )
        if thresholds.band_on_track >= thresholds.band_at_risk:
            field = (
                "status.band.on_track" if "on_track" in band else "status.band.at_risk"
            )
            suggestion = (
                f"Set status.band.on_track below {thresholds.band_at_risk}."
                if "on_track" in band
                else f"Set status.band.at_risk above {thresholds.band_on_track} "
                "and below 1."
            )
            refuse(
                codes.GOALS_STATUS_THRESHOLDS,
                field,
                threshold_values[field],
                "status.band.on_track is less than status.band.at_risk",
                suggestion,
            )
    target_gap = document.get("target_gap", "percent")
    if target_gap not in TARGET_GAPS:
        refuse(
            codes.GOALS_TARGET_GAP,
            "target_gap",
            target_gap,
            "target_gap is absolute or percent",
            "Set target_gap: absolute to open on the difference in the metric's "
            "own unit, or remove the key to open on percent.",
        )
    split_sort = document.get("split_sort")
    if split_sort is not None and split_sort not in SPLIT_SORTS:
        refuse(
            codes.GOALS_SPLIT_SORT,
            "split_sort",
            split_sort,
            "split_sort is name, so_far or gap",
            "Set split_sort: gap to open each split with the market furthest "
            "behind its target first, so_far for the largest first, name for "
            "A to Z, or remove the key to keep the plan's order.",
        )
    if findings:
        raise GoalsError(path, findings)

    def node(name: str, *, guardrail: bool = False) -> GoalNode:
        return GoalNode(
            name,
            directions[name],
            targets[name],
            () if guardrail else tuple(node(child) for child in show.get(name, [])),
        )

    return GoalPlan(
        year,
        document["title"],
        document["objective"],
        plan_root,
        node(plan_root),
        tuple(node(name, guardrail=True) for name in guardrails),
        thresholds,
        team,
        target_gap,
        split_sort,
    )
