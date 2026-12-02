# The seven graph-only fields are real dependencies omitted by anfra's catalog lineage

Observed on 2026-10-27 at `a4cf9a3`. A maintainer accepted these seven omissions; `fc63ae9` pins them as data in the real-engine comparison test.

The observed failures are missing catalog reference links, not a documented rule excluding filter, dimensionalize, or relationship arguments. Two missing paths start at dimensions declared in a dataset but referenced through their bound model. The third stops at a model measure whose definition reads another model. These are observations of the pinned engine's behavior, not a claim about an uninspected internal implementation or the upstream author's intent.

## Method and evidence

- Ran a fresh isolated container `mb_catalog_lineage_anfra`, with a fresh catalog and unchanged copies of the bundled template's models/datasets/apps. Used the existing sample dev build from `dev_anfra.py` in this worktree. No real account or provider was used.
- Image: `ghcr.io/holistics/anfra:0.13.3@sha256:7466b3a7af77dc6853fcc37c26a73189672b78a975169684ad8275b0fd4776ba`.
- Sent `POST /api/core.lineage` with `{"targets":[{"parent":"<dataset>","child":"<metric>"}]}` for each metric. Followed the exact target's `refers` links and recursively queried each dependency exactly as the equality test does. Did not interpret all fields on a model card as dependencies. Every response had all matched entities on its page, so this is not pagination.
- Pinned skill checkout: `holistics/anfra-skills@84e2b4ffc9455fe9501f7a37a3c42b352532a6a1`, read from `skills.lock.yml`. The references below name paths within that pinned checkout.

## How our reader adds these edges

`stack/runner/src/metrics_book_runner/catalog/semantic.py:69-90` scans AQL word tokens, resolves model-qualified fields within the dataset, adds dimensions at lines 85-86, and recursively expands measures and dataset-bound dimensions at lines 87-90. `read_semantic` writes the resulting dependencies as `uses` edges from the metric. Measures are deliberately flattened, not graph nodes.

For every graph-only field below, the exact graph edge is:

`metric:<named dataset>.<named metric> --uses--> dimension:<full field name>`

All seven are direct edges in our graph, although their semantic derivation can pass through a measure or computed dimension. The anfra-only dimension set is empty for all three metrics. anfra's intermediate measure nodes are an intentional representation difference and are not counted as missing graph dimensions.

## ecommerce_customers.cohort_net_sales_retention_rate

Source: `templates/ecommerce/semantic/datasets/ecommerce_customers.dataset.aml:289-296`.

The denominator at line 293 sums `fct_ecommerce_high_level__cohort_months.cohort_net_sales_in_month_zero_excl_vat_eur`. That dimension is declared in the dataset at lines 45-55, bound to the cohort model at line 46. Its definition uses the cohort-sales measure (line 52), filters month zero (line 53), and dimensionalizes by the cohort start date (line 54).

| Graph-only dimension endpoint | Construct producing our edge |
|---|---|
| `fct_ecommerce_high_level__cohort_months.cohort_net_sales_in_month_zero_excl_vat_eur` | Explicit `sum(...)` argument at dataset line 293. Reader resolves the dataset-defined dimension via its `model:` binding. |
| `fct_ecommerce_high_level__cohort_months.months_since_first_order` | Recursive expansion of that dimension's `where(... == 0)` at dataset line 53. |
| `fct_ecommerce_high_level__cohort_months.cohort_month_start_date` | Recursive expansion of its `dimensionalize(...)` argument at dataset line 54. |

Both graphs reach `fct_ecommerce_high_level__cohort_months.net_sales_excl_vat_eur` and `.has_finished_month`. The model's `total_cohort_net_sales_excl_vat` at `models/ecommerce_high_level/fct_ecommerce_high_level__cohort_months.model.aml:72-78` sums the former and filters the latter. All four raw dimensions are plain `#SOURCE` fields at model lines 20, 26, 44 and 56.

The metric's direct anfra links are only the cohort-sales measure and `has_finished_month`. Asking anfra directly for `ecommerce_customers.cohort_net_sales_in_month_zero_excl_vat_eur` returns links to the sales measure, `months_since_first_order`, and `cohort_month_start_date`. Asking for the same field under the bound model returns an empty diagram. Thus the missing path starts at the metric-to-dataset-dimension reference. It is not simply that anfra suppresses the filter or dimensionalize argument: its standalone dimension answer contains both.

