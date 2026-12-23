"""`dbt build` and `dbt docs generate` of the project in cloud_build_support, over a
folder in place of BigQuery. A child process runs this, so it imports no test kit."""

import json
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

import pyarrow as pa


def order_schema() -> Any:
    return pa.schema([("order_id", pa.int64()), ("customer", pa.string())])


def write_table(path: Path, rows: Sequence[Mapping[str, Any]], schema: Any) -> None:
    with pa.ipc.new_stream(path, schema) as writer:
        writer.write_table(pa.Table.from_pylist(list(rows), schema=schema))


def read_table(path: Path) -> Any:
    with pa.ipc.open_stream(path.read_bytes()) as reader:
        return reader.read_all()


def stand_in_dbt(cloud: Path, argv: list[str]) -> None:
    target = Path(argv[argv.index("--target-path") + 1])
    # dbt has parsed the project in this folder, in the select step.
    manifest = json.loads((target / "manifest.json").read_text())
    if argv[0] == "docs":
        document_tables(cloud, manifest, target)
        return
    script = json.loads((cloud / "script.json").read_text())
    source = json.loads((cloud / "source.json").read_text())
    nodes = manifest["nodes"]
    results, orders = [], []
    for name in ("stg_orders", "fct_orders", "dim_customers"):
        node = nodes[f"model.shop.{name}"]
        dataset = cloud / node["schema"]
        # dbt makes a missing dataset itself, which any Viewer could then read.
        assert dataset.is_dir(), f"dbt would make {node['schema']}"
        table = dataset / f"{name}.arrow"
        schema = order_schema()
        if name == "stg_orders":
            rows = orders = source
        elif name == "fct_orders":
            fresh = not table.exists() or (
                "--full-refresh" in argv
                and node["config"].get("full_refresh") is not False
            )
            kept = [] if fresh else read_table(table).to_pylist()
            known = {row["order_id"] for row in kept}
            rows = [*kept, *(row for row in orders if row["order_id"] not in known)]
        else:
            customers = sorted({row["customer"] for row in orders})
            rows, schema = [{"customer": each} for each in customers], schema.remove(0)
        write_table(table, rows, schema)
        node["compiled_code"] = compiled(node, nodes)
        results.append(result(f"model.shop.{name}", "success"))
    failed = bool(script.get("fail_test"))
    for unique_id, node in nodes.items():
        if node["resource_type"] == "test":
            results.append(result(unique_id, "fail" if failed else "pass"))
    (target / "manifest.json").write_text(json.dumps(manifest))
    (target / "run_results.json").write_text(
        json.dumps(
            {
                "metadata": {
                    "generated_at": "2026-12-23T10:00:00+00:00",
                    "invocation_id": manifest["metadata"]["invocation_id"],
                },
                "args": {"target": "prod"},
                "results": results,
            }
        )
    )
    raise SystemExit(1 if failed else 0)


def compiled(node: Mapping[str, Any], nodes: Mapping[str, Any]) -> str:
    text = str(node["raw_code"])
    for name in ("stg_orders",):
        place = nodes[f"model.shop.{name}"]
        text = text.replace(
            f"{{{{ ref('{name}') }}}}", f"`test`.`{place['schema']}`.`{name}`"
        )
    text = text.replace("{{ source('shop', 'orders') }}", "`test`.`raw_shop`.`orders`")
    text = text[text.index("}}") + 2 :]
    if "{%" in text:
        text = text[: text.index("{%")] + text[text.rindex("%}") + 2 :]
    return text.strip()


def result(unique_id: str, status: str) -> dict[str, Any]:
    return {
        "unique_id": unique_id,
        "status": status,
        "message": None,
        "timing": [],
        "execution_time": 0.1,
        "adapter_response": {},
        "failures": 1 if status == "fail" else None,
    }


def document_tables(cloud: Path, manifest: Mapping[str, Any], target: Path) -> None:
    nodes = {}
    for unique_id, node in manifest["nodes"].items():
        table = cloud / node["schema"] / f"{node['alias']}.arrow"
        if node["resource_type"] == "model" and table.exists():
            nodes[unique_id] = {
                "metadata": {
                    "type": "table",
                    "database": node["database"],
                    "schema": node["schema"],
                    "name": node["alias"],
                },
                "columns": {
                    name: {"name": name, "type": "STRING", "index": index + 1}
                    for index, name in enumerate(read_table(table).column_names)
                },
            }
    (target / "catalog.json").write_text(
        json.dumps({"metadata": {}, "nodes": nodes, "sources": {}})
    )
