"""mb apps feed: the files that make metrics of an app's feeds. That a warehouse
builds them is proven by stack/runner/tests/jobs/feeds_security_test.py, and that a
project with them passes mb check by project_check/test_apps_feed_in_a_project.py."""

import json
from pathlib import Path
from typing import Any

import duckdb
import jinja2
import pytest
import sqlglot
import yaml
from typer.testing import CliRunner

from metrics_book.app_backends.feed_models import RESERVED
from metrics_book.cli import app
from metrics_book.output import codes
from metrics_book.project import FORMAT
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import check_aml

COLUMNS: dict[str, dict[str, Any]] = {
    "order_id": {"type": "integer", "description": "The order's number"},
    "status": {
        "type": "text",
        "description": "Where the order is: now.",
        "options": ["draft", "sent"],
    },
    "total": {"type": "decimal", "description": "The order's total.", "unit": "EUR"},
    "buyer_email": {
        "type": "text",
        "description": "Who placed it.",
        "policy_tags": ["pii"],
    },
    "received": {"type": "bool", "description": "Whether it has arrived."},
    "expected": {"type": "date", "description": "The day it should arrive."},
    "updated_at": {"type": "timestamp", "description": "When it last changed."},
}
SUPPLIERS = {
    "path": "/feeds/suppliers",
    "key": "supplier_id",
    "columns": {
        "supplier_id": {"type": "text", "description": "The supplier's number."},
        "country_code": {"type": "text", "description": "Where the supplier is."},
    },
}
ORDERS = {"path": "/feeds/orders", "key": "order_id", "columns": COLUMNS}
PACKAGE = "transform/models/purchasing_base"
QUOTES = "'" * 3


def declare(root: Path, feeds: dict[str, Any], label: str = "Purchasing") -> None:
    document = {
        "label": label,
        "owner": "supply@example.com",
        "contract": "trial-1",
        "origin": "https://purchasing.example.com",
        "permissions": {"see": {"label": "See", "roles": ["viewer"]}},
        "screens": {"home": {"label": "Home", "path": "/", "permission": "see"}},
        "feeds": feeds,
    }
    (root / "apps/purchasing.yml").write_text(yaml.safe_dump(document, sort_keys=False))


def write_stack(root: Path, warehouse: str) -> None:
    settings: dict[str, Any] = {
        "duckdb": {},
        "bigquery": {
            "project": "sample",
            "location": "EU",
            "max_bytes_billed_per_query": 1,
            "max_chain_runs_per_day": 1440,
        },
    }[warehouse]
    document = {
        "format": FORMAT,
        "name": "acme",
        "core": "0.1.0",
        "warehouse": {"type": warehouse, "settings": settings},
        "secrets": {"provider": "sops"},
        "schedules": [],
        "search": {"provider": "openai", "model": "text-embedding-3-large"},
        "checks": {"off": []},
    }
    (root / "stack.yml").write_text(yaml.safe_dump(document))


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    for folder in ("apps", "access", "semantic", "transform"):
        (tmp_path / folder).mkdir()
    write_stack(tmp_path, "duckdb")
    (tmp_path / "secrets.yml").write_text(
        "- name: SOURCES__PURCHASING__TOKEN\n  used_by: [jobs]\n"
        "  description: The feeds\n  required: false\n  rotate_days: 180\n"
    )
    (tmp_path / "access/domains.yml").write_text(
        "domains:\n  supply:\n    owner: supply@example.com\n"
    )
    (tmp_path / "access/policy_tags.yml").write_text(
        yaml.safe_dump(
            {
                "tags": {
                    "pii": {
                        "description": "Names a person.",
                        "applies_when": "It does.",
                        "examples": ["email"],
                        "not_examples": ["country"],
                        "owner": "privacy@example.com",
                        "mask": "sha256",
                        "aggregates": "count_only",
                    }
                }
            }
        )
    )
    declare(tmp_path, {"orders": ORDERS, "suppliers": SUPPLIERS})
    monkeypatch.chdir(tmp_path)
    return tmp_path


def feed(*arguments: str, exit_code: int = 0) -> dict[str, Any]:
    result = CliRunner().invoke(
        app, ["apps", "feed", "purchasing", *arguments, "--json"]
    )
    assert result.exit_code == exit_code, result.output
    document: dict[str, Any] = json.loads(result.stdout)
    return document


