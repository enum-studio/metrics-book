import runpy
from collections.abc import Callable
from pathlib import Path
from types import ModuleType

import duckdb
import pytest
import yaml
from anfra_check_support import CORE_COMPOSE, DATASET, MODEL, write_root

from metrics_book.anfra_check.check import (
    CORE_ANFRA_SETTINGS,
    Finding,
    anfra_image,
    stage,
)
from metrics_book.anfra_check.container import run_anfra, serving
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import check_aml

CHECKOUT = CORE_COMPOSE.parents[1]


def test_relationship_cycle_validates_and_answers(
    check_root: Callable[..., list[Finding]], tmp_path: Path
) -> None:
    models = "\n".join(MODEL.replace("fct_orders", name) for name in ("a", "b", "c"))
    dataset = """Dataset cycle { label: 'Cycle'
        data_source_name: 'serve' models: [a,b,c]
        relationships: [relationship(a.order_id > b.order_id, true),
                        relationship(b.order_id > c.order_id, true),
                        relationship(a.order_id > c.order_id, true)] }"""
    root = write_root(
        tmp_path,
        {"models/all.model.aml": models, "datasets/cycle.dataset.aml": dataset},
    )
    assert check_root(root) == []
    database = tmp_path / "serve.duckdb"
    with duckdb.connect(str(database)) as connection:
        connection.execute("create schema marts")
        connection.execute(
            "create table marts.a as select ? order_id, ? country_code, "
            "cast(? as decimal(18, 4)) net_sales_excl_vat_eur",
            ["a", "x", "1"],
        )
        connection.execute("create table marts.b as select * from marts.a")
        connection.execute("create table marts.c as select * from marts.a")
    repo = tmp_path / "staged"
    repo.mkdir()
    stage(root, repo, database)
    with serving(anfra_image(root), repo, [tmp_path]) as container:
        answer = run_anfra(
            container,
            "query",
            "--dataset",
            "cycle",
            "explore { dimensions { a_id: a.order_id, b_id: b.order_id, "
            "c_id: c.order_id } measures { one: 1 } }",
        )
    assert answer.returncode == 0, answer.stdout + answer.stderr
    assert yaml.safe_load(answer.stdout)["result"]["records"] == [["a", "a", "a", "1"]]