The compiled metric SQL contains month-zero filtering at line 15, grouping by the cohort date at lines 10 and 17-18, and a join by that date at line 28. It sums the computed month-zero sales at line 25 and uses them as the denominator at line 33.

Conclusion: our three edges are right; anfra omits a real dependency path. The observed catalog ownership/name mismatch is not fixed merely by renaming an oracle result, because the root metric lacks the outgoing link. No `exact_grains`, window or `relative_period` is involved. The cohort calculation uses `dimensionalize` and a filter.

## ecommerce_customers.number_of_active_customers

Source: `templates/ecommerce/semantic/datasets/ecommerce_customers.dataset.aml:400-403`.

Line 401 uses the customer-month measure. Line 402 activates the existing relationship from `fct_orders_base__customer_months.month_start_date` to `dim_ecommerce_high_level__dates.calendar_month_start_date`. The latter dimension is declared in the dataset at lines 35-42, bound to the dates model, and defined as `calendar_date | month()` at line 41.

| Graph-only dimension endpoint | Construct producing our edge |
|---|---|
| `dim_ecommerce_high_level__dates.calendar_month_start_date` | Explicit right-hand endpoint of `with_relationships(...)` at dataset line 402. |
| `dim_ecommerce_high_level__dates.calendar_date` | Recursive expansion of that endpoint's `month()` definition at dataset line 41. |

Both graphs reach `fct_orders_base__customer_months.customer_month_sk`, `.is_active_customer`, and `.month_start_date`. The measure at `models/orders_base/fct_orders_base__customer_months.model.aml:60-66` counts distinct customer-month keys, filters active customers, and restricts to the maximum month start. Its three dimensions are raw `#SOURCE` fields at lines 14, 57 and 26. The underlying dates dimension is a raw `#SOURCE.calendar_date` at `models/ecommerce_high_level/dim_ecommerce_high_level__dates.model.aml:14`.

anfra's metric links include the measure and the relationship's left endpoint, but not its right endpoint. A direct request for `ecommerce_customers.calendar_month_start_date` returns its dependency on `dim_ecommerce_high_level__dates.calendar_date`; the bound-model name returns an empty diagram. As in cohort retention, the dimension exists in the catalog under the dataset but the metric's model-qualified reference is not linked.

The unfiltered compiled metric reads only customer months. This matters: the date dependency is conditional on the query context, not a claim that every execution reads dates. Compiling the unchanged metric with `filters { dim_ecommerce_high_level__dates.calendar_date matches @(2026-09) }` produces joins with `month_start_date = DATE_TRUNC('month', calendar_date)` at SQL lines 11, 22 and 33.

Conclusion: our two edges are right for static definition lineage, including the explicit relationship dependency and its calculation. anfra omits that conditional but real path. This is not a window or `relative_period` issue; the measure uses `where` and `max`, and those dependencies are already present on both sides. The full-price metric's lineage includes both ordinary model-field endpoints of its own `with_relationships`, so there is no observed blanket policy excluding relationship endpoints.

## ecommerce_inventory.full_price_sell_through_rate

Source: `templates/ecommerce/semantic/datasets/ecommerce_inventory.dataset.aml:172-177`.

Line 174 subtracts `fct_ecommerce_high_level__variant_days.total_full_price_units_returned` from full-price units sold, under `coalesce` and `with_relationships`. The returned-units measure is declared on variant days but reads order lines at `models/ecommerce_high_level/fct_ecommerce_high_level__variant_days.model.aml:167-173`.

| Graph-only dimension endpoint | Construct producing our edge |
|---|---|
| `fct_orders_base__order_lines.returned_quantity` | Recursive measure expansion of `sum(...)` at variant-days model line 172. Cross-model numeric input. |
| `fct_orders_base__order_lines.is_full_price_item` | Recursive measure expansion of `where(... == true)` on the same line. Cross-model filter input. |

Both are raw source dimensions at `models/orders_base/fct_orders_base__order_lines.model.aml:166` and `:106` respectively. They are not merely mentioned in descriptions.

Both graphs reach these six fields:

