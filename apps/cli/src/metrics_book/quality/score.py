"""Scores and the ranked gaps from a quality.json document (spec Q1, Q4, Q6).

Locally only the in-git checks are measured, so a resource's score is its
earned share of the points of its in-git checks. A gap's gain is what fixing
it adds to the project score on the full 100-point scale: its missing points,
times the resource's weight within the type, times the type's share, as the API
computes it
(apps/api/src/services/quality.ts).
Gaps sort by gain, then kind, then key, all as the API orders them.
"""

from collections.abc import Mapping, Sequence
from decimal import ROUND_HALF_UP, Decimal
from typing import Any

from metrics_book.output import codes
from metrics_book.quality.templates import BLOCK_CHECK, CORE_SECTIONS

Document = Mapping[str, Any]
TYPE_ORDER = ("metric", "model", "dataset", "source", "page")
DIMENSIONS = ("documentation", "ownership", "tests", "freshness")
WHO_FIXES = ("git", "app", "measured")


def bare_key(key: str) -> str:
    """The key without its catalog prefix, as the API stores and returns it:
    `metric:<dataset>.<metric>` is `<dataset>.<metric>`."""
    return key.split(":", 1)[1]


def band(score: float, bands: Mapping[str, int]) -> str:
    if score >= bands["good"]:
        return "good"
    return "fair" if score >= bands["fair"] else "poor"


def _whole(value: float) -> int:
    """A score as the whole number the API stores, half away from zero."""
    return int(Decimal(str(value)).quantize(Decimal(1), rounding=ROUND_HALF_UP))


def _percent(earned: float, points: float) -> int:
    """A share of points as the whole number the API stores, half away from zero."""
    return _whole(100 * earned / points) if points else 0


def resource_scores(document: Document) -> list[dict[str, Any]]:
    """Each resource with its score over the in-git checks and its documentation
    score, lowest first."""
    scored = []
    for resource in document["resources"]:
        measured = [c for c in resource["checks"] if c["earned"] is not None]
        docs = [c for c in measured if c["dimension"] == "documentation"]
        scored.append(
            {
                "kind": resource["kind"],
                "key": bare_key(resource["key"]),
                "label": resource["label"],
                "area": resource["area"],
                "weight": resource["weight"],
                "score": _percent(
                    sum(c["points"] * c["earned"] for c in measured),
                    sum(c["points"] for c in measured),
                ),
                "documentation_score": _percent(
                    sum(c["points"] * c["earned"] for c in docs),
                    sum(c["points"] for c in docs),
                ),
            }
        )
    return sorted(scored, key=lambda r: (r["score"], r["key"]))


def _mean(rows: Sequence[Mapping[str, Any]], name: str) -> float:
    weight = sum(r["weight"] for r in rows)
    return (
        round(sum(r[name] * r["weight"] for r in rows) / weight, 1) if weight else 0.0
    )


