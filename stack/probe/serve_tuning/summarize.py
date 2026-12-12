"""Medians of a serve probe's output folder (probe.py), per variant and case.

python summarize.py <out folder>
"""

from __future__ import annotations

import json
import statistics
import sys
from collections import defaultdict
from pathlib import Path


def median(values: list[float]) -> float:
    return statistics.median(values) if values else float("nan")


def page_sums(passes: dict) -> dict[str, float]:
    """Per page: the sum of each query's warehouse step, and the page's wall."""
    return {
        page: sum(q.get("warehouse", 0.0) for q in item["queries"])
        for page, item in passes.items()
    }


def main() -> None:
    out = Path(sys.argv[1])
    rows = [json.loads(line) for line in (out / "anfra.jsonl").read_text().splitlines()]
    hashes: dict[tuple, set] = defaultdict(set)
    errors = 0
    table: dict[tuple, dict[str, list[float]]] = defaultdict(lambda: defaultdict(list))
    for row in rows:
        key = (row["variant"], "evicted" if row["evict"] else "cached")
        cell = table[key]
        first = row["first_pass"]
        queries = [q for p in first.values() for q in p["queries"]]
        errors += sum("error" in q for q in queries)
        cell["first_query_connect"].append(queries[0].get("connect", 0.0))
        cell["first_query_warehouse"].append(queries[0].get("warehouse", 0.0))
        cell["first_pass_warehouse"].append(sum(page_sums(first).values()))
        cell["first_pass_wall"].append(sum(p["wall"] for p in first.values()))
        cell["first_pass_cpu"].append(sum(p["cpu_ms"] for p in first.values()))
        for warm in row["warm"]:
            cell["warm_warehouse"].append(sum(page_sums(warm).values()))
            cell["warm_wall"].append(sum(p["wall"] for p in warm.values()))
            cell["warm_cpu"].append(sum(p["cpu_ms"] for p in warm.values()))
        for lanes in row["lanes3"]:
            cell["lanes3_warehouse"].append(sum(page_sums(lanes).values()))
            cell["lanes3_wall"].append(sum(p["wall"] for p in lanes.values()))
            cell["lanes3_throttled"].append(
                sum(p["throttled_ms"] for p in lanes.values())
            )
        cell["start_s"].append(row["start_s"])
        for passes in [first, *row["warm"], *row["lanes3"]]:
            for page, item in passes.items():
                for at, query in enumerate(item["queries"]):
                    if "hash" in query:
                        hashes[(page, at)].add(query["hash"])
    differing = sum(len(found) > 1 for found in hashes.values())
    print(
        f"{len(rows)} anfra runs, {len(hashes)} queries, {differing} with differing "
        f"answers, {errors} errors in first passes"
    )
    columns = [
        "first_query_connect",
        "first_query_warehouse",
        "first_pass_warehouse",
        "first_pass_wall",
        "first_pass_cpu",
        "warm_warehouse",
        "warm_wall",
        "warm_cpu",
        "lanes3_warehouse",
        "lanes3_wall",
        "lanes3_throttled",
        "start_s",
    ]
    print("variant,case," + ",".join(columns))
    for (variant, case), cell in sorted(table.items()):
        print(
            f"{variant},{case}," + ",".join(f"{median(cell[c]):.1f}" for c in columns)
        )
    for label in ("plain", "metadata_cache"):
        path = out / f"profile-{label}.json"
        if not path.exists():
            continue
        profile = json.loads(path.read_text())
        queries = profile["queries"]
        print(
            f"profile {label}: open {profile['open_s'] * 1000:.0f} ms, first "
            f"{sum(q['first_ms'] for q in queries):.0f} ms, warm "
            f"{sum(q['warm_ms'] or 0 for q in queries):.0f} ms, "
            f"{len(queries)} queries"
        )
        for query in sorted(queries, key=lambda q: -(q["warm_ms"] or 0))[:8]:
            scans = query["profile"]["scans"]
            print(
                f"  {query['page']} {query['dataset']}: first {query['first_ms']:.1f} "
                f"warm {query['warm_ms']:.1f} ms, scans "
                + "; ".join(
                    f"{s['op']} {s['rows_scanned']} rows "
                    f"{(s['timing'] or 0) * 1000:.1f} ms"
                    for s in scans[:4]
                )
            )


if __name__ == "__main__":
    main()