- `dim_products_base__variants.variant_id`
- `fct_orders_base__order_lines.variant_id`
- `fct_ecommerce_high_level__variant_days.full_price_units_sold`
- `fct_ecommerce_high_level__variant_days.calendar_date`
- `fct_ecommerce_high_level__variant_days.units_on_hand`
- `fct_ecommerce_high_level__variant_days.units_received`

The two `variant_id` fields come from `with_relationships` at dataset line 174. Full-price units sold comes through the model measure at line 158. The denominator's nested metrics at dataset lines 86 and 107 resolve to the model's opening-units measure at line 214 (`sum(units_on_hand)` filtered to `min(calendar_date)`) and units-received measure at line 144 (`sum(units_received)`). These paths agree. Their terminal dimensions are raw source fields.

anfra links the root metric to `total_full_price_units_returned`, but querying that exact measure yields no upstream links. In contrast, the same-model `total_full_price_units_sold` resolves to `full_price_units_sold`. The first missing path is therefore measure-to-other-model fields, not nested dataset metrics or the relationship override.

The compiler emits `SUM(order_lines.returned_quantity)` at SQL line 17 and `WHERE order_lines.is_full_price_item = TRUE` at line 21, and subtracts that aggregate from sold units at line 51. Both missing fields affect the numerator even without any explore filter.

Conclusion: our two edges are right; anfra omits a real cross-model measure dependency. It omits both a numeric value input and a filter input, so a policy excluding only filter lineage would not explain this failure.

## Documentation and decision

Pinned docs read:

- `plugins/anfra/skills/build-data-app/references/plugins/lineage.md:7-11,29-32,61-64`: lineage traces catalog references, an empty diagram can mean the catalog does not know a field, and the exact root's `refers` links are the dependency path. It does not promise an empty result means the calculation has no dependencies.
- `plugins/anfra/skills/aml/references/type_definitions/dataset.aml:32-42`: a dataset dimension has a required model binding and a definition.
- `plugins/anfra/skills/aql/references/aqlearn.md:459-499` and `references/aql/dimensionalize.md`: dimensionalize makes a model-bound dimension at the specified grouping grain.
- `plugins/anfra/skills/aql/references/aql/where.md:1-20,38-46`: filter inputs constrain the metric calculation.
- `plugins/anfra/skills/aql/references/aql/with_relationships.md:1-38`: activates existing relationships for a measure and names both endpoint fields.
- Repository `docs/decisions/anfra.md:9-21`: records the pinned version and successful basic `core.lineage` responses. It does not define exclusions or establish completeness for these constructs.

There is no documented intentional exclusion that explains these seven fields. The evidence establishes omissions of real dependencies in catalog lineage; it does not establish whether upstream treats them as bugs or known limitations. No evidence here supports deleting the edges from semantic.py.

A maintainer decided that the graph must contain everything anfra reports, with exactly these seven additional dependencies. The comparison fails on a new difference in either direction and tells the maintainer to remove a pin if anfra starts reporting it. An anfra upgrade requires rerunning these probes and reviewing every pin. No trust boundary was moved by the lineage investigation.

## Reproduce on sample data

From a core checkout with its own environment, run the comparison for every
metric. This builds sample marts, starts the pinned image with a worktree-named
container, queries exact `refers` links recursively and removes its container:

```sh
uv run pytest stack/runner/tests/catalog/test_semantic_lineage_matches_anfra.py -q
```

To reproduce the direct lineage and compiler probes, first build the same data:

