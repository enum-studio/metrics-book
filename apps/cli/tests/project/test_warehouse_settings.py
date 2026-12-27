import json
from dataclasses import asdict
from pathlib import Path

import pytest
import yaml
from project_support import STACK
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.project import ProjectError, parse_stack, parse_yaml
from metrics_book.project.warehouse_ready import build_not_ready
from metrics_book.project.warehouse_spend import manual_run_limit
from metrics_book.upgrade.stack_file import GONE_SETTINGS

SETTINGS = {
    "bigquery": {
        "project": "sample",
        "location": "EU",
        "max_bytes_billed_per_query": 1,
        "max_chain_runs_per_day": 24,
    },
    "snowflake": {
        "account": "sample",
        "database": "sample",
        "warehouse": "sample",
        "owner_user": "owner",
        "owner_role": "owner",
        "statement_timeout_seconds": 1,
        "max_chain_runs_per_day": 24,
    },
}


def stack_text(kind: str, settings: dict[str, object], cron: str = "0 * * * *") -> str:
    document = parse_yaml("stack.yml", STACK)
    document["warehouse"] = {"type": kind, "settings": settings}
    document["schedules"][0]["cron"] = cron
    return yaml.safe_dump(document)


def test_hourly_chain_refuses_four_daily_runs() -> None:
    with pytest.raises(ProjectError) as raised:
        parse_stack(
            stack_text("bigquery", SETTINGS["bigquery"] | {"max_chain_runs_per_day": 4})
        )
    message = str(raised.value)
    assert "warehouse.settings.max_chain_runs_per_day" in message
    assert "counted 24 daily billable runs; the limit is 4." in message
    assert "lower" in message and "each run bills" in message


@pytest.mark.parametrize("kind", SETTINGS)
def test_cloud_settings_load_and_reject_unknown_keys(kind: str) -> None:
    settings = SETTINGS[kind] | {"threads": 2}
    assert parse_stack(stack_text(kind, settings)).warehouse.settings == settings
    with pytest.raises(ProjectError, match=r"warehouse.settings.typo: unknown key"):
        parse_stack(stack_text(kind, settings | {"typo": 1}))


@pytest.mark.parametrize(
    "kind,key", [(kind, key) for kind, settings in SETTINGS.items() for key in settings]
)
def test_each_cloud_setting_is_required(kind: str, key: str) -> None:
    with pytest.raises(ProjectError, match=f"'{key}' is a required property"):
        parse_stack(
            stack_text(kind, {k: v for k, v in SETTINGS[kind].items() if k != key})
        )


@pytest.mark.parametrize(
    "kind,key",
    [
        (kind, key)
        for kind, settings in SETTINGS.items()
        for key, value in settings.items()
        if isinstance(value, int)
    ]
    + [(kind, "threads") for kind in SETTINGS],
)
@pytest.mark.parametrize("value", [0, -1, 1.5, True, "1"])
def test_budget_and_threads_are_positive_integers(
    kind: str, key: str, value: object
) -> None:
    with pytest.raises(ProjectError, match=key):
        parse_stack(stack_text(kind, SETTINGS[kind] | {key: value}))


@pytest.mark.parametrize(
    ("kind", "key"),
    [(kind, key) for kind in SETTINGS for key in sorted(GONE_SETTINGS)],
)
def test_a_setting_of_a_serving_cloud_warehouse_is_unknown(kind: str, key: str) -> None:
    with pytest.raises(ProjectError, match=f"warehouse.settings.{key}: unknown key"):
        parse_stack(stack_text(kind, SETTINGS[kind] | {key: "reader"}))


def test_postgres_is_no_warehouse_type() -> None:
    with pytest.raises(ProjectError, match=r"warehouse.type:"):
        parse_stack(stack_text("postgres", {}))


@pytest.mark.parametrize("kind", ["duckdb", *SETTINGS])
def test_only_duckdb_and_bigquery_build_in_this_version(kind: str) -> None:
    refusal = build_not_ready(kind)

    if kind in ("duckdb", "bigquery"):
        assert refusal is None
        return
    assert refusal is not None
    assert asdict(refusal) == {
        "code": "warehouse.build_not_ready",
        "field": "warehouse.type",
        "value": kind,
        "rule": (
            f"Building in {kind} and serving from DuckDB is not ready in this version."
        ),
        "suggestion": "Use warehouse.type: duckdb or bigquery.",
    }


