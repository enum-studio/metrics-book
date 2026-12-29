"""mb upgrade from project format 4 to 5 (build-in-cloud spec, D1 and D15): DuckDB
serves every project. The gateway's overlay goes, a cloud project loses its
serving settings, and a postgres project moves to duckdb. What is lost comes
first in the report, and SQL that only Postgres reads is listed, not guessed."""

import json
import re
from pathlib import Path

import pytest
import testkit
import yaml
from typer.testing import CliRunner
from upgrade_support import CORE, commit, snapshot

from metrics_book.cli import app
from metrics_book.commands import upgrade
from metrics_book.output.refusal import RefusalError
from metrics_book.project import ProjectError, load_project, parse_yaml
from metrics_book.secrets.manifest import CORE_MANIFEST, read_entries
from metrics_book.secrets.stored import check_stored_names
from metrics_book.upgrade.format_5 import (
    CLOUD_BUILDS,
    CLOUD_LEFT,
    CLOUD_NOT_READY,
    DELIVERY,
    DELIVERY_BY_HAND,
    GONE_SECRETS,
    OLD_DATABASE,
    OVERLAY,
    ROWS_LOST,
    SECRETS_IN_ENV,
    SECRETS_IN_INFISICAL,
    SECRETS_LEFT,
    SECRETS_UNREAD,
    SQL_RULE,
    describe,
    migrate,
    postgres_only,
)
from metrics_book.upgrade.stack_file import current_warehouse

MARTS = "transform/models/acme/marts"
POSTGRES = """\
warehouse:  # where the marts are
  type: postgres
  settings:
    statement_timeout_seconds: 60
"""
BIGQUERY = """\
warehouse:
  type: bigquery
  settings:
    project: acme-analytics
    location: EU
    # Who reads the marts.
    reader_service_account: reader@acme-analytics.iam.gserviceaccount.com
    extra_outbound_hosts:
      - storage.example.com
    max_bytes_billed_per_query: 1000000000
    max_chain_runs_per_day: 4
"""


def with_warehouse(root: Path, block: str, number: int = 4) -> str:
    """stack.yml at the format given, holding the warehouse block given."""
    stack = root / "stack.yml"
    text = stack.read_text().replace("format: 8", f"format: {number}")
    start = text.index("warehouse:")
    end = next(
        start + match
        for match in range(1, len(text) - start)
        if text[start + match - 1] == "\n" and text[start + match].isalpha()
    )
    stack.write_text(text[:start] + block + text[end:])
    return stack.read_text()


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    project = testkit.project(tmp_path / "project", "acme")
    monkeypatch.chdir(project)
    monkeypatch.setattr(upgrade, "real_check", lambda _: (0, "{}"))
    return project


def invoke(*arguments: str) -> tuple[int, dict[str, object]]:
    result = CliRunner().invoke(app, ["upgrade", CORE, "--json", *arguments])
    return result.exit_code, json.loads(result.output)


def test_a_duckdb_project_changes_only_its_format(root: Path) -> None:
    stack = root / "stack.yml"
    current = stack.read_text()
    stack.write_text(current.replace("format: 8", "format: 4"))

    assert migrate(root) is None
    assert stack.read_text() == current


def test_the_gateway_overlay_goes_from_a_duckdb_project(root: Path) -> None:
    (root / OVERLAY).write_text("services: {}\n")

    report = migrate(root)

    assert not (root / OVERLAY).exists()
    assert report is not None
    assert report["files_removed"] == [OVERLAY]
    assert report["warehouse"] == {
        "from": "duckdb",
        "to": "duckdb",
        "settings_removed": [],
    }
    # The two databases came with every first start, whatever the warehouse.
    assert report["notices"] == [OLD_DATABASE]
    assert describe(report) == [OLD_DATABASE, f"removed {OVERLAY}"]
    assert migrate(root) is None