```sh
uv run python templates/ecommerce/semantic/scripts/dev_anfra.py build
mkdir -p .metrics_book/state/catalog-lineage-evidence
uv run python - <<'PY' > .metrics_book/state/catalog-lineage-evidence/probes.json
import importlib.util
import json
import shutil
import subprocess
import time
from pathlib import Path

import httpx

root = Path.cwd()
spec = importlib.util.spec_from_file_location(
    "dev", root / "templates/ecommerce/semantic/scripts/dev_anfra.py"
)
dev = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dev)
repo = root / ".metrics_book/state/catalog-lineage-evidence/repo"
repo.mkdir(parents=True, exist_ok=True)
for part in dev.REPO_PARTS:
    source, target = dev.SEMANTIC / part, repo / part
    if source.is_dir():
        shutil.copytree(source, target, dirs_exist_ok=True)
    elif source.is_file():
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
shutil.copyfile(dev.ANFRA_CONFIG / "data_sources.yml", repo / ".anfra/data_sources.yml")
name = root.name + "-lineage-evidence-anfra"
subprocess.run([
    "docker", "run", "--detach", "--rm", "--name", name,
    "--publish", "127.0.0.1::7878", "--read-only", "--cap-drop=ALL",
    "--security-opt=no-new-privileges", "--tmpfs=/tmp:rw,noexec,nosuid,size=128m",
    "--memory", "768m", "--cpus", "2",
    "--tmpfs", "/home/anfra/.anfra:size=512m,uid=1000,gid=1000,mode=0700,exec",
    "--volume", f"{repo}:/repo:ro", "--volume", f"{dev.MARTS}:{dev.MARTS}:ro",
    "--workdir", "/repo", dev.anfra_image(), "serve", "--addr", "0.0.0.0:7878",
], check=True, capture_output=True)
try:
    port = subprocess.check_output(
        ["docker", "port", name, "7878/tcp"], text=True
    ).strip().rsplit(":", 1)[1]
    with httpx.Client(base_url=f"http://127.0.0.1:{port}",
                      trust_env=False, timeout=60) as client:
        deadline = time.monotonic() + 60
        while True:
            try:
                if client.post("/api/core.status", json={}).status_code == 200:
                    break
            except httpx.TransportError:
                if time.monotonic() >= deadline:
                    raise
            if time.monotonic() >= deadline:
                raise RuntimeError("anfra did not become ready")
            time.sleep(0.2)
        metrics = [
            "ecommerce_customers.cohort_net_sales_retention_rate",
            "ecommerce_customers.number_of_active_customers",
            "ecommerce_inventory.full_price_sell_through_rate",
        ]
        pending = metrics + [
            "ecommerce_customers.cohort_net_sales_in_month_zero_excl_vat_eur",
            "fct_ecommerce_high_level__cohort_months.cohort_net_sales_in_month_zero_excl_vat_eur",
            "ecommerce_customers.calendar_month_start_date",
            "dim_ecommerce_high_level__dates.calendar_month_start_date",
        ]
        lineage, compiled = {}, {}
        while pending:
            target = pending.pop()
            if target in lineage:
                continue
            parent, child = target.rsplit(".", 1)
            request = {"targets": [{"parent": parent, "child": child}]}
            response = client.post("/api/core.lineage", json=request)
            response.raise_for_status()
            lineage[target] = {"request": request, "response": response.json()}
            result, = response.json()["results"]
            assert not result.get("error"), result
            diagram = result["diagram"]
            nodes = {n["id"]: n for c in diagram["cards"]
                     for s in c.get("sections", []) for n in s["nodes"]}
            roots = [n for n in nodes.values() if n["props"]["fqn"] == target]
            assert len(roots) == 1 or diagram["total"] == 0
            pending.extend(nodes[link["to"]]["props"]["fqn"]
                           for link in (roots[0].get("links", []) if roots else [])
                           if link["type"] == "refers")
        for target in metrics:
            dataset, metric = target.split(".")
            queries = {"plain": f"explore {{ measures {{ value: {metric} }} }}"}
            if metric == "number_of_active_customers":
                queries["date_filtered"] = (
                    "explore { measures { value: number_of_active_customers } "
                    "filters { dim_ecommerce_high_level__dates.calendar_date "
                    "matches @(2026-09) } }"
                )
            for label, query in queries.items():
                request = {"dataset": dataset, "query": query, "lang": "aql"}
                response = client.post("/api/core.query.compile", json=request)
                response.raise_for_status()
                compiled[target + "/" + label] = {
                    "request": request, "response": response.json()
                }
        print(json.dumps({"lineage": lineage, "compiled": compiled}, indent=2))
finally:
    subprocess.run(["docker", "rm", "--force", name], check=True, capture_output=True)
PY
```

The JSON contains the raw responses, including compiled SQL. No production
account, embedding provider or credential is involved. The SQL line numbers
above refer to the original compiler output, not the JSON wrapper. Compare
fully qualified dimension sets after following exact-root `refers` links;
model cards can contain unrelated fields and are not dependency sets.
