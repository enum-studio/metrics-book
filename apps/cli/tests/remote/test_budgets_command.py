"""mb budgets owners: who may set a metric's budget, and through which role."""

import json
from pathlib import Path

import pytest
import yaml
from testkit.projects import project
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.commands import budgets

ROW = {
    "accepted_at": None,
    "attributes": {},
    "created_at": "2026-11-30T10:00:00.000Z",
    "created_by": "admin",
    "domain": None,
    "expires_at": None,
    "idp_group": None,
    "provider": "oidc",
    "revision": "1",
    "revoked_at": None,
}


def assignment(index: int, email: str, roles: list[str], state: str) -> dict:
    return {
        **ROW,
        "id": f"00000000-0000-4000-8000-00000000000{index}",
        "email": email,
        "roles": roles,
        "state": state,
    }


@pytest.fixture
def shop(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = project(tmp_path / "shop", template="ecommerce")
    monkeypatch.chdir(root)
    monkeypatch.setattr(
        budgets,
        "assignments",
        lambda url: [
            assignment(
                1, "fin@example.com", ["viewer", "finance_budget_owner"], "active"
            ),
            assignment(2, "mkt@example.com", ["marketing_budget_owner"], "active"),
            assignment(3, "boss@example.com", ["admin"], "pending"),
            assignment(4, "gone@example.com", ["finance_budget_owner"], "revoked"),
        ],
    )
    return root


def test_owners_names_the_team_role_admin_and_who_holds_them(shop: Path) -> None:
    result = CliRunner().invoke(
        app, ["budgets", "owners", "total_net_sales_excl_vat", "--json"]
    )
    assert result.exit_code == 0, result.output
    document = json.loads(result.output)
    assert document["record_types"] == ["budget"]
    assert document["owners_from"] == ["budget"]
    assert document["tags"] == ["budget:finance"]
    assert document["roles"] == ["finance_budget_owner", "admin"]
    assert [(o["email"], o["role"], o["state"]) for o in document["owners"]] == [
        ("fin@example.com", "finance_budget_owner", "active"),
        ("boss@example.com", "admin", "pending"),
    ]


def test_owners_of_a_marketing_metric(shop: Path) -> None:
    result = CliRunner().invoke(
        app, ["budgets", "owners", "total_marketing_spend_excl_vat"]
    )
    assert result.exit_code == 0, result.output
    assert "set by marketing_budget_owner, admin" in result.output
    assert "mkt@example.com through marketing_budget_owner (active)" in result.output


def test_owners_of_a_folder_run_from_the_top_folder_down(shop: Path) -> None:
    path = shop / "records/budget.yml"
    document = yaml.safe_load(path.read_text())
    document["attach"]["metrics"] = "any"
    document["owners_from"] = ["domain"]
    document.pop("split_by", None)
    path.write_text(yaml.safe_dump(document))
    result = CliRunner().invoke(
        app, ["budgets", "owners", "average_order_value_excl_vat", "--json"]
    )
    assert result.exit_code == 0, result.output
    document = json.loads(result.output)
    [tag] = document["tags"]
    folder = tag.removeprefix("domain:").split(".")
    assert len(folder) > 1
    assert document["roles"] == [
        f"{folder[0]}_budget_owner",
        f"{'__'.join(folder)}_budget_owner",
        "admin",
    ]


def test_a_metric_no_owner_type_lists_is_refused_with_the_nearest(shop: Path) -> None:
    result = CliRunner().invoke(
        app, ["budgets", "owners", "total_net_sales_excl_vatt", "--json"]
    )
    assert result.exit_code == 1
    [refusal] = json.loads(result.output)["refusals"]
    assert refusal["code"] == "budgets.metric_unlisted"
    assert refusal["field"] == "metric"
    assert refusal["value"] == "total_net_sales_excl_vatt"
    assert "total_net_sales_excl_vat" in refusal["suggestion"]


@pytest.fixture
def budget_api():
    """Recorded API replies exercise the real transport and generated contract."""
    import secrets
    from contextlib import contextmanager
    from http.server import BaseHTTPRequestHandler

    from transport_security_test import listener, send

    from metrics_book.remote.store import LoginToken, write_login

    @contextmanager
    def serve(response=None, status=200):
        requests = []

        def respond(request: BaseHTTPRequestHandler) -> None:
            payload = (
                json.loads(request.rfile.read(int(request.headers["Content-Length"])))
                if request.command == "POST"
                else None
            )
            requests.append((request.command, request.path, payload))
            answer = response
            if answer is None:
                changes = [
                    {
                        **{
                            key: value for key, value in item.items() if key != "fields"
                        },
                        "id": f"record-{index}",
                        "version": 1,
                        "old": None,
                        "new": item["fields"]["value"],
                        "change": "new",
                        # The api marks an item it wrote as a backfill.
                        **(
                            {"backfill": True}
                            if payload.get("backfill") and item["attach_from"] < "2500"
                            else {}
                        ),
                    }
                    for index, item in enumerate(payload["items"])
                ]
                answer = {
                    "status": "dry_run" if "dry_run=true" in request.path else "done",
                    "record": None,
                    "changes": changes,
                    "counts": {
                        "new": len(changes),
                        "changed": 0,
                        "unchanged": 0,
                        "total": len(changes),
                    },
                }
            send(request, json.dumps(answer).encode(), status=status)

        with listener(respond) as origin:
            write_login(
                origin,
                LoginToken(
                    secrets.token_urlsafe(32),
                    secrets.token_urlsafe(32),
                    4_000_000_000,
                    "metrics:read",
                ),
            )
            yield origin, requests

    return serve


def test_set_values_preserves_exact_decimals_and_consecutive_periods(
    budget_api,
) -> None:
    with budget_api() as (origin, requests):
        result = CliRunner().invoke(
            app,
            [
                "budgets",
                "set",
                "net_sales",
                "--grain",
                "month",
                "--from",
                "2027-12",
                "--values",
                "12345678901234567890.1250,-2.00",
                "--url",
                origin,
                "--json",
            ],
        )
    assert result.exit_code == 0, result.output
    _, path, payload = requests[0]
    assert path == "/api/v1/actions/set_budget?dry_run=false"
    assert payload["items"] == [
        {
            "attach_metric": "net_sales",
            "attach_grain": "month",
            "attach_from": "2027-12-01",
            "attach_to": "2027-12-31",
            "fields": {"value": "12345678901234567890.1250"},
        },
        {
            "attach_metric": "net_sales",
            "attach_grain": "month",
            "attach_from": "2028-01-01",
            "attach_to": "2028-01-31",
            "fields": {"value": "-2.00"},
        },
    ]
    document = json.loads(result.output)
    assert document["counts"] == {"new": 2, "changed": 0, "unchanged": 0, "total": 2}
    assert document["changes"][0]["period"] == "2027-12"
    assert document["changes"][0]["value"] == "12345678901234567890.1250"


@pytest.mark.parametrize(
    "contents",
    [
        "period,DK,SE\n2027-01,120000.01,118000.02\n",
        " period , DK , SE \n 2027-01 , 120000.01 , 118000.02 \n",
        "period,country,value\n2027-01,DK,120000.01\n2027-01,SE,118000.02\n",
        " period , country , value \n"
        " 2027-01 , DK , 120000.01 \n 2027-01 , SE , 118000.02 \n",
    ],
)
def test_set_wide_and_long_split_csv(tmp_path: Path, budget_api, contents: str) -> None:
    path = tmp_path / "budget.csv"
    path.write_text(contents)
    with budget_api() as (origin, requests):
        result = CliRunner().invoke(
            app,
            [
                "budgets",
                "set",
                "net_sales",
                "--by",
                "country",
                "--file",
                str(path),
                "--url",
                origin,
                "--json",
            ],
        )
    assert result.exit_code == 0, result.output
    items = requests[0][2]["items"]
    assert [(item["narrow"], item["fields"]) for item in items] == [
        ({"country": "DK"}, {"value": "120000.01"}),
        ({"country": "SE"}, {"value": "118000.02"}),
    ]


@pytest.mark.parametrize(
    "period,grain,start,end",
    [
        ("2027-Q4", "quarter", "2027-10-01", "2027-12-31"),
        ("2028", "year", "2028-01-01", "2028-12-31"),
        ("2028-02", "month", "2028-02-01", "2028-02-29"),
        ("2028-02-29", "day", "2028-02-29", "2028-02-29"),
    ],
)
def test_set_total_csv_infers_grain(
    tmp_path: Path, budget_api, period, grain, start, end
) -> None:
    path = tmp_path / "budget.csv"
    path.write_text(f"period,value\n{period},100.0001\n")
    with budget_api() as (origin, requests):
        result = CliRunner().invoke(
            app,
            [
                "budgets",
                "set",
                "net_sales",
                "--file",
                str(path),
                "--url",
                origin,
                "--json",
            ],
        )
    assert result.exit_code == 0, result.output
    item = requests[0][2]["items"][0]
    assert (item["attach_grain"], item["attach_from"], item["attach_to"]) == (
        grain,
        start,
        end,
    )


def test_dry_run_prints_diff_and_unchanged_is_reported(budget_api) -> None:
    change = {
        "id": "record-0",
        "version": 3,
        "attach_metric": "net_sales",
        "attach_grain": "month",
        "attach_from": "2027-01-01",
        "attach_to": "2027-01-31",
        "narrow": {"country": "DK"},
        "old": "120.00",
        "new": "120.00",
        "change": "unchanged",
    }
    response = {
        "status": "dry_run",
        "record": None,
        "changes": [change],
        "counts": {"new": 0, "changed": 0, "unchanged": 1, "total": 1},
    }
    with budget_api(response) as (origin, requests):
        result = CliRunner().invoke(
            app,
            [
                "budgets",
                "set",
                "net_sales",
                "--grain",
                "month",
                "--from",
                "2027-01",
                "--values",
                "120.00",
                "--dry-run",
                "--url",
                origin,
            ],
        )
    assert result.exit_code == 0, result.output
    assert "2027-01 country=DK: 120.00 -> 120.00 (unchanged)" in result.output
    assert "dry_run=true" in requests[0][1]
    response["status"] = "done"
    with budget_api(response) as (origin, _):
        result = CliRunner().invoke(
            app,
            [
                "budgets",
                "set",
                "net_sales",
                "--grain",
                "month",
                "--from",
                "2027-01",
                "--values",
                "120.00",
                "--url",
                origin,
                "--json",
            ],
        )
    assert json.loads(result.output)["changes"][0]["version"] == 3
    assert json.loads(result.output)["counts"]["unchanged"] == 1


@pytest.mark.parametrize(
    "value", ["1e5", "1E-2", "NaN", "Infinity", "1_000", "1,", ".25", "1.", " 12", "+1"]
)
def test_bad_decimal_is_usage_before_request(value: str) -> None:
    result = CliRunner().invoke(
        app,
        [
            "budgets",
            "set",
            "net_sales",
            "--grain",
            "month",
            "--from",
            "2027-01",
            "--values",
            value,
            "--json",
        ],
    )
    assert result.exit_code == 2, result.output
    refusal = json.loads(result.output)["refusals"][0]
    assert refusal["code"] == "usage"
    assert refusal["field"] == "value"


@pytest.mark.parametrize(
    "code",
    [
        "records.period_closed",
        "records.period_closed_has_target",
        "records.split_and_total",
        "records.split_conflict",
        "actions.batch_size",
        "actions.batch_duplicate",
    ],
)
def test_api_refusal_retains_item_and_measured_fields(budget_api, code) -> None:
    refusal = {
        "code": code,
        "message": "Budget refused",
        "field": "items[1].attach_from",
        "value": "2027-02-01",
        "rule": "open periods only",
        "suggestion": "Use a reviewed pull request.",
    }
    with budget_api(
        {
            "error": refusal["code"],
            **{key: value for key, value in refusal.items() if key != "code"},
        },
        status=409,
    ) as (origin, _):
        result = CliRunner().invoke(
            app,
            [
                "budgets",
                "set",
                "net_sales",
                "--grain",
                "month",
                "--from",
                "2027-01",
                "--values",
                "120",
                "--url",
                origin,
                "--json",
            ],
        )
    assert result.exit_code == 1, result.output
    actual = json.loads(result.output)["refusals"][0]
    assert {
        key: actual[key] for key in ("code", "field", "value", "rule", "suggestion")
    } == {key: refusal[key] for key in ("code", "field", "value", "rule", "suggestion")}


def test_list_live_budgets_names_total_and_split(budget_api) -> None:
    from urllib.parse import parse_qs, urlparse

    base = {
        "id": "record-0",
        "key": None,
        "fields": {"value": "12345678901234567890.1250"},
        "author": "person",
        "author_name": "Sam Reyes",
        "version": 2,
        "hidden": False,
        "metric": "net_sales",
        "from": "2027-01-01",
        "to": "2027-01-31",
        "attach_grain": "month",
        "narrow": {},
        "created_at": "2026-11-30T10:00:00.000Z",
        "updated_at": "2026-11-30T10:00:00.000Z",
    }
    with budget_api(
        {
            "records": [
                base,
                {
                    **base,
                    "id": "record-1",
                    "from": "2027-02-01",
                    "to": "2027-02-28",
                    "narrow": {"country": "DK"},
                },
            ]
        }
    ) as (origin, requests):
        result = CliRunner().invoke(
            app,
            [
                "budgets",
                "list",
                "net_sales",
                "--year",
                "2027",
                "--url",
                origin,
                "--json",
            ],
        )
    assert result.exit_code == 0, result.output
    document = json.loads(result.output)
    assert document["has_total"] is True and document["by"] == ["country"]
    assert [
        (item["period"], item["by"], item["split_value"], item["value"])
        for item in document["budgets"]
    ] == [
        ("2027-01", None, None, "12345678901234567890.1250"),
        ("2027-02", "country", "DK", "12345678901234567890.1250"),
    ]
    assert parse_qs(urlparse(requests[0][1]).query) == {
        "metric": ["net_sales"],
        "from": ["2027-01-01"],
        "to": ["2027-12-31"],
        # Without it the API leaves out every split record.
        "include_narrower": ["true"],
    }


def test_budget_diff_escapes_terminal_controls() -> None:
    text = budgets.budget_diff(
        {
            "changes": [
                {
                    "period": "2027-01",
                    "narrow": {"country": "DK\x1b[31m\nforged"},
                    "old": None,
                    "new": "12.00",
                    "change": "new",
                }
            ]
        }
    )
    assert "\x1b" not in text and "\n" not in text
    assert r"DK\u001b[31m\nforged" in text
    assert "none -> 12.00 (new)" in text


def test_csv_trimmed_duplicate_headers_are_refused_before_request(
    tmp_path: Path,
) -> None:
    path = tmp_path / "budget.csv"
    path.write_text("period, DK,DK \n2027-01,100,200\n")
    result = CliRunner().invoke(
        app,
        [
            "budgets",
            "set",
            "net_sales",
            "--by",
            "country",
            "--file",
            str(path),
            "--json",
        ],
    )
    assert result.exit_code == 2, result.output
    assert json.loads(result.output)["refusals"][0]["code"] == "usage"


@pytest.mark.parametrize(
    ("contents", "field"),
    [
        ("period,DK,dk\n2027-01,100,200\n", "file.column[3]"),
        ("period,DK,\uff24\uff2b\n2027-01,100,200\n", "file.column[3]"),
        (
            "period,country,value\n2027-01,DK,100\n2027-01,dk,200\n",
            "file.row[3].country",
        ),
        (
            "period,country,value\n2027-01,DK,100\n2027-01,\uff24\uff2b,200\n",
            "file.row[3].country",
        ),
        ("period,D\x01K\n2027-01,100\n", "file.column[2]"),
        ("period,DK\u200b\n2027-01,100\n", "file.column[2]"),
        ("period,country,value\n2027-01,D\x01K,100\n", "file.row[2].country"),
        ("period,country,value\n2027-01,DK\u200b,100\n", "file.row[2].country"),
        ("period,country,value\n2027-01,DK\t,100\n", "file.row[2].country"),
    ],
)
def test_csv_ambiguous_or_control_split_values_are_usage_errors_before_request(
    tmp_path: Path, contents: str, field: str, budget_api
) -> None:
    path = tmp_path / "budget.csv"
    path.write_text(contents)
    with budget_api() as (origin, requests):
        result = CliRunner().invoke(
            app,
            [
                "budgets",
                "set",
                "net_sales",
                "--by",
                "country",
                "--file",
                str(path),
                "--url",
                origin,
                "--json",
            ],
        )
    assert result.exit_code == 2, result.output
    [refusal] = json.loads(result.output)["refusals"]
    assert refusal["code"] == "usage"
    assert refusal["field"] == field
    assert "column" in refusal["field"] or "row" in refusal["field"]
    assert requests == []


def test_csv_long_split_can_repeat_in_another_period(
    tmp_path: Path, budget_api
) -> None:
    path = tmp_path / "budget.csv"
    path.write_text("period,country,value\n2027-01,DK,100\n2027-02,DK,200\n")
    with budget_api() as (origin, requests):
        result = CliRunner().invoke(
            app,
            [
                "budgets",
                "set",
                "net_sales",
                "--by",
                "country",
                "--file",
                str(path),
                "--url",
                origin,
                "--json",
            ],
        )
    assert result.exit_code == 0, result.output
    assert len(requests[0][2]["items"]) == 2


def test_set_days_names_consecutive_days_and_asks_to_replace_the_month(
    budget_api,
) -> None:
    change = {
        "id": "record-0",
        "version": 1,
        "attach_metric": "net_sales",
        "attach_grain": "day",
        "attach_from": "2027-06-30",
        "attach_to": "2027-06-30",
        "narrow": {},
        "old": None,
        "new": "30000",
        "change": "new",
    }
    response = {
        "status": "dry_run",
        "record": None,
        "changes": [change],
        "counts": {"new": 1, "changed": 0, "unchanged": 0, "total": 1},
        "replaced": [
            {
                "id": "month-0",
                "attach_metric": "net_sales",
                "attach_grain": "month",
                "attach_from": "2027-06-01",
                "attach_to": "2027-06-30",
                "narrow": {},
                "value": "900000",
            }
        ],
    }
    with budget_api(response) as (origin, requests):
        result = CliRunner().invoke(
            app,
            [
                *("budgets", "set", "net_sales", "--grain", "day"),
                *("--from", "2027-06-30", "--values", "30000,31000"),
                *("--replace", "--dry-run", "--url", origin),
            ],
        )
    assert result.exit_code == 0, result.output
    payload = requests[0][2]
    assert payload["replace"] is True
    assert [
        (item["attach_grain"], item["attach_from"], item["attach_to"])
        for item in payload["items"]
    ] == [
        ("day", "2027-06-30", "2027-06-30"),
        ("day", "2027-07-01", "2027-07-01"),
    ]
    assert "2027-06-30" in result.output
    assert "2027-06: 900000, the month budget these replace" in result.output


def test_a_write_that_replaces_nothing_does_not_ask_to(budget_api) -> None:
    with budget_api() as (origin, requests):
        result = CliRunner().invoke(
            app,
            [
                *("budgets", "set", "net_sales", "--grain", "month"),
                *("--from", "2027-06", "--values", "900000", "--url", origin),
            ],
        )
    assert result.exit_code == 0, result.output
    assert "replace" not in requests[0][2]


def test_backfill_is_sent_only_when_asked_and_shows_the_periods_the_api_marks(
    budget_api,
) -> None:
    arguments = [
        *("budgets", "set", "net_sales", "--grain", "month"),
        *("--from", "2020-01", "--values", "100,200"),
    ]
    with budget_api() as (origin, requests):
        asked = CliRunner().invoke(
            app, [*arguments, "--backfill", "--dry-run", "--url", origin, "--json"]
        )
        plain = CliRunner().invoke(app, [*arguments, "--url", origin])
    assert asked.exit_code == 0, asked.output
    assert plain.exit_code == 0, plain.output
    assert requests[0][2]["backfill"] is True
    assert "backfill" not in requests[1][2]
    document = json.loads(asked.output)
    assert [change["backfill"] for change in document["changes"]] == [True, True]


def test_backfill_leaves_a_period_the_api_did_not_mark_unmarked(budget_api) -> None:
    with budget_api() as (origin, _):
        result = CliRunner().invoke(
            app,
            [
                *("budgets", "set", "net_sales", "--grain", "month"),
                *("--from", "2999-01", "--values", "100", "--backfill"),
                *("--dry-run", "--url", origin, "--json"),
            ],
        )
    assert result.exit_code == 0, result.output
    assert "backfill" not in json.loads(result.output)["changes"][0]


def test_a_day_that_does_not_exist_is_usage_before_request(budget_api) -> None:
    with budget_api() as (origin, requests):
        result = CliRunner().invoke(
            app,
            [
                *("budgets", "set", "net_sales", "--grain", "day"),
                *("--from", "2027-02-29", "--values", "1", "--url", origin, "--json"),
            ],
        )
    assert result.exit_code == 2, result.output
    assert requests == []


def test_owners_leaves_out_a_role_the_action_is_closed_to(shop: Path) -> None:
    path = shop / "actions/set_budget.yml"
    path.write_text(path.read_text().replace("owners: true", "owners: false"))
    result = CliRunner().invoke(
        app, ["budgets", "owners", "total_net_sales_excl_vat", "--json"]
    )
    assert result.exit_code == 0, result.output
    document = json.loads(result.output)
    assert document["roles"] == ["admin"]
    assert document["closed_roles"] == ["finance_budget_owner"]
    assert [o["email"] for o in document["owners"]] == ["boss@example.com"]


def test_owners_says_so_when_no_action_sets_the_target(shop: Path) -> None:
    path = shop / "actions/set_budget.yml"
    arguments = ["budgets", "owners", "total_net_sales_excl_vat"]
    # An action that writes another type sets no target.
    path.write_text(path.read_text().replace("records: budget", "records: annotation"))
    for _ in range(2):
        result = CliRunner().invoke(app, arguments)
        assert result.exit_code == 0, result.output
        assert "total_net_sales_excl_vat: no one can set it" in result.output
        path.unlink(missing_ok=True)