def test_a_postgres_project_moves_to_duckdb_and_lists_what_it_cannot(
    root: Path,
) -> None:
    with_warehouse(root, POSTGRES)
    marts = root / MARTS
    marts.mkdir(parents=True, exist_ok=True)
    (marts / "fct_acme__orders.sql").write_text(
        "select\n    to_char(ordered_at, 'YYYY') as order_year,\n"
        "    payload #>> '{a,b}' as detail\n"
        "from {{ ref('stg_acme__orders') }}\n"
    )
    (marts / "fct_acme__plain.sql").write_text(
        "{{ config(materialized='view') }}\nselect 1 as order_id\n"
    )

    report = migrate(root)

    assert report is not None
    assert report["warehouse"] == {
        "from": "postgres",
        "to": "duckdb",
        "settings_removed": ["statement_timeout_seconds"],
    }
    text = (root / "stack.yml").read_text()
    assert yaml.safe_load(text)["warehouse"] == {"type": "duckdb", "settings": {}}
    assert "warehouse:  # where the marts are\n" in text
    file = f"{MARTS}/fct_acme__orders.sql"
    sql_left = report["sql_left"]
    assert isinstance(sql_left, list)
    assert [
        (each["file"], each["code"], each["field"], each["value"]) for each in sql_left
    ] == [(file, SQL_RULE, "line 2", "to_char"), (file, SQL_RULE, "line 3", "#>>")]
    # A lake holds no view, so format 4's rule for a duckdb project applies now.
    materializations = report["materializations_left"]
    assert isinstance(materializations, list)
    assert [each["file"] for each in materializations] == [
        f"{MARTS}/fct_acme__plain.sql"
    ]
    # Lost rows come before anything a person can still do.
    assert report["notices"] == [ROWS_LOST, DELIVERY, OLD_DATABASE]
    assert report["secrets_left"] == []
    lines = describe(report)
    assert lines[:3] == [ROWS_LOST, DELIVERY, OLD_DATABASE]
    assert "set warehouse.type from postgres to duckdb" in lines
    assert "removed warehouse.settings.statement_timeout_seconds" in lines
    assert any(line.startswith(f"left for you: {file} {SQL_RULE}") for line in lines)

    assert migrate(root) is None
    assert (root / "stack.yml").read_text() == text


def test_a_cloud_project_keeps_its_type_and_loses_its_serving_settings(
    root: Path,
) -> None:
    before = with_warehouse(root, BIGQUERY)

    report = migrate(root)

    assert report is not None
    assert report["warehouse"] == {
        "from": "bigquery",
        "to": "bigquery",
        "settings_removed": ["extra_outbound_hosts", "reader_service_account"],
    }
    assert report["notices"] == [CLOUD_BUILDS, CLOUD_LEFT, OLD_DATABASE]
    assert report["sql_left"] == report["materializations_left"] == []
    after = yaml.safe_load((root / "stack.yml").read_text())
    settings = yaml.safe_load(before)["warehouse"]["settings"]
    assert after["warehouse"]["type"] == "bigquery"
    assert after["warehouse"]["settings"] == {
        name: value
        for name, value in settings.items()
        if name not in {"reader_service_account", "extra_outbound_hosts"}
    }
    assert migrate(root) is None


def test_a_snowflake_project_is_told_it_is_still_planned(root: Path) -> None:
    with_warehouse(
        root,
        "warehouse:\n  type: snowflake\n  settings:\n    account: a\n"
        "    reader_user: R\n",
    )

    report = migrate(root)

    assert report is not None
    assert report["notices"] == [CLOUD_NOT_READY, CLOUD_LEFT, OLD_DATABASE]


def stored(root: Path, container: str, *names: str) -> str:
    """A file as sops writes it: the names in the clear, each value encrypted."""
    path = root / f"secrets/{container}.enc.yaml"
    path.parent.mkdir(exist_ok=True)
    document = {
        **dict.fromkeys(names, "ENC[AES256_GCM,data:synthetic,type:str]"),
        "sops": {
            "age": [],
            "lastmodified": "2026-12-23T00:00:00Z",
            "mac": "ENC[AES256_GCM,data:synthetic,type:str]",
            "unencrypted_suffix": "_unencrypted",
            "version": "3.11.0",
        },
    }
    path.write_text(yaml.safe_dump(document, sort_keys=False))
    return path.read_text()


def with_provider(root: Path, provider: str) -> None:
    """Edited as text: a dump would write `checks.off` as a boolean."""
    block = {"provider": provider}
    if provider == "infisical":
        block |= {
            "project_id": "0b5e7c1a-4f2d-4e8b-9a61-3c2f8d7e6b10",
            "environment": "prod",
            "domain": "https://secrets.example.com",
        }
    stack = root / "stack.yml"
    text, count = re.subn(
        r"^secrets:.*\n(?:[ #].*\n)*",
        yaml.safe_dump({"secrets": block}),
        stack.read_text(),
        flags=re.MULTILINE,
    )
    assert count == 1
    stack.write_text(text)


