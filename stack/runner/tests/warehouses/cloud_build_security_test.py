"""What a build in BigQuery may never do: show the owner's credential, watch or hand
it to a lake step, make a dataset others can read, or drop one that is not its own."""

import json
import os
import subprocess
import sys
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from bigquery_support import OWNER_EMAIL, throwaway_service_account
from cloud_build_support import SETTINGS, Shop, run_schema
from marts_copy_support import key_digest
from testkit.dbt import run_dbt
from warehouses_support import served_path

from metrics_book.dbt_profile import write_profile
from metrics_book.project import WarehouseConfig
from metrics_book_runner.artifacts import read_bundle
from metrics_book_runner.context import is_lake_step
from metrics_book_runner.identity import CHOOM
from metrics_book_runner.jobs import transform
from metrics_book_runner.jobs.transform import BUILD_STEP
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses import (
    WarehouseRefusal,
    bigquery,
    lake_steps,
    pipeline_child,
)
from metrics_book_runner.warehouses.bigquery import OWNER_VARIABLE
from metrics_book_runner.warehouses.cloud_build import (
    PREPARE_STEP,
    Start,
    refuse_other_marts,
)

FOREIGN = "publish_foreign_marts"


@pytest.fixture
def shop(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Shop:
    return Shop(tmp_path, monkeypatch)


@pytest.mark.parametrize("fails", [False, True])
def test_the_credential_reaches_the_copy_alone_and_no_record_of_it(
    shop: Shop, capfd: pytest.CaptureFixture[str], fails: bool
) -> None:
    key = json.loads(os.environ[OWNER_VARIABLE])["private_key"]
    shop.cloud.source([(1, "ann")])
    if fails:
        shop.cloud.script(stream_error="cut: " + os.environ[OWNER_VARIABLE])
        shop.failed(StepRefusal)
        assert_no_key(key, str(shop.error))
    else:
        shop.run()
    saw = json.loads((shop.cloud.folder / "saw.json").read_text())
    assert saw["key_digest"] == key_digest(key)
    assert OWNER_VARIABLE not in saw["environment"]
    assert_no_key(key, json.dumps([saw["environment"], saw["arguments"]]))
    assert_no_key(key, "".join(capfd.readouterr()))
    assert_no_key(key, json.dumps(shop.ledger.steps))


def assert_no_key(key: str, text: str) -> None:
    # A line of it, however the text it stands in was quoted.
    assert not any(line in text for line in key.splitlines()[1:-1])


@pytest.fixture
def refusing_token_address() -> Iterator[str]:
    """A token address on this machine that refuses every key, as Google's does."""

    class Refusal(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            self.rfile.read(int(self.headers["Content-Length"]))
            body = b'{"error": "invalid_grant"}'
            self.send_response(400)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: Any) -> None:
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Refusal) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        yield f"http://127.0.0.1:{server.server_port}/token"
        server.shutdown()


@pytest.mark.parametrize("damaged", [False, True])
def test_dbts_documentation_step_shows_no_line_of_the_key(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    refusing_token_address: str,
    damaged: bool,
) -> None:
    """dbt itself, with the profile a BigQuery project gets."""
    monkeypatch.setattr(
        bigquery.cloud_sql, "GOOGLE_TOKEN_ENDPOINT", refusing_token_address
    )
    owner = throwaway_service_account()
    monkeypatch.setenv(OWNER_VARIABLE, json.dumps(owner))
    warehouse = bigquery.warehouse(WarehouseConfig("bigquery", SETTINGS))
    key = owner["private_key"]
    environment = warehouse.dbt_environment("00000000-0000-4000-8000-000000000001")
    if damaged:
        first, *rest = key.splitlines()
        key = "\n".join([first, *(line[:-2] for line in rest[:-1]), rest[-1]])
        environment["DBT_ENV_SECRET_BIGQUERY_PRIVATE_KEY"] = key
    write_profile(tmp_path, warehouse.dbt_target(), "prod")
    (tmp_path / "dbt_project.yml").write_text(
        "name: documented\nversion: '1.0'\nprofile: metrics_book\n"
    )
    (tmp_path / "models").mkdir()
    (tmp_path / "models/one.sql").write_text("select 1 as number")
    done = run_dbt(
        "--debug",
        "docs",
        "generate",
        "--project-dir",
        str(tmp_path),
        "--profiles-dir",
        str(tmp_path),
        "--log-path",
        str(tmp_path / "logs"),
        environment={**os.environ, **environment},
        check=False,
        timeout=100,
    )
    output = done.stdout + done.stderr
    # It got as far as the key, so there was something to show.
    assert done.returncode != 0
    assert ("deserialize" if damaged else "invalid_grant") in output, output[-3000:]
    assert_no_key(key, output)
    assert (tmp_path / "logs/dbt.log").stat().st_size > 0
    for path in tmp_path.rglob("*"):
        if path.is_file():
            assert_no_key(key, path.read_text(errors="replace"))


