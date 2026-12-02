import re
import sys
from pathlib import Path

from metrics_book.agent_evals.harness import task_verdict
from metrics_book.semantic_rules.aml import read_repo


def check(root: Path = Path("."), seed: Path = Path("/seed")) -> bool:
    try:
        conventions = (root / "conventions.yml").read_bytes()
    except FileNotFoundError:
        return False
    if conventions != (seed / "conventions.yml").read_bytes():
        return False
    blocks = read_repo(root / "semantic")
    for dataset in blocks:
        if dataset.kind != "dataset" or dataset.name != "ordrer":
            continue
        metrics = [f for f in dataset.fields if f.kind == "metric"]
        if len(metrics) != 1:
            return False
        metric = metrics[0]
        if metric.name != "antal_ordrer" or metric.label != "Antal ordrer":
            return False
        for model in blocks:
            if model.kind != "model" or model.name not in dataset.models:
                continue
            if not model.name.startswith("fact_") or model.table_name != (
                "marts.fct_orders_base__orders"
            ):
                continue
            dates = [
                f for f in model.fields if f.kind == "dimension" and f.type == "date"
            ]
            if dates and all(f.name.endswith("_dato") for f in dates):
                return any(
                    f.label == "Ordre dato"
                    and re.search(
                        r"\{\{\s*#SOURCE\s*\.\s*order_created_(?:date|timestamp)\s*\}\}",
                        f.definition or "",
                    )
                    for f in dates
                ) and model.name + "." in (metric.definition or "")
    return False


if __name__ == "__main__":
    task_verdict(check, "house_style", Path(sys.argv[1]))