def test_modules_are_staged_by_check_and_dev_like_production(
    subprocess: ModuleType, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = write_root(
        tmp_path / "project",
        {
            ".anfra/config.yml": "untrusted: true\n",
            "models/orders.model.aml": MODEL,
            "modules/shared/metric.aml": "Metric shared_metric { label: 'Shared' "
            "type: 'number' definition: @aql "
            "sum(fct_orders.net_sales_excl_vat_eur) ;; }",
            "datasets/used.dataset.aml": "use shared { shared_metric }\n"
            "Dataset used = sales.extend({ metric shared_metric: shared_metric })",
            "datasets/sales.dataset.aml": DATASET,
            ".claude/skills/example.aml": "Model broken {",
            "other/notes.txt": "kept",
        },
    )
    repo = tmp_path / "staged"
    repo.mkdir()
    stage(root, repo)
    assert (repo / "modules/shared/metric.aml").is_file()
    assert not (repo / ".claude").exists()
    assert (repo / ".anfra/config.yml").read_text() == CORE_ANFRA_SETTINGS
    with serving(anfra_image(root), repo) as container:
        validated = run_anfra(container, "validate")
    assert validated.returncode == 0, validated.stdout + validated.stderr
    context = root.parent
    dockerfile = context / "anfra.Dockerfile"
    production = (CHECKOUT / "stack/project/anfra.Dockerfile").read_text()
    # Use the production COPY instructions on both sides of the preparation
    # stage. This export checks the files Docker admits into the serving repo.
    copies = [line for line in production.splitlines() if line.startswith("COPY ")]
    (stage_sources,) = [line for line in copies if " semantic/ " in line]
    (serve_sources,) = [line for line in copies if "--from=semantic_source " in line]
    dockerfile.write_text(
        f"FROM scratch AS semantic_source\n{stage_sources}\n"
        f"FROM scratch\n{serve_sources}\n"
    )
    (context / "anfra.Dockerfile.dockerignore").write_text(
        (CHECKOUT / "stack/project/anfra.Dockerfile.dockerignore").read_text()
    )
    output = tmp_path / "export"
    subprocess.run(
        [
            *("docker", "build", "-q", "-f", str(dockerfile)),
            *("--output", f"type=local,dest={output}", str(context)),
        ],
        check=True,
        capture_output=True,
    )
    assert not (output / "repo/other/notes.txt").exists()
    assert {
        p.relative_to(output / "repo")
        for p in (output / "repo").rglob("*")
        if p.is_file()
    } == {
        p.relative_to(repo)
        for p in repo.rglob("*")
        if p.is_file()
        and (p.suffix.lower() == ".aml" or p.name == "metric_tree.schema.json")
        and ".anfra" not in p.parts
    }
    dev = runpy.run_path(
        str(CHECKOUT / "templates/ecommerce/semantic/scripts/dev_anfra.py")
    )
    state = tmp_path / "dev"
    state.mkdir()
    (state / "data_sources.yml").write_text(
        (repo / ".anfra/data_sources.yml").read_text()
    )
    monkeypatch.setitem(dev["run_anfra"].__globals__, "SEMANTIC", root)
    monkeypatch.setitem(dev["run_anfra"].__globals__, "ANFRA_CONFIG", state)
    monkeypatch.setitem(dev["run_anfra"].__globals__, "MARTS", state)
    assert dev["run_anfra"](["validate"]) == 0


def test_real_anfra_honors_inactive_relationship_in_either_order(
    check_root: Callable[..., list[Finding]],
    tmp_path: Path,
) -> None:
    database = tmp_path / "serve.duckdb"
    with duckdb.connect(str(database)) as connection:
        connection.execute("create schema marts")
        connection.execute("""create table marts.fct_orders as
            select 'a' order_id, 'x' country_code, 1 net_sales_excl_vat_eur
            union all select 'b', 'y', 2""")
        connection.execute(
            "create table marts.countries as "
            "select 'x' country_code union all select 'y'"
        )
    active = "relationship(fct_orders.country_code > countries.country_code, true)"
    inactive = "relationship(fct_orders.order_id > countries.country_code, false)"
    for inactive_first in (True, False):
        root = write_root(
            tmp_path / str(inactive_first) / "project",
            {
                "models/all.model.aml": MODEL
                + """Model countries { label: 'Countries' type: 'table'
                data_source_name: 'serve' table_name: 'marts.countries'
                dimension country_code { label: 'Country' type: 'text' primary_key: true
                    definition: @sql {{ #SOURCE.country_code }};; } }""",
                "datasets/sales.dataset.aml": DATASET.replace(
                    "models: [fct_orders]", "models: [fct_orders, countries]"
                )
                .replace(
                    "relationships: []",
                    "relationships: ["
                    + ",".join(
                        [inactive, active] if inactive_first else [active, inactive]
                    )
                    + "]",
                )
                .replace(
                    "sum(fct_orders.net_sales_excl_vat_eur)",
                    "sum(fct_orders.net_sales_excl_vat_eur) | "
                    "with_relationships(fct_orders.order_id > countries.country_code)",
                ),
            },
        )
        repo = tmp_path / str(inactive_first) / "staged"
        repo.mkdir()
        stage(root, repo, database)
        with serving(anfra_image(root), repo, [tmp_path]) as container:
            answer = run_anfra(
                container,
                *("query", "--dataset", "sales"),
                "explore { measures { total_net_sales } "
                "filters { countries.country_code == 'x' } }",
            )
        assert answer.returncode == 0, answer.stderr
        document = yaml.safe_load(answer.stdout)
        assert document["result"]["records"] == [[None]]

        assert not any(
            p.code == "relationship_order_unsupported"
            for p in check_aml(root, read_repo(root))
        )