@pytest.mark.parametrize("word", ["order", "group", "end", "default", "user"])
def test_a_word_of_sql_is_refused_as_a_column_and_as_a_feed(
    root: Path, word: str
) -> None:
    column = {"type": "timestamp", "description": "A word of SQL."}
    declare(
        root, {"orders": {**ORDERS, "columns": {**COLUMNS, word: column}}, word: ORDERS}
    )
    for feed_name, field in (
        ("orders", f"apps/purchasing.yml: feeds.orders.columns.{word}"),
        (word, f"apps/purchasing.yml: feeds.{word}"),
    ):
        refused = feed("--domain", "supply", "--feed", feed_name, exit_code=1)
        [error] = refused["refusals"]
        assert error["code"] == codes.APPS_INVALID
        assert (error["field"], error["value"]) == (field, word)
        assert "Rename the" in error["suggestion"]
    assert written(root) == set()


def test_every_word_duckdb_cannot_read_as_a_name_is_refused() -> None:
    with duckdb.connect() as connection:
        words = connection.sql("select keyword_name from duckdb_keywords()").fetchall()
        for (word,) in words:
            if word in RESERVED:
                continue
            # The shapes the staging model and the mart write a name in.
            connection.execute(
                f'with made_here as (select now() as "{word}"), {word} as '
                f"(select {word}, {word} at time zone 'UTC' as moment from made_here), "
                f"final as (select {word} from {word}) "
                f"select cast({word} as varchar) as {word} from final order by {word}"
            ).fetchall()


def written(root: Path) -> set[str]:
    return {
        path.relative_to(root).as_posix()
        for folder in ("transform", "semantic")
        for path in (root / folder).rglob("*")
        if path.is_file()
    }


def model(root: Path, path: str) -> dict[str, Any]:
    [found] = yaml.safe_load((root / path).read_text())["models"]
    assert isinstance(found, dict)
    return found


def rendered(text: str, warehouse: str, **names: Any) -> str:
    return (
        jinja2.Environment(undefined=jinja2.StrictUndefined)
        .from_string(text)
        .render(target={"type": warehouse}, **names)
    )


def types(found: dict[str, Any], warehouse: str) -> dict[str, str]:
    return {
        each["name"]: rendered(each["data_type"], warehouse)
        for each in found["columns"]
    }


def test_a_feed_becomes_a_source_two_models_and_a_dataset(root: Path) -> None:
    done = feed("--domain", "supply", "--feed", "orders")

    assert set(done["changed"]) == written(root)
    assert written(root) == {
        "transform/models/sources/purchasing/sources.yml",
        f"{PACKAGE}/README.md",
        f"{PACKAGE}/staging/README.md",
        f"{PACKAGE}/staging/staging.yml",
        f"{PACKAGE}/staging/stg_purchasing_base__purchasing_orders.sql",
        f"{PACKAGE}/marts/README.md",
        f"{PACKAGE}/marts/marts.yml",
        f"{PACKAGE}/marts/fct_purchasing_base__orders.sql",
        "semantic/models/purchasing_base/fct_purchasing_base__orders.model.aml",
        "semantic/datasets/purchasing/purchasing_orders.dataset.aml",
    }
    [source] = yaml.safe_load(
        (root / "transform/models/sources/purchasing/sources.yml").read_text()
    )["sources"]
    assert source["schema"] == "raw_purchasing"
    [table] = source["tables"]
    # As the runner loads them (feed_load.TYPES), under the feed's own names.
    assert types(table, "duckdb") == {
        "order_id": "bigint",
        "status": "string",
        "total": "decimal(38, 9)",
        "buyer_email": "string",
        "received": "boolean",
        "expected": "date",
        "updated_at": "timestamp with time zone",
    }
    assert types(table, "bigquery") == {
        "order_id": "int64",
        "status": "string",
        "total": "numeric",
        "buyer_email": "string",
        "received": "bool",
        "expected": "date",
        "updated_at": "timestamp",
    }


