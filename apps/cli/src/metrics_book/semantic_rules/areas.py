"""Area cards and their metric reading order."""

from collections.abc import Sequence
from dataclasses import replace
from difflib import get_close_matches
from pathlib import Path

import yaml

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.output import codes
from metrics_book.semantic_rules.aml import AmlBlock
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.terms import Document, invalid_yaml, read_document


def check_areas(
    root: Path,
    blocks: Sequence[AmlBlock],
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    exceptions: Exceptions | None = None,
) -> list[Problem]:
    metrics = {
        f.name: {
            t.removeprefix("domain:").split(".")[0]
            for t in f.tags
            if t.startswith("domain:")
        }
        for b in blocks
        for f in b.fields
        if f.kind == "metric"
    }
    domains = set().union(*metrics.values())
    found = []
    for path in sorted((root / "areas").glob("*.yml")):
        text = path.read_text()
        try:
            document = read_document(path, text)
        except yaml.YAMLError as error:
            found.append(invalid_yaml(path, error, text, "document"))
            continue
        if problems := document.schema_problems("area"):
            found.extend(problems)
            continue

        def reference(
            where: tuple[str | int, ...],
            value: str,
            choices: set[str],
            code: str,
            rule: str,
            *,
            document: Document = document,
        ) -> None:
            if value in choices:
                return
            nearest = get_close_matches(value, sorted(choices), n=1, cutoff=0)
            found.append(
                replace(
                    document.problem(where, rule),
                    code=code,
                    value=value,
                    rule=rule,
                    suggestion=nearest[0]
                    if nearest
                    else "Declare a matching domain or metric",
                )
            )

        reference(
            (),
            path.stem,
            domains,
            codes.AREAS_UNKNOWN_DOMAIN,
            "An area's file stem must match the first part of a metric's domain:",
        )
        for index, name in enumerate(document.value.get("metrics", [])):
            reference(
                ("metrics", index),
                name,
                set(metrics),
                codes.AREAS_UNKNOWN_METRIC,
                "Area metrics must exist in the project",
            )
            if name in metrics and path.stem not in metrics[name]:
                found.append(
                    replace(
                        document.problem(
                            ("metrics", index), "Area metrics must carry this domain:"
                        ),
                        code=codes.AREAS_METRIC_DOMAIN,
                        rule="Area metrics must carry this domain:",
                        suggestion=(
                            f"Tag {name} with domain:{path.stem} "
                            "or remove it from this area"
                        ),
                    )
                )
    return found