def test_each_stored_name_that_would_stop_the_build_is_listed_with_its_command(
    root: Path,
) -> None:
    with_warehouse(root, POSTGRES)
    with_provider(root, "sops")
    before = {
        "jobs": stored(
            root,
            "jobs",
            "DATABASE_URL",
            "WAREHOUSE_DATABASE_URL",
            "WAREHOUSE_READER_DATABASE_URL",
        ),
        "serve_init": stored(root, "serve_init", "WAREHOUSE_READER_DATABASE_URL"),
        "anfra": stored(root, "anfra", "PGPASSWORD"),
    }

    report = migrate(root)

    assert report is not None
    left = [
        ("jobs", "WAREHOUSE_DATABASE_URL"),
        ("jobs", "WAREHOUSE_READER_DATABASE_URL"),
        ("serve_init", "WAREHOUSE_READER_DATABASE_URL"),
        ("anfra", "PGPASSWORD"),
    ]
    assert report["secrets_left"] == [
        {
            "name": name,
            "container": container,
            "command": f"mb secrets remove {name} --container {container}",
        }
        for container, name in left
    ]
    assert report["notices"] == [ROWS_LOST, SECRETS_LEFT, DELIVERY, OLD_DATABASE]
    lines = describe(report)
    for container, name in left:
        assert (
            f"before the build: mb secrets remove {name} --container {container}"
            in lines
        )
    assert "synthetic" not in json.dumps(report)
    # It removes none itself: the old version still needs them until the switch.
    for container, text in before.items():
        assert (root / f"secrets/{container}.enc.yaml").read_text() == text
    # What it lists is what mb check and mb build would refuse, and nothing else.
    with pytest.raises(RefusalError) as refused:
        check_stored_names(load_project(root))
    assert {each.value for each in refused.value.refusals} == {name for _, name in left}


def test_no_secret_name_the_migration_calls_old_is_still_declared() -> None:
    declared = {
        (container, secret.name)
        for secret in read_entries(CORE_MANIFEST, core=True)
        for container in secret.used_by
    }
    assert not declared & {
        (container, name) for container, names in GONE_SECRETS.items() for name in names
    }


def test_an_infisical_project_is_told_to_clear_its_folders(root: Path) -> None:
    with_warehouse(root, POSTGRES)
    with_provider(root, "infisical")

    report = migrate(root)

    assert report is not None
    assert report["secrets_left"] == []
    assert report["notices"] == [
        ROWS_LOST,
        SECRETS_IN_INFISICAL,
        DELIVERY_BY_HAND,
        OLD_DATABASE,
    ]


def test_an_env_project_is_told_to_provision_again_before_it_deletes(
    root: Path,
) -> None:
    with_warehouse(root, POSTGRES)
    with_provider(root, "env")

    report = migrate(root)

    assert report is not None
    assert report["secrets_left"] == []
    assert report["notices"] == [ROWS_LOST, SECRETS_IN_ENV, DELIVERY, OLD_DATABASE]


@pytest.mark.parametrize(
    "content", [b"WAREHOUSE_DATABASE_URL: synthetic\n", b"A: synthetic\xff\n"]
)
def test_a_secrets_file_it_cannot_read_is_named_and_never_quoted(
    root: Path, content: bytes
) -> None:
    with_warehouse(root, POSTGRES)
    with_provider(root, "sops")
    (root / "secrets").mkdir(exist_ok=True)
    (root / "secrets/jobs.enc.yaml").write_bytes(content)
    stored(root, "anfra", "PGPASSWORD")

    report = migrate(root)

    assert report is not None
    assert [left["name"] for left in report["secrets_left"]] == ["PGPASSWORD"]
    assert SECRETS_UNREAD + "secrets/jobs.enc.yaml" in report["notices"]
    assert "synthetic" not in json.dumps(report)
    # The next check refuses the file by its path, and quotes it no more than this.
    with pytest.raises(RefusalError, match=r"jobs\.enc\.yaml") as refused:
        check_stored_names(load_project(root))
    assert "synthetic" not in str(refused.value)


