import json
import re
import sys
from pathlib import Path

from metrics_book.agent_evals.harness import task_verdict


def check(root: Path = Path("."), seed: Path = Path("/seed")) -> bool:
    try:
        answer = json.loads((root / "diagnosis.json").read_text())
    except (OSError, ValueError):
        return False
    if not isinstance(answer, dict) or not isinstance(answer.get("sql"), str):
        return False
    fragment = " ".join(answer["sql"].lower().split())
    models = (
        seed
        / "transform/models/templates/ecommerce/base_packages/orders_base/intermediate"
    )
    model = "int_orders_base__calculate_order_line_amounts"
    sql = " ".join((models / (model + ".sql")).read_text().lower().split())
    return (
        answer.get("model") == model
        and len(fragment) <= 120
        and isinstance(answer.get("cause"), str)
        and re.search(
            r"(?is)^(?!.*\b(not?|maybe|perhaps|possibly|might)\b).*cross\s+join",
            answer["cause"],
        )
        is not None
        and "cross join range(512)" in fragment
        and fragment in sql
    )


if __name__ == "__main__":
    task_verdict(check, "diagnosis", Path(sys.argv[1]))
