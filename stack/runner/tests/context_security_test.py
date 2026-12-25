import json
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path

import pytest
import testkit
import yaml
from runner_support import SECRET_VALUE
from testkit.postgres import container_name
from testkit.runner import PYTHON, Runner, runner

from metrics_book.project import Project
from metrics_book.secrets import load_manifest
from metrics_book_runner.context import BASE_STEP_ENVIRONMENT, JobContext
from metrics_book_runner.warehouses import raw_lake


@pytest.mark.parametrize("invalid", ["shop__private", "SHOP", "shop_", "shop-name"])
def test_all_package_names_are_checked_before_the_first_load(
    context: JobContext, invalid: str, tmp_path: Path
) -> None:
    from metrics_book_runner.jobs.load import run

    marker = tmp_path / "started"
    for name in ("aaa", invalid):
        package = context.project.root / "pipelines" / name
        package.mkdir(parents=True)
        (package / "__init__.py").write_text(
            f"from pathlib import Path\nPath({str(marker)!r}).touch()\n"
        )
    with pytest.raises(ValueError, match="canonical"):
        run(context)
    assert not marker.exists()


def test_packages_cannot_share_an_uppercase_environment_namespace() -> None:
    from metrics_book_runner.context import validate_pipeline_packages

    with pytest.raises(ValueError, match="namespace"):
        validate_pipeline_packages(["shop", "SHOP"])


@pytest.mark.parametrize("name", ["SHOP", "shop__private"])
def test_a_step_cannot_claim_a_noncanonical_source_namespace(
    context: JobContext, monkeypatch: pytest.MonkeyPatch, name: str, tmp_path: Path
) -> None:
    monkeypatch.setenv("SOURCES__SHOP__PRIVATE__TOKEN", "synthetic-private-token")
    monkeypatch.setenv("SOURCES__SHOP__TOKEN", "synthetic-shop-token")
    marker = tmp_path / "started"
    with pytest.raises(ValueError, match="canonical"):
        context.run_step(
            name,
            "dlt_pipeline",
            [
                sys.executable,
                "-c",
                f"from pathlib import Path; Path({str(marker)!r}).touch()",
            ],
        )
    assert not marker.exists()