@pytest.mark.parametrize("number", [1, 2, 3, 4])
def test_a_postgres_project_reaches_the_current_format_from_every_earlier_one(
    root: Path, number: int
) -> None:
    with_warehouse(root, POSTGRES, number)
    (root / OVERLAY).write_text("services: {}\n")
    commit(root)
    before = snapshot(root)

    code, document = invoke("--dry-run")
    assert code == 0, document
    assert document["migrations"] == list(range(number, 8))
    assert snapshot(root) == before

    code, document = invoke()
    assert code == 0, document
    migrated = document["migrated"]
    assert isinstance(migrated, list)
    assert migrated[-1]["from_format"] == 7
    # The first step reads the project too, and leaves the change to this one.
    assert migrated[-2]["from_format"] == 4
    assert migrated[-2]["warehouse"]["from"] == "postgres"
    assert migrated[-2]["files_removed"] == [OVERLAY]
    stack = yaml.safe_load((root / "stack.yml").read_text())
    assert stack["format"] == 8
    assert stack["warehouse"] == {"type": "duckdb", "settings": {}}
    assert not (root / OVERLAY).exists()


@pytest.mark.parametrize(
    ("before", "after"),
    [
        (
            "warehouse: {type: postgres, settings: {threads: 4}} # c\nz: 2\n",
            "warehouse: {type: duckdb, settings: {}} # c\nz: 2\n",
        ),
        (
            "warehouse:\n  type: 'postgres' # t\n  settings:\n    threads: 4\n\n"
            "# z\nz: 2\n",
            "warehouse:\n  type: duckdb # t\n  settings: {}\n\n# z\nz: 2\n",
        ),
        (
            "warehouse:\n  type: snowflake\n  settings:\n    account: a\n"
            "    reader_user: R\n    reader_role: X\n    warehouse: w",
            "warehouse:\n  type: snowflake\n  settings:\n    account: a\n"
            "    warehouse: w",
        ),
        # `off` stays a word: YAML 1.1 would read it as false.
        (
            "checks: {off: []}\nwarehouse: {type: postgres, settings: {}}\n",
            "checks: {off: []}\nwarehouse: {type: duckdb, settings: {}}\n",
        ),
        ("warehouse: {type: duckdb}\n", "warehouse: {type: duckdb}\n"),
    ],
)
def test_the_warehouse_changes_in_place_and_nothing_beside_it(
    before: str, after: str
) -> None:
    assert current_warehouse(before) == after
    assert current_warehouse(after) == after


def test_a_block_of_only_serving_settings_becomes_an_empty_one() -> None:
    after = current_warehouse(
        "warehouse:\n  type: bigquery\n  settings:\n    reader_role: x\nz: 2\n"
    )
    assert parse_yaml("stack.yml", after) == {
        "warehouse": {"type": "bigquery", "settings": {}},
        "z": 2,
    }


def test_a_warehouse_it_cannot_edit_is_refused_not_guessed() -> None:
    shared = "base: &b {type: postgres, settings: {}}\nwarehouse: *b\nother: *b\n"
    with pytest.raises(ProjectError, match="cannot rewrite the warehouse block"):
        current_warehouse(shared)


@pytest.mark.parametrize(
    ("sql", "found"),
    [
        ("select coalesce(a, 1), sum(b) filter (where b > 0) from t", []),
        ("select 1 -- to_char(a, 'b') ~* 'c'\n", []),
        ("select 'to_char(' as a", []),
        ("with to_char (a) as (select 1) select a from to_char", []),
        ("select a::jsonb from t", [(1, "jsonb")]),
        ("select 1\nfrom t\nwhere a ~* 'b'", [(3, "~*")]),
        (
            "{% if target.type == 'postgres' %}\nselect 1\n{% endif %}",
            [(1, "{% if target.type == 'postgres' %}")],
        ),
        (
            "select\n    {{ 'now()' if target.type == 'postgres' else 'x' }} as a",
            [(2, "{{ 'now()' if target.type == 'postgres' else 'x' }}")],
        ),
        (
            '{% if\n    target.type == "postgres"\n%}select 1{% endif %}',
            [(1, '{% if\n    target.type == "postgres"\n%}')],
        ),
        ("select {{ ref('a') }}.b, 'postgres' as c, {{ ref('d') }}.e from t", []),
        ("{% if a %}select 'postgres' as b{% endif %}", []),
        ("select {{ json_value('payload', 'a') }} from t", []),
        ("select 'open", [(1, "SQL that cannot be read")]),
    ],
)
def test_only_what_duckdb_has_not_is_listed(
    sql: str, found: list[tuple[int, str]]
) -> None:
    assert postgres_only(sql) == found
