"""Check `entity_keys` in semantic/metric_values.yml: a declared column holds the
key of the entity page it names, and a dbt relationships test proves it. Files
alone, no dbt run: the policy tag rule, which needs column lineage, is in
policy_tags."""

import argparse
import json
import re
from collections.abc import Iterator, Mapping
from difflib import get_close_matches
from pathlib import Path
from typing import Any

from metrics_book.checks.policy_tags import _line_under, project_of
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.output import codes
from metrics_book.project import STACK_FILE, ProjectError
from metrics_book.project.entity_keys import KEY
from metrics_book.project.metric_values import read_metric_values
from metrics_book.project.pages import entity_parameter
from metrics_book.project.policy_tags import DbtColumn, dbt_columns
from metrics_book.project.value_descriptions import passes_through
from metrics_book.semantic_rules.aml import AmlBlock, AmlField, AmlReadError, read_repo
from metrics_book.semantic_rules.tagged_fields import TaggedFields

Finding = dict[str, object]
METRIC_VALUES = "semantic/metric_values.yml"
REF = re.compile(r"""^\s*ref\(\s*(?:['"][^'"]+['"]\s*,\s*)?['"]([^'"]+)['"]\s*\)\s*$""")
# Settings under which a relationships test can pass over a key without a match.
LOOSE = ("where", "limit", "error_if")


def proves(test: Any, target: DbtColumn) -> bool:
    """Whether a column's dbt test fails on any value `target` does not hold."""
    body = test.get("relationships") if isinstance(test, Mapping) else None
    if not isinstance(body, Mapping):
        return False
    given = {**body, **(body.get("arguments") or {}), **(body.get("config") or {})}
    to = REF.match(str(given.get("to", "")))
    return (
        to is not None
        and to[1] == target.owner
        and str(given.get("field", "")).lower() == target.name.lower()
        and not any(key in given for key in LOOSE)
        and str(given.get("severity", "error")).lower() == "error"
        and given.get("enabled", True) is True
    )


def findings(root: Path) -> Iterator[Finding]:
    path = root / METRIC_VALUES
    declared = read_metric_values(root / "semantic").get(KEY)
    if not isinstance(declared, dict):
        return
    try:
        blocks = read_repo(root / "semantic")
    except AmlReadError:
        return  # The semantic check refuses an AML file it cannot read.
    text = path.read_text()
    fields = TaggedFields((), dbt_columns(root)[0], blocks, lambda _column: set())
    dimensions = {
        f"{block.name}.{field.name}": (block, field)
        for block in blocks
        for field in block.fields
        if block.kind == "model" and field.kind == "dimension"
    }
    parameters = {
        name
        for page in (root / "pages").rglob("*.yml")
        if (name := entity_parameter(page.stem))
    }

    def refuse(key: str, code: str, value: object, rule: str, fix: str) -> Finding:
        return {
            "file": str(path),
            "line": _line_under(text, KEY, key),
            "what": f"{KEY}.{key}: {rule}",
            "code": code,
            "field": f"{METRIC_VALUES}:{KEY}.{key}",
            "value": value,
            "rule": rule,
            "suggestion": fix,
        }

    def column(block: AmlBlock, field: AmlField) -> DbtColumn | None:
        """The dbt column a dimension shows exactly as it is stored."""
        written = field.definition or ""
        if field.aql or "(" in written or "::" in written:
            return None
        reads = passes_through(field.definition, field.name)
        return fields.column_of(block.name, reads[0]) if reads else None

    for key, parameter in sorted(declared.items()):
        if key not in dimensions:
            yield refuse(
                key,
                codes.ENTITY_KEYS_UNKNOWN_FIELD,
                key,
                "An entity key is an existing dimension of a model, as model.field",
                ", ".join(get_close_matches(key, sorted(dimensions), n=3))
                or f"Remove {KEY}.{key}",
            )
            continue
        pages = [name for name in dimensions if name.split(".")[-1] == parameter]
        if parameter not in parameters or len(pages) != 1:
            yield refuse(
                key,
                codes.ENTITY_KEYS_UNKNOWN_PAGE,
                parameter,
                "An entity key names the parameter of an entity page, as member "
                "for people/[member]",
                ", ".join(get_close_matches(str(parameter), sorted(parameters), n=3))
                or f"Add the entity page, or remove {KEY}.{key}",
            )
            continue
        own, target = column(*dimensions[key]), column(*dimensions[pages[0]])
        for name, found in ((key, own), (pages[0], target)):
            if found is None:
                yield refuse(
                    key,
                    codes.ENTITY_KEYS_WORKED_OUT,
                    name,
                    f"{name} must show a declared dbt column as it is stored, so "
                    "the two keys are the same values",
                    f"Define {name} as its column alone and declare the column in "
                    "the dbt YAML",
                )
        if own and target and not any(proves(test, target) for test in own.tests):
            yield refuse(
                key,
                codes.ENTITY_KEYS_UNTESTED,
                own.address,
                f"A dbt relationships test proves that every {own.address} is a "
                f"{target.address}: with severity error, and no where, limit or "
                "error_if",
                f"Add data_tests to {own.address} in {own.file}: relationships "
                f"with to: ref('{target.owner}') and field: {target.name}",
            )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("paths", nargs="+", type=Path)
    refused = False
    for root in dict.fromkeys(
        root
        for path in parser.parse_args().paths
        if (root := project_of(path.absolute()))
    ):
        try:
            for finding in findings(root):
                print(json.dumps(finding))
                refused = True
        except (ProjectError, OSError, ValueError) as error:
            print(
                json.dumps(
                    {
                        "file": str(root / STACK_FILE),
                        "line": None,
                        "what": str(error),
                        "code": codes.PROJECT_UNUSABLE,
                        "field": "project",
                        "value": str(root),
                        "rule": str(error),
                        "suggestion": "Fix the project file named by the rule.",
                    }
                )
            )
            refused = True
    return int(refused)


register(
    Check(
        "entity_keys",
        "project",
        words("{python} -m metrics_book.checks.entity_keys {files}"),
        lambda path: project_of(path) is not None,
    )
)

if __name__ == "__main__":
    raise SystemExit(main())