def test_nothing_that_is_served_names_the_cloud(shop: Shop, tmp_path: Path) -> None:
    shop.cloud.source([(1, "ann")])
    shop.run()
    assert served_path(shop.warehouse.serve).exists()
    for path in (tmp_path / "anfra_config").rglob("*"):
        if path.is_file():
            content = path.read_bytes()
            assert b"bigquery" not in content.lower(), path.name
            assert OWNER_EMAIL.encode() not in content, path.name


def test_only_the_steps_that_submit_jobs_are_monitored(shop: Shop) -> None:
    """A lake step runs no job, and the copy reserves its bytes itself. A monitor on
    either would refuse the program and end the run."""
    shop.cloud.source([(1, "ann")])
    context = shop.build()
    names = [
        step["name"]
        for step in shop.ledger.steps
        if step["kind"] == "dbt_build" and step["run_id"] == context.run_id
    ]
    assert names == [
        "dbt select",
        BUILD_STEP,
        "lake_restore",
        "marts_copy",
        "lake_maintain",
    ]
    assert shop.warehouse.local.monitored == ["dbt_build", "dbt_build"]
    assert not is_lake_step("dbt build", "dbt_build")
    # A pipeline that takes a lake step's name is monitored all the same.
    assert not is_lake_step("lake_prepare", "dlt_pipeline")


def test_the_select_step_runs_under_the_monitor_and_nothing_else_new_does() -> None:
    script = pipeline_child.SELECT_SCRIPT
    argv = pipeline_child.monitored_command([sys.executable, "-I", script, "x"])
    assert argv[-2:] == ["dbt_select", "x"]
    for other in (
        [sys.executable, "-I", script + "x"],
        [sys.executable, script],
        [script],
    ):
        with pytest.raises(RuntimeError, match="unknown_entrypoint"):
            pipeline_child.monitored_command(other)


def test_every_dataset_is_made_before_dbt_and_for_the_owner(shop: Shop) -> None:
    shop.cloud.source([(1, "ann")])
    context = shop.context()
    context.warehouse.prepare_load(["raw_shop"])
    # The one dlt stages a merge in too.
    assert {"raw_shop", "raw_shop_staging"} <= set(shop.cloud.list_datasets())
    # The stand-in for dbt stops on a dataset it would have to make.
    run = shop.run()
    assert {"staging", run_schema(run)} <= set(shop.cloud.list_datasets())
    assert all(map(shop.cloud.dataset_owned, shop.cloud.list_datasets()))


@pytest.mark.parametrize("dataset", ["raw_shop", "staging"])
def test_a_dataset_others_can_read_takes_no_rows(shop: Shop, dataset: str) -> None:
    context = shop.context()
    context.warehouse.prepare_load([dataset])
    path = shop.cloud.folder / dataset / "dataset.json"
    path.write_text(json.dumps({**json.loads(path.read_text()), "owned": False}))
    with pytest.raises(WarehouseRefusal, match=f"^{FOREIGN}"):
        context.warehouse.prepare_load([dataset])
    if dataset == "staging":
        failed = shop.failed(WarehouseRefusal)
        assert BUILD_STEP not in shop.step_names(failed)
        assert shop.step(failed, PREPARE_STEP)["detail"]["error"] == FOREIGN


def test_a_model_in_another_cloud_project_refuses_before_dbt_builds(
    shop: Shop,
) -> None:
    """The project's own macro keeps every mart in the target project, so only
    another layer's model can name one."""
    path = shop.project.root / "transform/models/staging/stg_orders.sql"
    path.write_text(path.read_text().replace("(mater", "(database='other', mater"))
    failed = shop.failed(WarehouseRefusal)
    assert "model.shop.stg_orders" in str(shop.error)
    assert BUILD_STEP not in shop.step_names(failed)
    # Its own dataset, which dbt_environment makes for the owner before the parse.
    assert shop.cloud.runs() == {run_schema(failed.run_id)}


