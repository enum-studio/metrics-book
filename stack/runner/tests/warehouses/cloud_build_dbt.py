"""`dbt build` and `dbt docs generate` of the project in cloud_build_support, over a
folder in place of BigQuery. A child process runs this, so it imports no test kit."""

import json
import re
import subprocess
import sys
import time
from collections import Counter
from collections.abc import Mapping, Sequence
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

import duckdb
import pyarrow as pa

TABLE_NAME = re.compile(r"`test`\.`(\w+)`\.`(\w+)`")


def order_schema() -> Any:
    return pa.schema([("order_id", pa.int64()), ("customer", pa.string())])


def write_table(path: Path, rows: Sequence[Mapping[str, Any]], schema: Any) -> None:
    with pa.ipc.new_stream(path, schema) as writer:
        writer.write_table(pa.Table.from_pylist(list(rows), schema=schema))


def read_table(path: Path) -> Any:
    with pa.ipc.open_stream(path.read_bytes()) as reader:
        return reader.read_all()


def partition_id(value: Any, grain: str) -> str:
    """BigQuery's id of the partition a date or a time is in."""
    if value is None:
        return "__NULL__"
    if not 1960 <= value.year <= 2159:
        return "__UNPARTITIONED__"
    parts = {"year": 4, "month": 6, "day": 8, "hour": 10}
    hour = getattr(value, "hour", 0)
    text = f"{value.year:04}{value.month:02}{value.day:02}{hour:02}"
    return text[: parts[grain]]


def visit_schema(kind: str) -> Any:
    dated = {
        "date": pa.date32(),
        "datetime": pa.timestamp("us"),
        "timestamp": pa.timestamp("us", "UTC"),
    }[kind]
    return pa.schema(
        [("visit_id", pa.int64()), ("visited_at", dated), ("shop", pa.string())]
    )


def visited_at(text: str | None, kind: str) -> date | datetime | None:
    if text is None:
        return None
    if kind == "date":
        return date.fromisoformat(text)
    moment = datetime.fromisoformat(text)
    return moment if kind == "datetime" else moment.replace(tzinfo=UTC)


def start_partitions(table: Path, config: Mapping[str, Any]) -> None:
    """The record of a table made anew, by its model's partition_by."""
    table.with_suffix(".partitions.json").write_text(
        json.dumps(
            {
                "field": config["partition_by"]["field"],
                "grain": config["partition_by"]["granularity"],
                "filter": bool(config.get("require_partition_filter")),
                "times": {},
                "written": 0,
            }
        )
    )


def write_partitions(
    table: Path, rows: Sequence[Mapping[str, Any]], old: Sequence[Mapping[str, Any]]
) -> None:
    """Moves the time of each partition that got a row, or a row with another value.
    A partition that only lost rows keeps its time, as Google says it may."""
    path = table.with_suffix(".partitions.json")
    held = json.loads(path.read_text())
    grain, now = held["grain"], time.time_ns() // 1000

    def counted(rows: Sequence[Mapping[str, Any]]) -> Counter[tuple[str, str]]:
        # Each row beside its partition: a value such as a list has no hash.
        return Counter(
            (partition_id(row[held["field"]], grain), repr(list(row.values())))
            for row in rows
        )

    for partition, _ in counted(rows) - counted(old):
        held["times"][partition] = now
    if counted(rows) != counted(old):
        held["written"] = now
    path.write_text(json.dumps(held))


def merge_visits(cloud: Path, node: Mapping[str, Any], full: bool) -> None:
    """The mart of visits, which the project partitions by a date: the rows of
    visits.json over those the table has."""
    config = node["config"]
    kind = config["partition_by"]["data_type"]
    table = cloud / node["schema"] / "fct_visits.arrow"
    asked = json.loads((cloud / "visits.json").read_text())
    old = [] if full or not table.exists() else read_table(table).to_pylist()
    rows = {row["visit_id"]: row for row in old}
    for id in asked["delete"]:
        rows.pop(id, None)
    for id, text, shop in asked["merge"]:
        at = visited_at(text, kind)
        rows[id] = {"visit_id": id, "visited_at": at, "shop": shop}
    if not old:
        start_partitions(table, config)
    write_table(table, list(rows.values()), visit_schema(kind))
    write_partitions(table, list(rows.values()), old)