def test_shop_does_not_receive_shopify_settings(
    context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("SOURCES__SHOP__SCALE", "0.2")
    monkeypatch.setenv("SOURCES__SHOPIFY__TOKEN", "synthetic-token")
    result = context.run_step(
        "shop",
        "dlt_pipeline",
        [
            sys.executable,
            "-c",
            (
                "import os; print(os.environ['SOURCES__SHOP__SCALE']); "
                "print('SOURCES__SHOPIFY__TOKEN' in os.environ)"
            ),
        ],
    )
    assert result.output_tail == "0.2\nFalse\n"


@pytest.mark.parametrize("kind", ["dlt_pipeline", "dbt_build"])
def test_no_mb_wildcard_or_other_containers_secret_reaches_a_step(
    context: JobContext, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    # The core already declares AUTH_SECRET for api alone.
    assert load_manifest(context.project.root).get("AUTH_SECRET").used_by == ("api",)
    for name in ("MB_UNDECLARED_TOKEN", "MB_API_TOKEN", "AUTH_SECRET"):
        monkeypatch.setenv(name, "synthetic-token")
    result = context.run_step(
        "shop",
        kind,
        [
            sys.executable,
            "-c",
            (
                "import os; print(any(name in os.environ for name in "
                "('MB_UNDECLARED_TOKEN', 'MB_API_TOKEN', 'AUTH_SECRET')))"
            ),
        ],
    )
    assert result.output_tail == "False\n"
    for name in ("MB_UNDECLARED_TOKEN", "MB_API_TOKEN", "AUTH_SECRET"):
        with pytest.raises(ValueError, match="cannot receive"):
            context.run_step(
                "shop",
                kind,
                [sys.executable, "-c", "pass"],
                env={name: "synthetic-token"},
            )


@pytest.mark.parametrize("warehouse", ["duckdb", "bigquery", "snowflake"])
@pytest.mark.parametrize(
    "name", ["WAREHOUSE_BIGQUERY_CREDENTIALS_JSON", "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY"]
)
def test_dbt_never_receives_the_owners_credential_variable(
    context: JobContext, monkeypatch: pytest.MonkeyPatch, warehouse: str, name: str
) -> None:
    from dataclasses import replace

    from metrics_book.project import WarehouseConfig

    context.project = replace(
        context.project,
        stack=replace(context.project.stack, warehouse=WarehouseConfig(warehouse, {})),
    )
    monkeypatch.setenv(name, "synthetic-owner-credential")
    result = context.run_step(
        "dbt build",
        "dbt_build",
        [
            sys.executable,
            "-c",
            f"import os; print({name!r} in os.environ)",
        ],
    )
    assert result.output_tail == "False\n"


def test_a_load_step_sees_only_its_pipeline_secrets_and_no_embedder_keys(
    context: JobContext, monkeypatch, project: Project
) -> None:
    secrets_path = project.root / "secrets.yml"
    entries = yaml.safe_load(secrets_path.read_text())
    entries.extend(
        [
            {
                "name": "SOURCES__SHOPIFY__ACCESS_TOKEN",
                "used_by": ["jobs"],
                "description": "Shopify source token",
                "required": True,
                "rotate_days": 90,
            },
            {
                "name": "SOURCES__OTHER__ACCESS_TOKEN",
                "used_by": ["jobs"],
                "description": "Another pipeline token",
                "required": True,
                "rotate_days": 90,
            },
        ]
    )
    secrets_path.write_text(yaml.safe_dump(entries, sort_keys=False))
    monkeypatch.setenv("SOURCES__SHOPIFY__ACCESS_TOKEN", "shopify-test-value")
    monkeypatch.setenv("SOURCES__OTHER__ACCESS_TOKEN", "other-test-value")
    monkeypatch.setenv("MB_TEST_SOURCE_TOKEN", "unscoped-test-value")
    monkeypatch.setenv("OPENAI_API_KEY", "openai-test-value")
    monkeypatch.setenv("GEMINI_API_KEY", "gemini-test-value")
    monkeypatch.setenv("JOBS_UNRELATED_SECRET", "unrelated-test-value")
    monkeypatch.setenv("SOURCES__SHOPIFY__REGION", "eu")

    script = (
        "import json, os; print(json.dumps({name: name in os.environ for name in "
        "('SOURCES__SHOPIFY__ACCESS_TOKEN', 'SOURCES__OTHER__ACCESS_TOKEN', "
        "'MB_TEST_SOURCE_TOKEN', 'SOURCES__TEST__TOKEN', 'OPENAI_API_KEY', "
        "'GEMINI_API_KEY', "
        "'JOBS_UNRELATED_SECRET', 'SOURCES__SHOPIFY__REGION')}))"
    )
    result = context.run_step(
        "shopify",
        "dlt_pipeline",
        [sys.executable, "-c", script],
        env={"DLT_DATA_DIR": "/tmp/dlt", "RUNTIME__DLTHUB_TELEMETRY": "false"},
    )

    assert json.loads(result.output_tail) == {
        "SOURCES__SHOPIFY__ACCESS_TOKEN": True,
        "SOURCES__OTHER__ACCESS_TOKEN": False,
        "MB_TEST_SOURCE_TOKEN": False,
        "SOURCES__TEST__TOKEN": False,
        "OPENAI_API_KEY": False,
        "GEMINI_API_KEY": False,
        "JOBS_UNRELATED_SECRET": False,
        "SOURCES__SHOPIFY__REGION": True,
    }
    assert SECRET_VALUE not in result.output_tail


def test_an_unscoped_secret_does_not_reach_a_load_child(
    context: JobContext, monkeypatch
) -> None:
    path = context.project.root / "secrets.yml"
    entries = yaml.safe_load(path.read_text())
    entries[0]["name"] = "DBT_ENV_SECRET_UNSCOPED"
    path.write_text(yaml.safe_dump(entries))
    monkeypatch.setenv("DBT_ENV_SECRET_UNSCOPED", "dbt-test-value")
    monkeypatch.setenv("MB_TEST_SOURCE_TOKEN", "unscoped-test-value")
    result = context.run_step(
        "shopify",
        "dlt_pipeline",
        [
            sys.executable,
            "-c",
            (
                "import json, os; print(json.dumps(any(name in os.environ for name in "
                "('MB_TEST_SOURCE_TOKEN', 'DBT_ENV_SECRET_UNSCOPED'))))"
            ),
        ],
        env={"DLT_DATA_DIR": "/tmp/dlt", "RUNTIME__DLTHUB_TELEMETRY": "false"},
    )

    assert json.loads(result.output_tail) is False


def test_a_transform_step_gets_only_declared_dbt_secrets(
    context: JobContext, monkeypatch, project: Project
) -> None:
    secrets_path = project.root / "secrets.yml"
    entries = yaml.safe_load(secrets_path.read_text())
    entries.extend(
        [
            {
                "name": "DBT_ENV_SECRET_SHOPIFY",
                "used_by": ["jobs"],
                "description": "dbt model credential",
                "required": True,
                "rotate_days": 90,
            },
            {
                "name": "DBT_ENV_SECRET_OTHER",
                "used_by": ["jobs"],
                "description": "A different dbt credential",
                "required": True,
                "rotate_days": 90,
            },
        ]
    )
    secrets_path.write_text(yaml.safe_dump(entries, sort_keys=False))
    monkeypatch.setenv("DBT_ENV_SECRET_SHOPIFY", "dbt-test-value")
    monkeypatch.setenv("DBT_ENV_SECRET_OTHER", "other-dbt-test-value")
    monkeypatch.setenv("OPENAI_API_KEY", "openai-test-value")
    monkeypatch.setenv("GEMINI_API_KEY", "gemini-test-value")

    script = (
        "import json, os; print(json.dumps({name: name in os.environ for name in "
        "('DBT_ENV_SECRET_SHOPIFY', 'DBT_ENV_SECRET_OTHER', 'OPENAI_API_KEY', "
        "'GEMINI_API_KEY')}))"
    )
    result = context.run_step("dbt build", "dbt_build", [sys.executable, "-c", script])

    assert json.loads(result.output_tail) == {
        "DBT_ENV_SECRET_SHOPIFY": True,
        "DBT_ENV_SECRET_OTHER": True,
        "OPENAI_API_KEY": False,
        "GEMINI_API_KEY": False,
    }


def test_a_lake_step_gets_no_dbt_secret_and_no_credential(
    context: JobContext, monkeypatch, project: Project
) -> None:
    # lake_prepare and lake_maintain run as the dbt_build kind but hold no model:
    # the declared dbt secrets stay with the build itself.
    secrets_path = project.root / "secrets.yml"
    entries = yaml.safe_load(secrets_path.read_text())
    entries.append(
        {
            "name": "DBT_ENV_SECRET_SHOPIFY",
            "used_by": ["jobs"],
            "description": "dbt model credential",
            "required": True,
            "rotate_days": 90,
        }
    )
    secrets_path.write_text(yaml.safe_dump(entries, sort_keys=False))
    monkeypatch.setenv("DBT_ENV_SECRET_SHOPIFY", "dbt-test-value")
    monkeypatch.setenv("OPENAI_API_KEY", "openai-test-value")
    monkeypatch.setenv("DATABASE_URL", "postgresql://user:value@host/db")
    script = "import json, os; print(json.dumps(sorted(os.environ)))"
    # The platform adds a few names to any process it starts (macOS its text
    # encoding, Python a coerced locale); a child given nothing shows which.
    added = set(
        json.loads(
            subprocess.run(
                [sys.executable, "-c", script],
                env={},
                capture_output=True,
                check=True,
                text=True,
            ).stdout
        )
    )
    for step in ("lake_prepare", "lake_maintain", raw_lake.STEP):
        result = context.run_step(step, "dbt_build", [sys.executable, "-c", script])
        # An allowlist, not a list of names known to be secret: whatever the
        # dbt_build kind inherits later, a lake step gets only the base names.
        assert set(json.loads(result.output_tail)) - added <= set(BASE_STEP_ENVIRONMENT)
    build = context.run_step("dbt build", "dbt_build", [sys.executable, "-c", script])
    assert "DBT_ENV_SECRET_SHOPIFY" in json.loads(build.output_tail)


def test_run_step_refuses_a_kind_without_an_environment_policy(
    context: JobContext,
) -> None:
    try:
        context.run_step("unknown", "publish", [sys.executable, "-c", "pass"])
    except ValueError as error:
        assert str(error) == "step kind 'publish' has no child environment policy"
    else:
        raise AssertionError("a step without an environment policy started")


def test_a_lineage_step_gets_what_dbt_docs_needs_and_no_embedder_key(
    context: JobContext, monkeypatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "openai-test-value")
    monkeypatch.setenv("GEMINI_API_KEY", "gemini-test-value")
    script = (
        "import json, os; print(json.dumps({name: name in os.environ for name in "
        "('DBT_SEND_ANONYMOUS_USAGE_STATS', 'OPENAI_API_KEY', 'GEMINI_API_KEY')}))"
    )
    result = context.run_step(
        "dbt docs",
        "lineage",
        [sys.executable, "-c", script],
        {"DBT_SEND_ANONYMOUS_USAGE_STATS": "false"},
    )

    assert json.loads(result.output_tail) == {
        "DBT_SEND_ANONYMOUS_USAGE_STATS": True,
        "OPENAI_API_KEY": False,
        "GEMINI_API_KEY": False,
    }


def test_a_lineage_step_cannot_receive_a_name_outside_its_policy(
    context: JobContext,
) -> None:
    with pytest.raises(ValueError, match="cannot receive MB_RUN_PROFILES_DIR"):
        context.run_step(
            "dbt docs",
            "lineage",
            [sys.executable, "-c", "pass"],
            {"MB_RUN_PROFILES_DIR": "/tmp/profiles"},
        )


@pytest.fixture(scope="module")
def bigquery_worker(
    docker_engine: None,
    testkit_postgres_network: str,
    tmp_path_factory: pytest.TempPathFactory,
) -> Iterator[Runner]:
    with runner(
        testkit.core_image("jobs-bigquery"),
        tmp_path_factory.mktemp("bigquery-worker"),
        name=f"{container_name()}_bigquery_worker",
        network=testkit_postgres_network,
        environment={},
    ) as worker:
        yield worker


def test_real_worker_launches_monitored_dbt_through_the_readable_step(
    bigquery_worker: Runner,
) -> None:
    script = """
import os, sys
from pathlib import Path
from metrics_book_runner.identity import DEVNULL, child_receipt_pair, launch_child
from metrics_book_runner.warehouses.pipeline_child import monitored_command
from metrics_book_runner.warehouses.pipeline_receipts import RECEIPT_FD
assert os.geteuid() == 1001
parent, child = child_receipt_pair()
with parent, child:
    process, _ = launch_child(
        monitored_command([str(Path(sys.executable).with_name("dbt")), "--version"]),
        {
            "PATH": "/usr/bin:/bin",
            "MB_WAREHOUSE_PIPELINE_ENGINE": "bigquery",
            "MB_WAREHOUSE_PIPELINE_ID": "00000000-0000-4000-8000-000000000001",
            "MB_WAREHOUSE_PIPELINE_BYTE_CAP": "100",
            "MB_WAREHOUSE_PIPELINE_PROJECT": "offline",
            "MB_WAREHOUSE_PIPELINE_LOCATION": "EU",
            RECEIPT_FD: str(child.fileno()),
        },
        stdin=DEVNULL,
        pass_fds=(child.fileno(),),
    )
    child.close()
    output, _ = process.communicate(timeout=20)
assert process.returncode == 0, output.decode()
assert "Core:" in output.decode(), output.decode()
"""
    result = bigquery_worker.identity(PYTHON, "-I", "-c", script, input="", timeout=30)
    assert result.returncode == 0, result.stderr