def test_another_installations_datasets_are_never_dropped(shop: Shop) -> None:
    shop.cloud.source([(1, "ann")])
    shop.run()
    theirs = {}
    for name, change in {
        "marts__aaaaaaaaaaaa": {"mb_installation": "another"},
        "marts__bbbbbbbbbbbb": None,
    }.items():
        labels = {"made_by": "a_person"}
        if change is not None:
            own = next(iter(shop.cloud.runs()))
            labels = {**shop.cloud.dataset_labels(own), **change}
        shop.cloud.create_dataset(name, "EU", labels)
        theirs[name] = labels
    shop.run()
    shop.warehouse.prune_published()
    assert theirs.keys() <= shop.cloud.runs()


def test_a_process_of_the_project_ends_before_the_copy_starts(
    shop: Shop, monkeypatch: pytest.MonkeyPatch
) -> None:
    shop.cloud.source([(1, "ann")])
    order: list[str] = []
    monkeypatch.setattr(
        "metrics_book_runner.warehouses.cloud_build.end_step_processes",
        lambda: order.append("ended"),
    )
    original = subprocess.Popen

    class Watched(original):  # type: ignore[misc,valid-type]
        def __init__(self, args: object, *rest: object, **options: object) -> None:
            command = [str(each) for each in args] if isinstance(args, list) else []
            # On Linux a step starts behind choom, which ends its own words with --.
            if command[:1] == [CHOOM]:
                command = command[command.index("--") + 1 :]
            for name in ("lake_step.py", "child.py", "/dbt"):
                if any(each.endswith(name) for each in command[:4]):
                    order.append(name)
            super().__init__(args, *rest, **options)

    monkeypatch.setattr(subprocess, "Popen", Watched)
    shop.build()
    assert "ended" in order
    after = order[order.index("ended") + 1 :]
    assert "child.py" in after
    assert "/dbt" not in after


def test_a_mart_built_outside_the_runs_dataset_is_never_published(shop: Shop) -> None:
    """Its old table was copied into the run's dataset before the build, so the copy
    finds one and only this check stops old rows from being served as new ones."""
    shop.cloud.source([(1, "ann")])
    first = shop.run()
    context = shop.build()
    manifest = read_bundle(context, context.run_id)["manifest"]
    manifest["nodes"]["model.shop.fct_orders"]["schema"] = "elsewhere"
    with pytest.raises(WarehouseRefusal, match="elsewhere"):
        context.warehouse.publish(context.run_id, manifest=manifest, export_models=())
    assert shop.warehouse.current_run() == first


def test_the_manifest_is_read_when_no_process_of_the_project_is_left(
    shop: Shop, monkeypatch: pytest.MonkeyPatch
) -> None:
    shop.cloud.source([(1, "ann")])
    order: list[str] = []
    module = "metrics_book_runner.warehouses.cloud_build"
    monkeypatch.setattr(f"{module}.end_step_processes", lambda: order.append("ended"))
    monkeypatch.setattr(
        f"{module}.read_json",
        lambda path: order.append("read") or json.loads(path.read_text()),
    )
    shop.build()
    # The manifest, and what dbt says that it built.
    assert order == ["ended", "read", "read"]


@pytest.mark.parametrize("arguments", [{}, {"select": "stg_orders+"}])
@pytest.mark.parametrize("hidden", ["before", "after"])
def test_a_mart_dbt_built_is_never_served_as_it_was_before(
    shop: Shop, monkeypatch: pytest.MonkeyPatch, arguments: dict[str, str], hidden: str
) -> None:
    """A process of the project can write what dbt says it will build, and what it says
    it built. A mart that is in one of them alone would be served with old rows and with
    the tests, the tags and the time of this run."""
    shop.cloud.source([(1, "ann")])
    first = shop.run()
    shop.cloud.source([(2, "bo")])
    mart = "model.shop.dim_customers"
    if hidden == "before":
        ask = transform.ask_dbt

        def asked(*args: Any, **options: Any) -> dict[str, Any]:
            answer = ask(*args, **options)
            building = answer["nodes"]["building"]
            answer["nodes"]["building"] = [each for each in building if each != mart]
            return answer

        monkeypatch.setattr(transform, "ask_dbt", asked)
    else:
        monkeypatch.setattr(
            "metrics_book_runner.warehouses.cloud_build.statuses",
            lambda results: {
                each["unique_id"]: each["status"]
                for each in results["results"]
                if each["unique_id"] != mart
            },
        )
    shop.failed(WarehouseRefusal, **arguments)
    assert isinstance(shop.error, WarehouseRefusal)
    assert (shop.error.code, shop.error.value) == (
        "project.unusable",
        "dim_customers",
    )
    assert shop.warehouse.current_run() == first


