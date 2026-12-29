"""mb upgrade from project format 2 to 3 (docs/standards/sql.md, File names): a
model has one name, so `mb check` refuses an alias at format 3. The migration
gives each of the project's own aliased models its alias as its name, keeping
every relation the warehouse holds, rewrites every mention of the old name, and
lists what it left: a template's copies, which `mb templates install` renames,
and an alias it cannot apply safely."""

import json
from pathlib import Path

import pytest
import testkit
import yaml
from typer.testing import CliRunner
from upgrade_support import CORE, commit, snapshot

from metrics_book.cli import app
from metrics_book.commands import upgrade
from metrics_book.dbt_rules.rules import ALIAS_RULE
from metrics_book.templates.lock import read_lock
from metrics_book.upgrade.format_3 import describe

MODELS = "transform/models/acme"
STAGING = f"{MODELS}/staging"
INTERMEDIATE = f"{MODELS}/intermediate"
COPIED = "transform/models/templates/shop/staging"
LONG = "stg_acme__shop_orders_with_every_word_kept_in_full_here"
SHORT = "stg_acme__shop_orders"
STEP = "int_acme__calculate_order_amounts_before_every_refund"
STEP_SHORT = "int_acme__calculate_order_amounts"
FILLER = "stg_acme__shop_refund_lines_from_the_refunds_table"
FILLER_SHORT = "stg_acme__shop_refund_lines"

STAGING_YML = f"""\
models:
  - name: {LONG}
    description: One row per order, from {LONG}'s source.
    config:
      materialized: view
      # Postgres cuts names at 63 characters.
      alias: {SHORT}
      contract: {{ enforced: true }}
  - name: {FILLER}
    config:
      alias: "{FILLER_SHORT}"
  - name: stg_acme__clashes
    config:
      alias: stg_acme__events
  - name: stg_acme__events
"""

INTERMEDIATE_YML = f"""\
models:
  - name: {STEP}
    config:
      alias: {STEP_SHORT}
  - name: int_acme__set_in_sql

unit_tests:
  - name: amounts_add_up
    model: {STEP}
    given:
      - input: ref('{LONG}')
        rows: []
    expect:
      rows: []
"""