def stand_in_dbt(cloud: Path, argv: list[str]) -> None:
    target = Path(argv[argv.index("--target-path") + 1])
    if argv[0] == "docs" and "--no-compile" not in argv:
        compile_again(argv, target)
    # dbt has parsed the project in this folder, in the select step.
    manifest = json.loads((target / "manifest.json").read_text())
    if argv[0] == "docs":
        document_tables(cloud, manifest, target)
        return
    script = json.loads((cloud / "script.json").read_text())
    source = json.loads((cloud / "source.json").read_text())
    nodes = manifest["nodes"]
    # The select step asked dbt itself, beside this folder.
    asked = json.loads((target.parent / "selected.json").read_text())
    building = set(asked["nodes"]["building"])
    results = []
    staging = cloud / "staging/stg_orders.arrow"
    for name in ("stg_orders", "fct_orders", "dim_customers"):
        node = nodes.get(f"model.shop.{name}")
        if node is None or node["unique_id"] not in building:
            continue
        orders = [] if name == "stg_orders" else read_table(staging).to_pylist()
        dataset = cloud / node["schema"]
        # dbt makes a missing dataset itself, which any Viewer could then read.
        assert dataset.is_dir(), f"dbt would make {node['schema']}"
        table = dataset / f"{name}.arrow"
        schema = order_schema()
        if name == "stg_orders":
            rows = source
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
    visits = nodes.get("model.shop.fct_visits")
    if visits and visits["unique_id"] in building:
        merge_visits(cloud, visits, "--full-refresh" in argv)
        visits["compiled_code"] = compiled(visits, nodes)
        results.append(result("model.shop.fct_visits", "success"))
    done = {each["unique_id"] for each in results}
    # Any other model by the SQL dbt would send, after those it reads.
    left = {id for id in building - done if id.startswith("model.")}
    while left:
        unique_id = min(
            id for id in left if not left & set(nodes[id]["depends_on"]["nodes"])
        )
        left.remove(unique_id)
        nodes[unique_id]["compiled_code"] = compiled(nodes[unique_id], nodes)
        make(cloud, nodes[unique_id])
        results.append(result(unique_id, "success"))
    results += [
        result(id, "success") for id in sorted(building) if id.startswith("function.")
    ]
    failed = bool(script.get("fail_test"))
    for unique_id, node in nodes.items():
        if node["resource_type"] == "test" and unique_id in building:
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


def compile_again(argv: list[str], target: Path) -> None:
    """dbt's own parse, and the SQL of every model: a build of part of the project
    has none of the ones it left out."""
    dbt = str(Path(sys.executable).with_name("dbt"))
    subprocess.run([dbt, "parse", *argv[2 : argv.index("--exclude")]], check=True)
    manifest = json.loads((target / "manifest.json").read_text())
    for node in manifest["nodes"].values():
        if node["resource_type"] == "model":
            node["compiled_code"] = compiled(node, manifest["nodes"])
    (target / "manifest.json").write_text(json.dumps(manifest))


def make(cloud: Path, node: Mapping[str, Any]) -> None:
    """A view keeps its SQL, which names the datasets of the run that made it. A
    table keeps what its SQL answers now."""
    place = cloud / node["schema"] / node["alias"]
    if node["config"]["materialized"] == "view":
        place.with_suffix(".sql").write_text(node["compiled_code"])
    else:
        with pa.ipc.new_stream(
            place.with_suffix(".arrow"), (rows := answer(cloud, node)).schema
        ) as writer:
            writer.write_table(rows)


def answer(cloud: Path, node: Mapping[str, Any]) -> Any:
    with duckdb.connect() as connection:

        def named(found: re.Match[str]) -> str:
            table = cloud / found[1] / f"{found[2]}.arrow"
            if not table.exists():
                view = table.with_suffix(".sql").read_text()
                return f"({TABLE_NAME.sub(named, view)})"
            connection.register(f"{found[1]}__{found[2]}", read_table(table))
            return f"{found[1]}__{found[2]}"

        return connection.sql(
            TABLE_NAME.sub(named, node["compiled_code"])
        ).to_arrow_table()


def compiled(node: Mapping[str, Any], nodes: Mapping[str, Any]) -> str:
    def named(found: re.Match[str]) -> str:
        place = nodes[f"model.shop.{found[1]}"]
        if place["config"]["materialized"] == "ephemeral":
            return f"({compiled(place, nodes)})"
        return f"`test`.`{place['schema']}`.`{found[1]}`"

    text = re.sub(r"\{\{ ref\('(\w+)'\) \}\}", named, str(node["raw_code"]))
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
