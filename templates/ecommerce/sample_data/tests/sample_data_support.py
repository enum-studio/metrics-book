from datetime import date
from typing import Any

END_DATE = date(2026, 10, 24)

type Rows = dict[str, list[dict[str, Any]]]


def generate(seed: int, scale: float, end_date: date = END_DATE) -> Rows:
    from sample_ecommerce import source

    resources = source(seed=seed, scale=scale, end_date=end_date.isoformat()).resources
    return {name: list(resource) for name, resource in resources.items()}