def test_the_mart_has_a_contract_our_names_and_the_columns_policy_tags(
    root: Path,
) -> None:
    feed("--domain", "supply", "--feed", "orders")

    for path in (f"{PACKAGE}/staging/staging.yml", f"{PACKAGE}/marts/marts.yml"):
        found = model(root, path)
        assert found["config"]["contract"] == {"enforced": True}
        assert found["config"]["group"] == "supply"
        columns = {each["name"]: each for each in found["columns"]}
        assert types(found, "duckdb") == {
            "order_id": "string",
            "status": "string",
            "total": "decimal(38, 9)",
            "buyer_email": "string",
            "is_received": "boolean",
            "expected_date": "date",
            "updated_timestamp": "timestamp",
        }
        assert types(found, "bigquery") == {
            "order_id": "string",
            "status": "string",
            "total": "numeric",
            "buyer_email": "string",
            "is_received": "bool",
            "expected_date": "date",
            "updated_timestamp": "datetime",
        }
        assert columns["order_id"]["data_tests"] == ["unique", "not_null"]
        assert columns["order_id"]["description"] == "The order's number."
        assert columns["status"]["description"] == (
            "Where the order is: now. Values: 'draft', 'sent'."
        )
        tagged = {name for name, each in columns.items() if "meta" in each}
        assert tagged == {"buyer_email"}
        assert columns["buyer_email"]["meta"] == {"policy_tags": ["pii"]}


@pytest.mark.parametrize(
    ("warehouse", "moment"),
    [
        ("duckdb", "updated_at at time zone 'UTC' as updated_timestamp"),
        ("bigquery", "datetime(updated_at, 'UTC') as updated_timestamp"),
    ],
)
def test_the_models_are_the_sql_of_the_warehouse_that_builds_them(
    root: Path, warehouse: str, moment: str
) -> None:
    feed("--domain", "supply", "--feed", "orders")

    for path in (root / PACKAGE).rglob("*.sql"):
        sql = rendered(
            path.read_text(),
            warehouse,
            ref=lambda name: name,
            source=lambda _, name: f"raw_purchasing.{name}",
            dbt={"type_string": lambda: "string"},
        )
        assert (moment in " ".join(sql.split())) == path.name.startswith("stg_")
        sqlglot.parse_one(sql, read=warehouse)


def test_a_word_only_bigquery_keeps_is_refused_only_there(root: Path) -> None:
    column = {"type": "text", "description": "What the file adds up to."}
    declare(root, {"orders": {**ORDERS, "columns": {**COLUMNS, "hash": column}}})
    feed("--domain", "supply", "--dry-run")
    write_stack(root, "bigquery")
    [refusal] = feed("--domain", "supply", "--dry-run", exit_code=1)["refusals"]
    assert (refusal["code"], refusal["value"]) == (codes.APPS_INVALID, "hash")


def test_a_thing_without_a_day_is_a_dimension(root: Path) -> None:
    feed("--domain", "supply", "--feed", "suppliers")

    assert f"{PACKAGE}/marts/dim_purchasing_base__suppliers.sql" in written(root)
    assert "sorted_by" not in model(root, f"{PACKAGE}/marts/marts.yml")["config"]


def test_what_it_writes_follows_the_semantic_rules(root: Path) -> None:
    # Two metrics that share a word: each names the other, as mb check asks.
    lines = {**ORDERS, "path": "/feeds/order_lines"}
    declare(root, {"orders": ORDERS, "order_lines": lines})

    feed("--domain", "supply")

    semantic = root / "semantic"
    blocks = read_repo(semantic)
    assert check_aml(semantic, blocks) == []
    metrics = [f for b in blocks for f in b.fields if f.kind == "metric"]
    assert [each.name for each in metrics] == [
        "number_of_order_lines",
        "number_of_orders",
    ]
    assert all("domain:supply" in each.tags for each in metrics)


def test_a_metric_name_that_is_taken_gets_the_apps_name(root: Path) -> None:
    (root / "semantic/shop.dataset.aml").write_text(
        "Dataset shop {\n  label: 'Shop'\n  data_source_name: 'serve'\n"
        "  models: []\n  relationships: []\n\n"
        "  metric number_of_orders {\n    label: 'Number of orders'\n"
        "    type: 'number'\n    definition: @aql count(x.y) ;;\n  }\n}\n"
    )

    feed("--domain", "supply", "--feed", "orders")

    text = (
        root / "semantic/datasets/purchasing/purchasing_orders.dataset.aml"
    ).read_text()
    assert "metric number_of_purchasing_orders {" in text
    assert (
        "- [Number of orders](/catalog/metrics/shop/number_of_orders): "
        "the count from elsewhere" in text
    )


def test_a_feed_declared_later_gets_files_beside_the_first(root: Path) -> None:
    feed("--domain", "supply", "--feed", "orders")
    before = {path: (root / path).read_bytes() for path in written(root)}

    done = feed("--domain", "supply", "--feed", "suppliers")

    assert {path: (root / path).read_bytes() for path in before} == before
    assert {path for path in done["changed"] if path.endswith(".yml")} == {
        "transform/models/sources/purchasing/suppliers.yml",
        f"{PACKAGE}/staging/suppliers.yml",
        f"{PACKAGE}/marts/suppliers.yml",
    }