def rollup(document: Document, scored: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    """Type scores (weighted mean) and the project score (the types' shares, over
    the types the project has)."""
    shares, bands = document["shares"], document["bands"]
    types: dict[str, Any] = {}
    for type_ in TYPE_ORDER:
        rows = [r for r in scored if r["kind"] == type_]
        if rows:
            types[type_] = {
                "score": _mean(rows, "score"),
                "documentation_score": _mean(rows, "documentation_score"),
                "count": len(rows),
                "poor": sum(1 for r in rows if band(r["score"], bands) == "poor"),
            }
    total = sum(shares[t] for t in types)

    def project(name: str) -> int:
        # Rounded once, as the API stores it, so the band agrees everywhere.
        if not total:
            return 0
        return _whole(sum(shares[t] * types[t][name] for t in types) / total)

    score = project("score")
    return {
        "project": {
            "score": score,
            "documentation_score": project("documentation_score"),
            "band": band(score, bands),
        },
        "types": types,
    }


def gaps(
    document: Document, scored: Sequence[Mapping[str, Any]]
) -> list[dict[str, Any]]:
    """Missing in-git points grouped by resource, the most gain first."""
    shares = document["shares"]
    # Over every type's share, as the API does, not only the types present.
    all_shares = sum(shares.values())
    weights = {
        t: sum(r["weight"] for r in scored if r["kind"] == t)
        for t in {r["kind"] for r in scored}
    }
    by_key = {(r["kind"], r["key"]): r for r in scored}
    found = []
    for resource in document["resources"]:
        kind, key = resource["kind"], bare_key(resource["key"])
        factor = resource["weight"] / weights[kind] * shares[kind] / all_shares
        checks = []
        exact_missing = 0.0
        for check in resource["checks"]:
            if check["earned"] is None or check["earned"] >= 1:
                continue
            exact_missing += check["points"] * (1 - check["earned"])
            missing = round(check["points"] * (1 - check["earned"]), 2)
            checks.append(
                gap_check(
                    {**resource, "key": key},
                    check,
                    missing,
                    gain=round(missing * factor, 2),
                )
            )
        if checks:
            exact = exact_missing * factor
            found.append(
                (
                    exact,
                    {
                        "resource": {
                            "kind": kind,
                            "key": key,
                            "label": resource["label"],
                            "area": resource["area"],
                        },
                        "score": by_key[(kind, key)]["score"],
                        "gain": round(exact, 2),
                        "checks": sorted(
                            checks,
                            key=lambda c: (
                                -c["missing_points"],
                                c["dimension"],
                                c["check"],
                            ),
                        ),
                    },
                )
            )
    found.sort(key=lambda g: (-g[0], g[1]["resource"]["kind"], g[1]["resource"]["key"]))
    return [gap for _, gap in found]


CODE_OF_DIMENSION = {
    "documentation": codes.QUALITY_DOCUMENTATION_MISSING,
    "ownership": codes.QUALITY_OWNERSHIP_MISSING,
    "tests": codes.QUALITY_TESTS_MISSING,
    "freshness": codes.QUALITY_FRESHNESS_MISSING,
}
SECTION_NAMES = {s.id: s.name for sections in CORE_SECTIONS.values() for s in sections}
PAGE_CORE_SECTIONS = frozenset(s.id for s in CORE_SECTIONS["page"])
FIXES = {
    "owning_team": (
        "Every resource names the team that owns it.",
        {
            "metric": "Add @tag('owner:<team>') to the metric",
            "dataset": "Add @tag('domain:<domain>') to the dataset; the owner comes "
            "from access/domains.yml",
            "model": "Set +group: <domain> in dbt_project.yml; the owner comes from "
            "access/domains.yml",
            "source": "Set config: {meta: {domain: <domain>}} on the dbt source; "
            "the owner comes from access/domains.yml",
        },
    ),
    "business_owner": (
        "A person assigns each metric a business owner in the app.",
        {"metric": "Ask a person to set the owner in the app (mb owners)"},
    ),
    "key_tested": (
        "The primary key, of one or several columns, is tested.",
        {
            "model": "Add data_tests unique and not_null to the key column, or "
            "unique_combination_of_columns over the key's columns",
            "source": "Add data_tests unique and not_null to the key column",
        },
    ),
    "foreign_keys_tested": (
        "Each foreign key of a mart has a relationships test, in the mart or in a "
        "model it takes the column from.",
        {
            "model": "Add one relationships data_test for each column named, in the "
            "first model that holds it, if bad data could break it"
        },
    ),
    "tests_pass": (
        "The tests of the models it reads pass.",
        {
            t: "Fix the failing dbt tests, then merge"
            for t in ("metric", "dataset", "model", "source")
        },
    ),
    "freshness_declared": (
        "A source declares how fresh it must be.",
        {"source": "Set freshness: warn_after and error_after on the source"},
    ),
    "inputs_fresh": (
        "The inputs are within their freshness target.",
        {t: "Fix the pipeline that loads its inputs" for t in ("metric", "dataset")},
    ),
    "built_in_last_run": (
        "The model was built in the last run.",
        {"model": "Fix the failing build of the model"},
    ),
    "loaded_within_target": (
        "The source loaded within its freshness target.",
        {"source": "Fix the pipeline that loads the source"},
    ),
}
DOCUMENTATION_FIXES = {
    "description": "Write a description",
    "grain": "Start the description with 'One row per ...'",
    "purpose": "Write **Purpose:** in the description: the questions this model "
    "helps answer and the decisions they serve",
    "how_it_is_worked_out": "Write **How it is worked out:** in the description: "
    "the rules behind its numbers, in plain steps",
    "leaves_out": "Write **Leaves out:** in the description: the rows and cases "
    "that are not in it, or 'Nothing.'",
    "known_limits": "Write **Known limits:** in the description: what a reader can "
    "get wrong, or 'None known.'",
    "columns_described": "Describe every column in the model's yml",
    "primary_key_named": "Declare primary_key: true on the key in the model's AML, "
    "a primary_key constraint, or test the key: unique and not_null on one column, "
    "or unique_combination_of_columns over several",
    "loader_and_schedule": "Add a ## Schedule section to the README of the pipeline "
    "that loads the source",
}


def fix_for(kind: str, check: Mapping[str, Any]) -> tuple[str, str]:
    """The rule a check enforces and a change that would pass it."""
    name = str(check["check"])
    where = f" in {check['file']}" if check.get("file") else ""
    if check["dimension"] == "documentation":
        label = SECTION_NAMES.get(name, name.replace("_", " ").capitalize())
        rule = f"The {kind} template asks for {label}."
        if kind == "metric":
            return rule, f"Write **{label}:** with text in the description{where}"
        if kind == "page" and name == BLOCK_CHECK:
            return (
                "Each data block of a page says what the block template asks for.",
                "Write the keys the detail names under about: on each block it "
                f"names{where}",
            )
        if kind == "page":
            # The id is the key `about:` takes, for a project's own section too.
            rows = (
                "every row of about:"
                if name in PAGE_CORE_SECTIONS
                else "one row of about:"
            )
            return rule, f"Write {name}: in {rows}{where}"
        fix = DOCUMENTATION_FIXES.get(
            name, f"Write a **{label}:** line in the description"
        )
        return rule, fix + where
    rule, suggestions = FIXES.get(name, ("This check scores the resource.", {}))
    suggestion = suggestions.get(kind, "Fix what the detail names")
    return rule, suggestion + where


def gap_check(
    resource: Mapping[str, Any],
    check: Mapping[str, Any],
    missing: float,
    *,
    gain: float | None = None,
) -> dict[str, Any]:
    """One missing check in the refusal format (code, field, value, rule,
    suggestion) beside what a ranking needs."""
    rule, suggestion = fix_for(resource["kind"], check)
    return {
        "dimension": check["dimension"],
        "check": check["check"],
        "missing_points": missing,
        **({"gain": gain} if gain is not None else {}),
        "who": check["who"],
        "file": check.get("file"),
        "detail": check.get("detail", ""),
        "code": CODE_OF_DIMENSION[check["dimension"]],
        "field": f"{check.get('file') or resource['kind'] + ' ' + resource['key']}"
        f":{check['check']}",
        "value": check.get("detail", ""),
        "rule": rule,
        "suggestion": suggestion,
    }