def test_duckdb_settings_and_unbudgeted_crons_are_unchanged() -> None:
    settings = {"arbitrary": {"nested": True}}
    assert (
        parse_stack(stack_text("duckdb", settings, "99 * * * *")).warehouse.settings
        == settings
    )


@pytest.mark.parametrize("job", ["noop", "expire_query_results"])
def test_each_chain_rounds_up_and_non_billing_core_jobs_do_not_count(job: str) -> None:
    document = parse_yaml(
        "stack.yml",
        stack_text("bigquery", SETTINGS["bigquery"] | {"max_chain_runs_per_day": 1}),
    )
    entry = document["schedules"][0] | {"cron": "0 0 * * 1"}
    document["schedules"] = [entry, entry | {"job": job, "cron": "* * * * *"}]
    parse_stack(yaml.safe_dump(document))
    document["schedules"].append(entry)
    with pytest.raises(ProjectError, match="counted 2 daily billable runs"):
        parse_stack(yaml.safe_dump(document))


def test_warehouse_traits_keep_reserved_names_keyed_by_warehouse() -> None:
    from metrics_book.project.warehouse_traits import warehouse_traits
    from metrics_book.secrets.manifest import (
        PROJECT_RESERVED_NAMES,
        WAREHOUSE_DBT_SECRETS,
    )

    traits = warehouse_traits()
    assert {kind: trait.dbt_secret_names for kind, trait in traits.items()} == {
        "duckdb": (),
        "snowflake": ("DBT_ENV_SECRET_SNOWFLAKE_PRIVATE_KEY",),
        "bigquery": (
            "DBT_ENV_SECRET_BIGQUERY_PRIVATE_KEY",
            "DBT_ENV_SECRET_BIGQUERY_PRIVATE_KEY_ID",
            "DBT_ENV_SECRET_BIGQUERY_CLIENT_EMAIL",
        ),
    }
    assert sorted(WAREHOUSE_DBT_SECRETS) == sorted(
        name for trait in traits.values() for name in trait.dbt_secret_names
    )
    assert traits["snowflake"].fixed_environment_names == (
        "SNOWFLAKE_DISABLE_PLATFORM_DETECTION",
    )
    assert all(
        name in PROJECT_RESERVED_NAMES
        for trait in traits.values()
        for name in trait.fixed_environment_names
    )