def test_a_file_that_is_there_is_never_written_over(root: Path) -> None:
    feed("--domain", "supply", "--feed", "orders")
    mart = root / f"{PACKAGE}/marts/fct_purchasing_base__orders.sql"
    mart.write_text("select 1 as shaped_by_hand\n")
    before = written(root)

    [refusal] = feed("--domain", "supply", exit_code=1)["refusals"]

    assert refusal["code"] == codes.APPS_EXISTS
    assert "--feed suppliers" in refusal["suggestion"]
    assert mart.read_text() == "select 1 as shaped_by_hand\n"
    assert written(root) == before


def test_a_dry_run_shows_every_file_and_writes_none(root: Path) -> None:
    done = feed("--domain", "supply", "--dry-run")

    assert done["changed"] == []
    assert "+++ b/transform/models/sources/purchasing/sources.yml" in done["diff"]
    assert len(done["files"]) == 14
    assert written(root) == set()


def test_who_reads_it_is_asked_for_and_never_guessed(root: Path) -> None:
    [missing] = feed(exit_code=2)["refusals"]
    assert (missing["code"], missing["field"]) == (codes.DOMAINS_UNDECLARED, "--domain")
    assert "supply" in missing["suggestion"]
    [unknown] = feed("--domain", "suply", exit_code=1)["refusals"]
    assert unknown["suggestion"] == "--domain supply"
    assert written(root) == set()


@pytest.mark.parametrize(
    ("change", "field"),
    [
        ({"description": "Its {{ env_var('X') }}."}, "description"),
        ({"description": f"Ends {QUOTES} early."}, "description"),
        ({"description": "Two\nlines."}, "description"),
    ],
)
def test_a_description_that_would_be_run_or_end_early_is_refused(
    root: Path, change: dict[str, str], field: str
) -> None:
    columns = {**COLUMNS, "status": {**COLUMNS["status"], **change}}
    declare(root, {"orders": {**ORDERS, "columns": columns}})

    [refusal] = feed("--domain", "supply", exit_code=1)["refusals"]

    assert refusal["field"].endswith(f"feeds.orders.columns.status.{field}")
    assert written(root) == set()


def test_text_with_signs_of_its_own_reads_back_as_it_was(root: Path) -> None:
    said = 'A # sign, a: colon, a \\ stroke, $5 and "quotes".'
    columns = {**COLUMNS, "status": {"type": "text", "description": said}}
    declare(root, {"orders": {**ORDERS, "columns": columns}}, label="Buying: all")

    feed("--domain", "supply")

    columns_read = model(root, f"{PACKAGE}/marts/marts.yml")["columns"]
    assert {each["name"]: each["description"] for each in columns_read}[
        "status"
    ] == said
    fields = [field for block in read_repo(root / "semantic") for field in block.fields]
    assert said in [field.description for field in fields if field.name == "status"]


def test_two_columns_that_would_share_a_name_are_refused(root: Path) -> None:
    columns = {
        **COLUMNS,
        "expected_date": {"type": "date", "description": "Another day."},
    }
    declare(root, {"orders": {**ORDERS, "columns": columns}})

    [refusal] = feed("--domain", "supply", exit_code=1)["refusals"]

    assert "expected and expected_date" in refusal["rule"]


def test_a_name_too_long_for_a_unit_test_is_refused(root: Path) -> None:
    declare(root, {"orders_that_are_waiting_for_their_suppliers": ORDERS})

    [refusal] = feed("--domain", "supply", exit_code=1)["refusals"]

    assert "at most 51 characters" in refusal["rule"]


def test_what_the_check_refuses_in_a_feed_is_refused_here(root: Path) -> None:
    declare(root, {"orders": {**ORDERS, "key": "number"}})

    [refusal] = feed("--domain", "supply", exit_code=1)["refusals"]

    assert refusal["code"] == codes.APPS_UNKNOWN_COLUMN


def test_an_app_without_that_feed_says_which_it_has(root: Path) -> None:
    [refusal] = feed("--domain", "supply", "--feed", "order", exit_code=1)["refusals"]
    assert refusal["suggestion"] == "Use one of: orders, suppliers."
    declare(root, {})
    [refusal] = feed("--domain", "supply", exit_code=1)["refusals"]
    assert refusal["field"] == "feeds"
