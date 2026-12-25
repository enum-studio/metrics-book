"""`dbt build` of the stand-in account: the project's own build on DuckDB, whose tables
then go into the folder that stands for BigQuery."""

import json
import os
import subprocess
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import duckdb
import pyarrow as pa
import yaml
from cloud_build_dbt import read_table, result, start_partitions, write_partitions
from e2e_stand_in_load import FILE

# What the lake holds a BigQuery NUMERIC as.
MONEY = pa.decimal128(38, 9)
KEPT = "stg_e2e__events_kept"


def value_of(argv: list[str], flag: str) -> str:
    return argv[argv.index(flag) + 1]


def write_profile(folder: Path, marts: Path) -> None:
    target = {
        "type": "duckdb",
        "path": str(folder / FILE),
        "schema": "public",
        "threads": 4,
        # generate_database_name puts every mart of a duckdb build in this one.
        "attach": [{"path": str(marts), "alias": "lake"}],
    }
    document = {"metrics_book": {"target": "prod", "outputs": {"prod": target}}}
    (folder / "profiles.yml").write_text(yaml.safe_dump(document))


def fill(marts: Path, dataset: Path) -> None:
    """The marts the core copied into this run's dataset, for dbt to add to."""
    marts.unlink(missing_ok=True)
    with duckdb.connect(str(marts)) as connection:
        connection.execute("set TimeZone = 'UTC'")
        connection.execute("create schema marts")
        for path in dataset.glob("*.arrow"):
            connection.register("copied", read_table(path))
            connection.execute(
                f'create table marts."{path.stem}" as select * from copied'
            )


def as_bigquery(table: Any) -> Any:
    """The table with the types BigQuery would have made of its contract."""
    fields = []
    for field in table.schema:
        kind = field.type
        if pa.types.is_decimal(kind) and (kind.precision, kind.scale) != (10, 2):
            kind = MONEY
        elif pa.types.is_integer(kind):
            kind = pa.int64()
        elif pa.types.is_timestamp(kind):
            kind = pa.timestamp("us", "UTC" if kind.tz else None)
        elif pa.types.is_large_string(kind) or pa.types.is_dictionary(kind):
            kind = pa.string()
        fields.append(pa.field(field.name, kind))
    return table.cast(pa.schema(fields))


def write_out(connection: Any, cloud: Path, node: Mapping[str, Any]) -> None:
    dataset = cloud / node["schema"]
    # dbt makes a missing dataset itself, which any Viewer could then read.
    assert dataset.is_dir(), f"dbt would make {node['schema']}"
    path = dataset / f"{node['alias']}.arrow"
    if node["config"]["materialized"] == "view":
        path.with_suffix(".sql").write_text(node["raw_code"])
        return
    is_mart = node["schema"].startswith("marts__")
    place = "lake.marts" if is_mart else node["schema"]
    table = as_bigquery(
        connection.sql(f'select * from {place}."{node["alias"]}"').to_arrow_table()
    )
    old = read_table(path).to_pylist() if path.exists() else []
    with pa.ipc.new_stream(path, table.schema) as writer:
        writer.write_table(table)
    if node["config"].get("partition_by"):
        if not old:
            start_partitions(path, node["config"])
        write_partitions(path, table.to_pylist(), old)


def write_kept(connection: Any, cloud: Path, node: Mapping[str, Any]) -> None:
    """The materialized view, which DuckDB has not: its rows, as BigQuery keeps them."""
    table = connection.sql(
        "select shop, count(*) as events from staging.stg_e2e__events group by shop"
    ).to_arrow_table()
    path = cloud / node["schema"] / f"{node['alias']}.arrow"
    with pa.ipc.new_stream(path, table.schema) as writer:
        writer.write_table(table)


def build(cloud: Path, argv: list[str]) -> int:
    assert argv[0] == "build", argv
    target = Path(value_of(argv, "--target-path"))
    # dbt parsed the project for BigQuery in this folder, in the select step, and said
    # beside it what the run builds.
    manifest = json.loads((target / "manifest.json").read_text())
    answered = json.loads((target.parent / "selected.json").read_text())
    building = set(answered["nodes"]["building"])
    run = os.environ["MB_RUN_ID"].replace("-", "")[:12]
    marts = cloud / "lake.duckdb"
    fill(marts, cloud / f"marts__{run}")
    write_profile(cloud, marts)
    own = cloud / "target"
    chosen = (
        # A test's id ends in a hash, and dbt selects it by its name alone.
        ["--select", *(name_of(manifest, unique_id) for unique_id in sorted(building))]
        if "--select" in argv
        else ["--exclude", value_of(argv, "--exclude")]
    )
    completed = subprocess.run(
        [
            str(Path(sys.executable).with_name("dbt")),
            "build",
            *("--target", "prod", "--profiles-dir", str(cloud)),
            *("--project-dir", value_of(argv, "--project-dir")),
            *("--target-path", str(own), "--log-path", str(cloud / "logs")),
            *("--indirect-selection", "empty" if "--select" in argv else "buildable"),
            *chosen,
            *(["--full-refresh"] if "--full-refresh" in argv else []),
        ],
        check=False,
    )
    results = json.loads((own / "run_results.json").read_text())
    done = {each["unique_id"]: each["status"] for each in results["results"]}
    nodes = {**manifest["nodes"], **manifest["functions"]}
    with duckdb.connect(str(cloud / FILE)) as connection:
        connection.execute("set TimeZone = 'UTC'")
        connection.execute(f"attach '{marts}' as lake (read_only)")
        for unique_id in building:
            node = nodes.get(unique_id, {})
            if done.get(unique_id) == "success" and node["resource_type"] == "model":
                write_out(connection, cloud, node)
            elif unique_id not in done and unique_id.startswith(
                ("function.", f"model.{manifest['metadata']['project_name']}.{KEPT}")
            ):
                # DuckDB has neither, so the project leaves them out there.
                if node["resource_type"] == "model":
                    write_kept(connection, cloud, node)
                results["results"].append(result(unique_id, "success"))
    invocation = manifest["metadata"]["invocation_id"]
    results["metadata"]["invocation_id"] = invocation
    (target / "run_results.json").write_text(json.dumps(results))
    return completed.returncode


def name_of(manifest: Mapping[str, Any], unique_id: str) -> str:
    kind, _, rest = unique_id.split(".", 2)
    if kind == "unit_test":
        return str(manifest["unit_tests"][unique_id]["name"])
    if kind == "test":
        return str(manifest["nodes"][unique_id]["name"])
    return rest