def test_schedule_refusal_survives_cli_json(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:

    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("PROJECT_ROOT", str(tmp_path))
    (tmp_path / "stack.yml").write_text(
        stack_text("bigquery", SETTINGS["bigquery"] | {"max_chain_runs_per_day": 4})
    )
    result = CliRunner().invoke(app, ["secrets", "list", "--json"])
    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "warehouse.schedule_budget"
    assert refusal["field"] == "warehouse.settings.max_chain_runs_per_day"
    assert refusal["value"] == 24
    assert "the limit is 4." in refusal["rule"]
    assert "each run bills" in refusal["suggestion"]


@pytest.mark.parametrize("kind", SETTINGS)
@pytest.mark.parametrize("checkout", [False, True])
def test_cloud_stack_file_selects_the_jobs_extra(
    tmp_path: Path, repo_root: Path, kind: str, checkout: bool
) -> None:
    from metrics_book.dev.images import core_images
    from metrics_book.dev.workspace import locate

    (tmp_path / "stack.yml").write_text(stack_text(kind, SETTINGS[kind]))
    workspace = locate(tmp_path, core=repo_root if checkout else None)
    assert workspace.project.stack.warehouse.settings == SETTINGS[kind]
    assert core_images(workspace).jobs_extra == kind


@pytest.mark.parametrize("key", ["project", "location"])
@pytest.mark.parametrize(
    "value",
    [
        "{{ 'rendered_setting_marker' }}",
        "a{b",
        "a}b",
        "a%b",
        "a b",
        "a\nb",
        "a\tb",
        "a/b",
        "a#b",
        "a?b",
        "a\n",
        "a\u00a0b",
    ],
)
def test_settings_refuse_templates_and_delimiters(key: str, value: str) -> None:
    with pytest.raises(ProjectError, match=key):
        parse_stack(stack_text("bigquery", SETTINGS["bigquery"] | {key: value}))


@pytest.mark.parametrize("key", ["project", "location"])
def test_no_plain_setting_can_contain_at(key: str) -> None:
    with pytest.raises(ProjectError, match=key):
        parse_stack(stack_text("bigquery", SETTINGS["bigquery"] | {key: "a@b"}))


@pytest.mark.parametrize(
    "kind,key,maximum",
    [
        ("bigquery", "max_bytes_billed_per_query", 2**63 - 1),
        ("bigquery", "max_chain_runs_per_day", 1440),
        ("snowflake", "max_chain_runs_per_day", 1440),
    ],
)
def test_spend_settings_have_schema_ceilings(kind: str, key: str, maximum: int) -> None:
    parse_stack(stack_text(kind, SETTINGS[kind] | {key: maximum}))
    for value in (maximum + 1, 10**30):
        with pytest.raises(ProjectError, match=key):
            parse_stack(stack_text(kind, SETTINGS[kind] | {key: value}))


def test_the_copy_limit_is_optional_and_bounded() -> None:
    key = "max_copy_bytes_per_run"
    for value in (1024**3, 10 * 1024**4):
        settings = SETTINGS["bigquery"] | {key: value}
        stack = parse_stack(stack_text("bigquery", settings))
        assert stack.warehouse.settings[key] == value
    for refused in (1024**3 - 1, 10 * 1024**4 + 1, "50GiB"):
        with pytest.raises(ProjectError, match=key):
            parse_stack(stack_text("bigquery", SETTINGS["bigquery"] | {key: refused}))
    with pytest.raises(ProjectError, match=f"{key}: unknown key"):
        parse_stack(stack_text("snowflake", SETTINGS["snowflake"] | {key: 1024**3}))


def test_the_preview_limit_is_optional_and_bounded() -> None:
    key = "max_bytes_billed_per_preview"
    for value in (10 * 1024**2, 1024**4):
        settings = SETTINGS["bigquery"] | {key: value}
        stack = parse_stack(stack_text("bigquery", settings))
        assert stack.warehouse.settings[key] == value
    for refused in (10 * 1024**2 - 1, 1024**4 + 1, "1GiB"):
        with pytest.raises(ProjectError, match=key):
            parse_stack(stack_text("bigquery", SETTINGS["bigquery"] | {key: refused}))


@pytest.mark.parametrize("kind", SETTINGS)
@pytest.mark.parametrize(
    "job", ["chain", "load", "transform", "build", "catalog", "bench", "acme_refresh"]
)
def test_each_billable_job_counts_toward_the_schedule_budget(
    kind: str, job: str
) -> None:
    document = parse_yaml(
        "stack.yml",
        stack_text(kind, SETTINGS[kind] | {"max_chain_runs_per_day": 1}, "* * * * *"),
    )
    document["schedules"][0]["job"] = job
    with pytest.raises(ProjectError) as caught:
        parse_stack(yaml.safe_dump(document))
    assert caught.value.refusals[0].value == 1440


@pytest.mark.parametrize("kind", SETTINGS)
def test_weekly_schedule_is_measured_on_its_busiest_day(kind: str) -> None:
    with pytest.raises(ProjectError) as caught:
        parse_stack(
            stack_text(
                kind, SETTINGS[kind] | {"max_chain_runs_per_day": 4}, "0 * * * 1"
            )
        )
    assert caught.value.refusals[0].value == 24


def test_different_weekdays_do_not_add_to_the_same_daily_budget() -> None:
    document = parse_yaml(
        "stack.yml",
        stack_text(
            "bigquery",
            SETTINGS["bigquery"] | {"max_chain_runs_per_day": 1},
            "0 0 * * 1",
        ),
    )
    document["schedules"].append(document["schedules"][0] | {"cron": "0 0 * * 2"})
    parse_stack(yaml.safe_dump(document))


def test_different_billable_jobs_add_on_the_same_day() -> None:
    document = parse_yaml(
        "stack.yml",
        stack_text(
            "bigquery",
            SETTINGS["bigquery"] | {"max_chain_runs_per_day": 24},
            "0 * * * 1",
        ),
    )
    document["schedules"].append(document["schedules"][0] | {"job": "transform"})
    with pytest.raises(ProjectError) as caught:
        parse_stack(yaml.safe_dump(document))
    assert caught.value.refusals[0].value == 48


@pytest.mark.parametrize("cron", ["* * 15 * *", "* * 1 1 *", "* * 29 2 *"])
def test_monthly_annual_and_leap_day_peaks_are_budgeted(cron: str) -> None:
    with pytest.raises(ProjectError) as caught:
        parse_stack(
            stack_text(
                "bigquery", SETTINGS["bigquery"] | {"max_chain_runs_per_day": 1}, cron
            )
        )
    assert caught.value.refusals[0].value == 1440


def test_monthly_single_run_does_not_count_a_month_as_one_day() -> None:
    parse_stack(
        stack_text(
            "bigquery",
            SETTINGS["bigquery"] | {"max_chain_runs_per_day": 1},
            "0 0 15 * *",
        )
    )


def test_schedule_budget_checks_date_and_weekday_collisions_in_other_years() -> None:
    document = parse_yaml(
        "stack.yml",
        stack_text(
            "bigquery",
            SETTINGS["bigquery"] | {"max_chain_runs_per_day": 1},
            "0 0 14 3 *",
        ),
    )
    document["schedules"].append(document["schedules"][0] | {"cron": "0 1 * * 5"})
    with pytest.raises(ProjectError) as caught:
        parse_stack(yaml.safe_dump(document))
    assert caught.value.refusals[0].value == 2


def test_optional_query_deadline_is_part_of_the_project_format() -> None:
    stack = parse_stack(
        stack_text("bigquery", SETTINGS["bigquery"] | {"job_timeout_seconds": 37})
    )
    assert stack.warehouse.settings["job_timeout_seconds"] == 37


@pytest.mark.parametrize("deadline", [0, 3601, True])
def test_query_deadline_refuses_an_unbounded_setting(deadline: object) -> None:
    with pytest.raises(ProjectError, match="job_timeout_seconds"):
        parse_stack(
            stack_text(
                "bigquery", SETTINGS["bigquery"] | {"job_timeout_seconds": deadline}
            )
        )


@pytest.mark.parametrize(
    ("kind", "cron", "runs", "own", "expected"),
    [
        ("bigquery", "0 2,10,18 * * *", 4, None, (1, "max_chain_runs_per_day")),
        ("snowflake", "0 2,10,18 * * *", 3, None, (0, "max_chain_runs_per_day")),
        # Turned off by the project, with nothing left free either.
        ("bigquery", "0 2 * * *", 1, 0, (0, "manual_runs_per_day")),
        # At a tie both hold it, and the warehouse's is named first.
        ("bigquery", "0 2 * * *", 11, None, (10, "max_chain_runs_per_day")),
        ("bigquery", "0 2 * * *", 24, 5, (5, "manual_runs_per_day")),
        ("bigquery", "0 2 * * *", 24, None, (10, "manual_runs_per_day")),
    ],
)
def test_manual_runs_take_what_the_busiest_scheduled_day_leaves(
    kind: str, cron: str, runs: int, own: int | None, expected: tuple[int, str]
) -> None:
    document = parse_yaml(
        "stack.yml",
        stack_text(kind, SETTINGS[kind] | {"max_chain_runs_per_day": runs}, cron),
    )
    if own is not None:
        document["manual_runs_per_day"] = own
    assert manual_run_limit(parse_stack(yaml.safe_dump(document))) == expected


@pytest.mark.parametrize("value", [-1, 101, 1.5, "10", True])
def test_manual_runs_per_day_is_a_whole_number_to_100(value: object) -> None:
    document = parse_yaml("stack.yml", stack_text("bigquery", SETTINGS["bigquery"]))
    document["manual_runs_per_day"] = value
    with pytest.raises(ProjectError) as caught:
        parse_stack(yaml.safe_dump(document))
    assert caught.value.field == "stack.yml:manual_runs_per_day"
    assert caught.value.suggestion == "Use a whole number from 0 to 100, such as 10."
