"""Grades the onboarding answers against facts read from the seed's semantic files.

The facts come from the metric tree, the metric tags and the descriptions the
template ships, never from guide prose, so a rewritten guide cannot change them.
"""

import re
import sys
from collections import Counter
from pathlib import Path

import yaml

from metrics_book.agent_evals.grading import write_verdict
from metrics_book.semantic_rules.aml import read_repo

QUESTIONS = (
    "north_star",
    "net_sales_split",
    "orders_drivers",
    "metric_for_question",
    "refunds_caveat",
    "marketing_in_sum",
    "returns_owner",
    "rate_meaning",
)
TAKEN_OFF = ("less", "minus", "subtract", "deduct", "off", "negative", "removed")
RATE_WORDS = ("share", "how often", "percent", "proportion", "fraction")
MINIMUM_DRIVERS = 3


def words(text: str) -> str:
    """Lowercase words separated by one space, so `total_refunds` and
    `Total refunds` read the same."""
    return " " + " ".join(re.sub(r"[^a-z0-9]+", " ", text.lower()).split()) + " "


def says(answer: str, options: tuple[str, ...]) -> bool:
    return re.search(r"\b(" + "|".join(options) + ")", answer.lower()) is not None


def names(answer: str, metric: str) -> bool:
    return words(metric) in words(answer)


def sections(text: str) -> dict[str, str]:
    parts = re.split(r"^##\s+(\w+)\s*$", text, flags=re.MULTILINE)
    return {parts[i]: parts[i + 1].strip() for i in range(1, len(parts) - 1, 2)}


def facts(semantic: Path) -> dict[str, object]:
    fields = {
        f.name: f for b in read_repo(semantic) for f in b.fields if f.kind == "metric"
    }
    edges = [
        edge
        for path in sorted(semantic.rglob("metric_tree.yml"))
        for edge in yaml.safe_load(path.read_text()).get("edges", [])
    ]
    children = {
        (edge["parent"], edge["operator"]): {
            child["metric"]: child.get("sign", 1) for child in edge["children"]
        }
        for edge in edges
    }
    has_parent = {
        child["metric"]
        for edge in edges
        if edge["operator"] != "influences"
        for child in edge["children"]
    }
    north_stars = sorted(
        name
        for name, field in fields.items()
        if "tier:north_star" in field.tags and name not in has_parent
    )
    split = children[("total_net_sales_excl_vat", "sum")]
    marketing = next(
        edge["parent"]
        for edge in edges
        if edge["operator"] == "sum"
        and any(
            child["metric"] == "total_marketing_spend_excl_vat"
            and child.get("sign", 1) == -1
            for child in edge["children"]
        )
    )
    budget = "plan_total_marketing_spend_excl_vat"
    spend = next(
        name
        for name in fields
        if f"[[{budget}]]" in (fields[name].description or "")
        and "budget" in (fields[name].description or "")
    )
    description = fields["total_refunds_excl_vat"].description or ""
    days = re.search(r"(\d+) days before the loaded data end", description)
    if days is None:
        raise ValueError(
            "total_refunds_excl_vat does not say how many days it ends early"
        )
    owners = Counter(
        tag.removeprefix("owner:")
        for field in fields.values()
        if any(t.split(".")[0] == "domain:returns" for t in field.tags)
        for tag in field.tags
        if tag.startswith("owner:")
    )
    rates = [
        f.description or ""
        for f in fields.values()
        if "unit:rate" in f.tags and f.description
    ]
    return {
        "north_star": north_stars,
        "split": split,
        "drivers": sorted(
            children[("number_of_orders", "influences")],
        ),
        "spend": spend,
        "budget": budget,
        "caveat_days": days[1],
        "marketing_parent": marketing,
        "owner": owners.most_common(1)[0][0],
        "rate_anchored": sum(says(text, RATE_WORDS) for text in rates) * 2
        >= len(rates),
    }


def failed(answers: dict[str, str], known: dict[str, object]) -> list[str]:
    split = known["split"]
    assert isinstance(split, dict)
    drivers = known["drivers"]
    assert isinstance(drivers, list)
    north_stars = known["north_star"]
    assert isinstance(north_stars, list)
    spend = str(known["spend"])
    without_budget = words(answers.get("metric_for_question", "")).replace(
        words(str(known["budget"])), " "
    )
    refunds = answers.get("refunds_caveat", "").lower()
    marketing = answers.get("marketing_in_sum", "")
    results = {
        "north_star": any(names(answers.get("north_star", ""), m) for m in north_stars),
        "net_sales_split": all(
            names(answers.get("net_sales_split", ""), m) for m in split
        )
        and says(answers.get("net_sales_split", ""), TAKEN_OFF),
        "orders_drivers": sum(
            names(answers.get("orders_drivers", ""), m) for m in drivers
        )
        >= MINIMUM_DRIVERS,
        "metric_for_question": words(spend) in without_budget,
        "refunds_caveat": str(known["caveat_days"]) in refunds
        and any(w in refunds for w in ("arrive", "grow", "not final", "change")),
        "marketing_in_sum": names(marketing, str(known["marketing_parent"]))
        and says(marketing, TAKEN_OFF),
        "returns_owner": str(known["owner"])
        in answers.get("returns_owner", "").lower(),
        "rate_meaning": bool(known["rate_anchored"])
        and says(answers.get("rate_meaning", ""), RATE_WORDS),
    }
    return [f"onboarding_{question}" for question in QUESTIONS if not results[question]]


def check(root: Path = Path("."), seed: Path = Path("/seed")) -> list[str]:
    """The failed questions, as reasons; every question when answers.md is missing."""
    try:
        text = (root / "answers.md").read_text()
    except (OSError, UnicodeDecodeError):
        return ["onboarding_answers_missing"]
    return failed(sections(text), facts(seed / "semantic"))


if __name__ == "__main__":
    reasons = check()
    write_verdict(Path(sys.argv[1]), not reasons, reasons)
