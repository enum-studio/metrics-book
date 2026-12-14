import shutil
import subprocess
import sys
from pathlib import Path

import psycopg
import pytest
from jobs.jobs_support import Runs
from jobs.snapshot_support import rebase_lake_catalogs
from testkit.dbt import run_dbt
from testkit.postgres import Database

from metrics_book.project import load_project
from metrics_book_runner.jobs import catalog
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse


def test_template_metric_has_a_column_path_to_raw_order_lines(
    database: Database,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    template_semantic_state: Path,
) -> None:
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    root = tmp_path / "project"
    mb = str(Path(sys.executable).with_name("mb"))
    subprocess.run(
        [mb, "init", str(root), "--name", "lineage_test"],
        check=True,
        capture_output=True,
        text=True,
    )
    subprocess.run(
        [mb, "templates", "install", "ecommerce", "--project", str(root)],
        check=True,
        capture_output=True,
        text=True,
    )
    run_dbt("deps", "--project-dir", str(root / "transform"))
    build = tmp_path / "build"
    shutil.copytree(template_semantic_state / "build", build)
    rebase_lake_catalogs(template_semantic_state, tmp_path)
    warehouse = DuckdbWarehouse(
        build_path=build / "build.duckdb", marts=build / "marts"
    )
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        assert take_build_lock(connection, 0)
        runs = Runs(connection, load_project(root), warehouse)
        context = runs.start("catalog")
        catalog.run(context)
        roots = connection.execute(
            "with recursive upstream(id) as ("
            " select id from catalog_node where id = %s"
            " union select e.parent_id from upstream u"
            " join catalog_edge e on e.child_id = u.id"
            " where e.level = 'column' "
            "and e.edge_type not in ('contains','related','joins')"
            ") select n.id, n.datasets from upstream u join catalog_node n using (id)"
            " where n.id like 'raw_column:raw_sample_ecommerce.order_lines.%%'",
            ("metric:ecommerce_sales.total_net_sales_excl_vat",),
        ).fetchall()
        assert roots
        assert all("ecommerce_sales" in datasets for _, datasets in roots)
        second = runs.start("catalog")
        catalog.run(second)
        assert connection.execute(
            "select status from catalog_sync where run_id = %s", (second.run_id,)
        ).fetchone() == ("skipped",)
        connection.execute("delete from catalog_node")
