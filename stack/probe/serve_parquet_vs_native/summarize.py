"""Medians across rounds per variant and page, from anfra_bench.py's results.json."""

import json
import statistics
import sys

with open(sys.argv[1]) as stream:
    results = json.load(stream)
rounds = results["rounds"]
variants = sorted(rounds[0]["results"])
pages = [page for page in rounds[0]["results"][variants[0]] if page != "start_cgroup"]
print(
    "build:",
    {
        k: (round(v, 2) if isinstance(v, float) else v)
        for k, v in results["build"].items()
    },
)


def median(values):
    values = [v for v in values if v is not None]
    return round(statistics.median(values), 1) if values else None


for page in pages:
    print(f"\n{page}")
    print(
        f"{'variant':8} {'cold wh ms':>10} {'warm wh ms':>10} {'cold cpu':>9} "
        f"{'warm cpu':>9} {'mem MB':>7} {'peak MB':>7} {'blk/err':>7}"
    )
    for variant in variants:
        rows = [r["results"][variant][page] for r in rounds]
        blocks = rows[0]["blocks"]
        errors = sum(1 for b in blocks if b["error"])
        memory = median(
            r["memory_after"].get("anon_mb", 0) + r["memory_after"].get("file_mb", 0)
            for r in rows
        )
        print(
            f"{variant:8} {median(r['cold_warehouse_ms'] for r in rows):>10} "
            f"{median(r['warm_warehouse_ms'] for r in rows):>10} "
            f"{median(r['cold_page_cpu_ms'] for r in rows):>9} "
            f"{median(r['warm_page_cpu_ms_med'] for r in rows):>9} "
            f"{memory:>7} "
            f"{median(r['memory_after'].get('peak_mb') for r in rows):>7} "
            f"{len(blocks)}/{errors:>3}"
        )
    hashes = {
        variant: [
            [b["hash"] for b in r["results"][variant][page]["blocks"]] for r in rounds
        ]
        for variant in variants
    }
    differing = sum(
        1
        for index in range(len(hashes[variants[0]][0]))
        if len({h[index] for v in variants for h in hashes[v]}) > 1
    )
    print(f"differing answers across variants and rounds: {differing}")
    # Per block, warm warehouse median across rounds, for the page's blocks.
    if len(blocks) <= 16:
        for index, block in enumerate(blocks):
            cells = []
            for variant in variants:
                warm = median(
                    r["results"][variant][page]["blocks"][index]["warm_warehouse_med"]
                    for r in rounds
                )
                cold = median(
                    r["results"][variant][page]["blocks"][index]["cold"].get(
                        "warehouse"
                    )
                    for r in rounds
                )
                cells.append(f"{variant} {cold}/{warm}")
            print(f"  {block['block'][:28]:28} " + "  ".join(cells))

# Per block: the median cold and warm warehouse ms of each variant across rounds.
print("\nper block, warehouse ms, cold / warm")
for page in pages:
    blocks = [b["block"] for b in rounds[0]["results"][variants[0]][page]["blocks"]]
    for index, block in enumerate(blocks):
        cells = []
        for variant in variants:
            runs = [r["results"][variant][page]["blocks"][index] for r in rounds]
            cold = median(b["cold"].get("warehouse") for b in runs)
            warm = median(b["warm_warehouse_med"] for b in runs)
            cells.append(f"{variant} {cold} / {warm}")
        print(f"{page}/{block}: " + ", ".join(cells))