def test_the_last_manifest_names_the_marts_of_the_first() -> None:
    """One that came up during the build was neither built nor left out."""

    def manifest(*names: str) -> dict[str, Any]:
        return {
            "metadata": {"project_name": "shop"},
            "nodes": {
                f"model.shop.{name}": {
                    "resource_type": "model",
                    "package_name": "shop",
                    "fqn": ["shop", "marts", name],
                    "alias": name,
                    "config": {"materialized": "table"},
                }
                for name in names
            },
        }

    start = Start("run", None, ("built",), frozenset({"left"}), {}, {})
    results = {"model.shop.built": "success"}
    refuse_other_marts(start, manifest("built", "left"), results)
    for names in (("built",), ("built", "left", "new"), ("built", "renamed")):
        with pytest.raises(WarehouseRefusal, match=r"project\.unusable"):
            refuse_other_marts(start, manifest(*names), results)


def test_a_copy_that_differs_serves_nothing(shop: Shop) -> None:
    shop.cloud.source([(1, "ann")])
    shop.cloud.miscount = 1
    shop.failed(StepRefusal)
    assert shop.warehouse.current_run() is None


def test_the_step_that_counts_the_lake_gets_no_credential_and_no_monitor(
    shop: Shop, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    key = json.loads(os.environ[OWNER_VARIABLE])["private_key"]
    monkeypatch.setenv("DBT_ENV_SECRET_SHOP", key)
    shop.add_visits()
    shop.cloud.visits([(1, "2026-01-01", "north")])
    shop.run()
    started: list[tuple[list[str], str]] = []
    original = subprocess.Popen

    class Watched(original):  # type: ignore[misc,valid-type]
        def __init__(self, args: object, *rest: object, **options: object) -> None:
            if isinstance(args, list) and "count" in args:
                started.append((args, json.dumps(options["env"])))
            super().__init__(args, *rest, **options)

    monkeypatch.setattr(subprocess, "Popen", Watched)
    sent: list[bytes] = []
    frame = lake_steps.Server.frame
    monkeypatch.setattr(
        lake_steps.Server,
        "frame",
        lambda server, data: sent.append(data) or frame(server, data),
    )
    shop.cloud.visits([(2, "2026-01-02", "north")])
    shop.warehouse.local.monitored.clear()
    context = shop.build()
    (arguments, environment) = started[0]
    assert len(started) == 1 and "-I" in arguments
    assert_no_key(key, json.dumps([arguments, environment]))
    assert OWNER_VARIABLE not in environment and "DBT_ENV" not in environment
    # Nor does the channel carry it: only the names of what to count.
    assert json.dumps([["fct_visits", "visited_at", "day"]]).encode() in sent
    assert_no_key(key, b"".join(sent).decode(errors="replace"))
    assert shop.warehouse.local.monitored == ["dbt_build", "dbt_build"]
    names = shop.step_names(context)
    # Before the credential is handed over, and in a lake nothing else can write.
    order = ["lake_restore", "lake_count", "marts_copy", "lake_maintain"]
    assert [name for name in names if name in order] == order
    for path in (tmp_path / "build").rglob("*"):
        if path.is_file():
            assert key.splitlines()[1].encode() not in path.read_bytes(), path.name


def test_the_count_changes_nothing_in_the_lake(shop: Shop) -> None:
    shop.add_visits()
    shop.cloud.visits([(1, "2026-01-01", "north")])
    context = shop.build()
    serve = shop.warehouse.serve
    before = serve.lake.catalog.read_bytes()
    counted = serve.count_lake(context, [("fct_visits", "visited_at", "day")])
    assert counted["fct_visits"].rows == {"20260101": 1}
    # A column the lake has not is compared with its columns, and never asked for.
    hostile = serve.count_lake(context, [("fct_visits", 'x"; drop table y', "day")])
    assert hostile["fct_visits"].rows is None
    assert serve.lake.catalog.read_bytes() == before