COPIED_YML = """\
models:
  - name: stg_shop__sample_orders_with_their_long_name
    config:
      alias: stg_shop__sample_orders
"""


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A project at format 2 holding every case the migration meets."""
    root = testkit.project(tmp_path / "project", "acme")
    stack = root / "stack.yml"
    stack.write_text(stack.read_text().replace("format: 8", "format: 2"))
    files = {
        f"{STAGING}/staging.yml": STAGING_YML,
        f"{STAGING}/{LONG}.sql": "select 1 as order_id\n",
        f"{STAGING}/{FILLER}.sql": "select 1 as refund_line_id\n",
        f"{STAGING}/stg_acme__clashes.sql": "select 1 as event_id\n",
        f"{STAGING}/stg_acme__events.sql": "select 1 as event_id\n",
        f"{INTERMEDIATE}/intermediate.yml": INTERMEDIATE_YML,
        f"{INTERMEDIATE}/{STEP}.sql": f'select * from {{{{ ref("{LONG}") }}}}\n',
        f"{INTERMEDIATE}/int_acme__set_in_sql.sql": (
            "{{ config(alias='int_acme__other') }}\nselect 1 as event_id\n"
        ),
        f"{MODELS}/marts/fct_acme__orders.sql": (
            f"select * from {{{{ ref('{STEP}') }}}}\n"
            f"-- {STEP}_notes stays: it is another name.\n"
        ),
        "transform/macros/staging_adapters.sql": (
            '{% macro staging_adapters() %}{{ return({"stg_shop__refund_lines": '
            f'["{FILLER}"]}}) }}}}{{% endmacro %}}\n'
        ),
        f"{COPIED}/sample.yml": COPIED_YML,
        f"{COPIED}/stg_shop__sample_orders_with_their_long_name.sql": "select 1\n",
    }
    for relative, text in files.items():
        (root / relative).parent.mkdir(parents=True, exist_ok=True)
        (root / relative).write_text(text)
    (root / "templates.lock.yml").write_text(
        yaml.safe_dump(
            {
                "templates": {
                    "shop": {
                        "version": 1,
                        "files": {
                            path: "0" * 64 for path in files if path.startswith(COPIED)
                        },
                        "edits": [f"fill:stg_shop__refund_lines={FILLER}"],
                    }
                }
            }
        )
    )
    commit(root)
    monkeypatch.chdir(root)
    monkeypatch.setattr(upgrade, "real_check", lambda _: (0, "{}"))
    return root


def invoke(*arguments: str) -> tuple[int, dict[str, object]]:
    result = CliRunner().invoke(app, ["upgrade", CORE, "--json", *arguments])
    return result.exit_code, json.loads(result.output)


def test_a_dry_run_shows_the_renames_and_changes_nothing(project: Path) -> None:
    before = snapshot(project)

    code, document = invoke("--dry-run")

    assert code == 0, document
    assert document["migrations"] == [2, 3, 4, 5, 6, 7]
    assert f"+++ b/{STAGING}/{SHORT}.sql" in str(document["diff"])
    assert "+format: 8" in str(document["diff"])
    assert snapshot(project) == before


def test_own_aliased_models_take_their_alias_as_their_name(project: Path) -> None:
    code, document = invoke()

    assert code == 0, document
    [migrated, _] = document["migrated"]
    assert migrated["from_format"] == 2
    assert {(m["old"], m["new"]) for m in migrated["models_renamed"]} == {
        (LONG, SHORT),
        (FILLER, FILLER_SHORT),
        (STEP, STEP_SHORT),
    }
    # Each file moved beside itself; the warehouse keeps every relation's name.
    for folder, old, new in (
        (STAGING, LONG, SHORT),
        (STAGING, FILLER, FILLER_SHORT),
        (INTERMEDIATE, STEP, STEP_SHORT),
    ):
        assert not (project / folder / f"{old}.sql").exists()
        assert (project / folder / f"{new}.sql").is_file()
    staging = (project / STAGING / "staging.yml").read_text()
    assert staging == (
        STAGING_YML.replace(LONG, SHORT)
        .replace(FILLER, FILLER_SHORT)
        .replace("      # Postgres cuts names at 63 characters.\n", "")
        .replace(f"      alias: {SHORT}\n", "")
        .replace(f'    config:\n      alias: "{FILLER_SHORT}"\n', "")
    )
    # An emptied config goes; the unit test and its input follow the rename.
    intermediate = yaml.safe_load(
        (project / INTERMEDIATE / "intermediate.yml").read_text()
    )
    assert intermediate["models"][0] == {"name": STEP_SHORT}
    assert intermediate["unit_tests"][0]["model"] == STEP_SHORT
    assert intermediate["unit_tests"][0]["given"][0]["input"] == f"ref('{SHORT}')"
    step = (project / INTERMEDIATE / f"{STEP_SHORT}.sql").read_text()
    assert f'ref("{SHORT}")' in step
    mart = (project / MODELS / "marts/fct_acme__orders.sql").read_text()
    assert f"ref('{STEP_SHORT}')" in mart
    assert f"{STEP}_notes" in mart
    # The template's contract still reads the renamed filler.
    assert (
        f'["{FILLER_SHORT}"]'
        in (project / "transform/macros/staging_adapters.sql").read_text()
    )
    assert read_lock(project)["shop"].edits == (
        f"fill:stg_shop__refund_lines={FILLER_SHORT}",
    )
    assert "format: 8" in (project / "stack.yml").read_text()


def test_what_it_cannot_rename_is_listed_and_left(project: Path) -> None:
    copied = (project / COPIED / "sample.yml").read_text()

    code, document = invoke()

    assert code == 0, document
    [migrated, _] = document["migrated"]
    left = {(m["file"], m["field"], m["value"]) for m in migrated["aliases_left"]}
    assert left == {
        (
            f"{STAGING}/staging.yml",
            "stg_acme__clashes.config.alias",
            "stg_acme__events",
        ),
        (
            f"{INTERMEDIATE}/int_acme__set_in_sql.sql",
            "int_acme__set_in_sql.config.alias",
            "config(alias=...)",
        ),
    }
    assert {m["code"] for m in migrated["aliases_left"]} == {ALIAS_RULE}
    assert all(m["suggestion"] for m in migrated["aliases_left"])
    assert "alias: stg_acme__events" in (project / STAGING / "staging.yml").read_text()
    # A template's copy is the template's to rename: mb templates install does it.
    assert migrated["templates_to_install"] == [
        {
            "template": "shop",
            "models": ["stg_shop__sample_orders_with_their_long_name"],
        }
    ]
    assert (project / COPIED / "sample.yml").read_text() == copied
    lines = describe(migrated)
    assert (
        "left for you: run mb templates install shop; its release renames "
        "stg_shop__sample_orders_with_their_long_name, each to its alias"
    ) in lines
    assert any(line.startswith(f"renamed {LONG} to {SHORT}") for line in lines)


def test_a_project_with_no_alias_reports_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = testkit.project(tmp_path / "project", "acme")
    stack = root / "stack.yml"
    stack.write_text(stack.read_text().replace("format: 8", "format: 2"))
    commit(root)
    monkeypatch.chdir(root)
    monkeypatch.setattr(upgrade, "real_check", lambda _: (0, "{}"))

    code, document = invoke()

    assert code == 0, document
    assert document["migrations"] == [2, 3, 4, 5, 6, 7]
    [only] = document["migrated"]
    assert only["from_format"] == 7
    assert "format: 8" in stack.read_text()
