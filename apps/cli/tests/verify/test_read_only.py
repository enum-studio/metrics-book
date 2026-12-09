import hashlib
import json
from pathlib import Path

import pytest
from typer.testing import CliRunner
from verify_support import ORIGIN, SHA, Api

from metrics_book.cli import app

JAN = ("2026-01-01", "123.45")
SECRET_NUMBER = "123.45"
STACK_YML = """format: 2
name: verify_review_test
core: 0.1.0
warehouse:
  type: duckdb
  settings: {}
secrets:
  provider: env
schedules: []
search:
  provider: openai
  model: text-embedding-3-large
checks:
  off: []
"""


def invoke(*arguments: str) -> tuple[int, dict[str, object]]:
    result = CliRunner().invoke(app, [*arguments, "--url", ORIGIN, "--json"])
    return result.exit_code, json.loads(result.stdout)


def capture_to(path: Path, api: Api) -> None:
    api.git_sha = "b" * 40
    code, document = invoke("verify-baseline", "--out", str(path))
    assert code == 0, document
    api.git_sha = SHA


def refusal_codes(document: dict[str, object]) -> list[str]:
    refusals = document["refusals"]
    assert isinstance(refusals, list)
    return [r["code"] for r in refusals]


def test_commands_only_get_and_print_no_business_number(
    tmp_path: Path, api: Api
) -> None:
    api.add("sales", JAN)
    api.diff = (404, "not_found")
    baseline = tmp_path / "numbers.json"
    api.git_sha = "b" * 40
    code, taken = invoke("verify-baseline", "--out", str(baseline))
    api.git_sha = SHA
    assert code == 0, taken
    assert taken["metrics"] == {"sales": 1}
    (tmp_path / "pr.md").write_text("## expected_changes\nnone")
    code, verified = invoke(
        "verify",
        "--sha",
        SHA,
        "--baseline",
        str(baseline),
        "--pr-body",
        str(tmp_path / "pr.md"),
    )
    assert code == 0, verified
    assert api.paths
    assert SECRET_NUMBER not in json.dumps(taken) + json.dumps(verified)
    assert verified["compared"] == {"metrics": 1, "metrics_total": 1, "points": 1}
    assert baseline.read_text().count(SECRET_NUMBER) == 1


@pytest.mark.parametrize(
    ("make_project", "reason"),
    [
        (False, "no stack.yml"),
        (True, "no sync declarations"),
    ],
)
def test_verify_reads_server_review_with_or_without_a_local_project(
    tmp_path: Path,
    api: Api,
    monkeypatch: pytest.MonkeyPatch,
    make_project: bool,
    reason: str,
) -> None:
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("PROJECT_ROOT", raising=False)
    if make_project:
        (tmp_path / "stack.yml").write_text(STACK_YML)
    api.add("sales", JAN)
    capture_to(tmp_path / "baseline.json", api)
    (tmp_path / "pr.md").write_text("## expected_changes\nnone\n")
    code, document = invoke(
        "verify",
        "--sha",
        SHA,
        "--baseline",
        str(tmp_path / "baseline.json"),
        "--pr-body",
        str(tmp_path / "pr.md"),
    )
    assert code == 0, document
    assert document["review"] == api.review_report
    assert any(path.endswith("/verify/review") for path in api.paths)


def test_verify_reports_skipped_review_in_text_output(
    tmp_path: Path,
    api: Api,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("PROJECT_ROOT", raising=False)
    (tmp_path / "stack.yml").write_text(STACK_YML)
    api.add("sales", JAN)
    capture_to(tmp_path / "baseline.json", api)
    body = tmp_path / "pr.md"
    body.write_text("## expected_changes\nnone\n")
    result = CliRunner().invoke(
        app,
        [
            "verify",
            "--sha",
            SHA,
            "--baseline",
            str(tmp_path / "baseline.json"),
            "--pr-body",
            str(body),
            "--url",
            ORIGIN,
        ],
    )
    assert result.exit_code == 0, result.output
    assert "Not compared: review: no sync declarations" in result.output


def test_verify_refuses_unverified_review_for_a_project_with_syncs(
    tmp_path: Path, api: Api, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("PROJECT_ROOT", raising=False)
    (tmp_path / "stack.yml").write_text(STACK_YML)
    (tmp_path / "secrets.yml").write_text("\n")
    (tmp_path / "syncs.yml").write_text(
        """version: 1
syncs:
  - name: export_orders
    owner: "@owner"
    principal: export_orders
    model: model.marts.orders
    columns: {order_id: order_id}
    primary_key: [order_id]
    destination:
      adapter: http_upsert
      origin: https://example.test
      secret_names: [DESTINATION__TOKEN]
    trigger: manual
"""
    )
    api.add("sales", JAN)
    api.review_report = {
        "enabled": True,
        "verified": False,
        "git_sha": SHA,
        "code": "sync.review_unverified",
    }
    capture_to(tmp_path / "baseline.json", api)
    (tmp_path / "pr.md").write_text("## expected_changes\nnone\n")
    code, document = invoke(
        "verify",
        "--sha",
        SHA,
        "--baseline",
        str(tmp_path / "baseline.json"),
        "--pr-body",
        str(tmp_path / "pr.md"),
    )
    assert code == 1, document
    assert document["refusals"] == [
        {
            "code": "sync.review_unverified",
            "field": "deployment_review",
            "value": "unverified",
            "rule": (
                "Enabled syncs require current protected data-owner review "
                "for the deployed SHA."
            ),
            "suggestion": (
                "Ask a project administrator to establish protected ownership "
                "and expose GitHub Administration, contents and pull-request "
                "reads to the API verifier."
            ),
        }
    ]
    assert document["compared"] == {"metrics": 1, "metrics_total": 1, "points": 1}
    assert {check["code"] for check in document["checks"]} >= {
        "verify.sha_mismatch",
        "verify.doctor",
        "sync.review_unverified",
    }
    assert any(path.endswith("/verify/review") for path in api.paths)


def test_the_result_names_the_sha_and_the_digest_of_the_pull_request_body(
    tmp_path: Path, api: Api
) -> None:
    api.add("sales", JAN)
    capture_to(tmp_path / "baseline.json", api)
    body = tmp_path / "pr.md"
    body.write_text("## expected_changes\nnone\n")
    _, document = invoke(
        "verify",
        "--sha",
        SHA,
        "--baseline",
        str(tmp_path / "baseline.json"),
        "--pr-body",
        str(body),
    )
    assert document["sha"] == SHA
    assert document["pr_body_sha256"] == hashlib.sha256(body.read_bytes()).hexdigest()


def test_dry_run_writes_nothing_and_shows_names_and_counts_only(
    tmp_path: Path, api: Api
) -> None:
    api.add("sales", JAN, ("2026-02-01", "9.87"))
    target = tmp_path / "baseline.json"
    code, document = invoke("verify-baseline", "--out", str(target), "--dry-run")
    assert code == 0, document
    assert not target.exists()
    assert document["metrics"] == {"sales": 2}
    assert document["changed"] == []
    assert "diff" not in document
    assert SECRET_NUMBER not in json.dumps(document)
    assert "9.87" not in json.dumps(document)


def test_dry_run_refuses_what_the_real_run_would(tmp_path: Path, api: Api) -> None:
    api.add("sales", JAN)
    api.refuse_values["sales"] = [(403, None)]
    code, document = invoke(
        "verify-baseline", "--out", str(tmp_path / "b.json"), "--dry-run"
    )
    assert code == 1
    assert refusal_codes(document) == ["verify.baseline_unreadable"]


def test_a_baseline_with_an_unanswered_metric_is_refused_and_not_written(
    tmp_path: Path, api: Api
) -> None:
    api.add("sales", JAN)
    api.add("limited", JAN)
    api.refuse_values["limited"] = [(403, None)]
    code, document = invoke("verify-baseline", "--out", str(tmp_path / "b.json"))
    assert code == 1
    assert refusal_codes(document) == ["verify.baseline_unreadable"]
    assert not (tmp_path / "b.json").exists()


def test_the_default_path_is_the_ignored_state_folder(
    tmp_path: Path, api: Api, monkeypatch: pytest.MonkeyPatch
) -> None:
    api.add("sales", JAN)
    monkeypatch.chdir(tmp_path)
    code, document = invoke("verify-baseline")
    assert code == 0, document
    path = tmp_path / ".metrics_book/state/verify_baseline.json"
    assert document["changed"] == [".metrics_book/state/verify_baseline.json"]
    assert path.stat().st_mode & 0o777 == 0o600
    assert path.parent.stat().st_mode & 0o777 == 0o700
    code, again = invoke("verify-baseline")
    assert code == 1 and refusal_codes(again) == ["verify.baseline_unreadable"]


def test_without_an_api_key_nothing_is_requested(
    api: Api, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.delenv("MB_API_KEY")
    for arguments in (
        ["verify-baseline", "--out", str(tmp_path / "b.json")],
        ["verify", "--sha", SHA, "--first-deploy"],
    ):
        code, document = invoke(*arguments)
        assert code == 1
        assert refusal_codes(document) == ["auth.config"]
    assert api.paths == []


@pytest.mark.parametrize(
    "roles,allowed",
    [
        (["ops_reader", "viewer"], True),
        (["viewer", "finance_viewer"], True),
        (["ops_reader", "admin"], False),
        (["viewer", "report_writer"], False),
        (["monitoring"], False),
    ],
)
def test_a_key_that_may_write_is_refused_before_any_read(
    tmp_path: Path, api: Api, roles: list[str], allowed: bool
) -> None:
    api.add("sales", JAN)
    api.diff = (409, "ops_no_evidence")
    api.roles = roles
    code, document = invoke("verify", "--sha", SHA, "--first-deploy")
    assert (code == 0) is allowed, document
    if not allowed:
        assert refusal_codes(document) == ["remote.forbidden"]
        assert api.paths == ["/api/v1/ops/whoami"]
        code, document = invoke("verify-baseline", "--out", str(tmp_path / "b.json"))
        assert refusal_codes(document) == ["remote.forbidden"]


def test_a_baseline_from_other_access_is_refused(tmp_path: Path, api: Api) -> None:
    api.add("sales", JAN)
    api.roles = ["ops_reader", "viewer"]
    capture_to(tmp_path / "baseline.json", api)
    api.roles = ["ops_reader", "viewer", "finance_viewer"]
    (tmp_path / "pr.md").write_text("## expected_changes\nnone")
    code, document = invoke(
        "verify",
        "--sha",
        SHA,
        "--baseline",
        str(tmp_path / "baseline.json"),
        "--pr-body",
        str(tmp_path / "pr.md"),
    )
    assert code == 1
    refusals = document["refusals"]
    assert isinstance(refusals, list)
    assert [(r["code"], r["field"]) for r in refusals] == [
        ("verify.baseline_unreadable", "principal")
    ]


def test_a_baseline_from_another_origin_is_refused(tmp_path: Path, api: Api) -> None:
    api.add("sales", JAN)
    capture_to(tmp_path / "baseline.json", api)
    document = json.loads((tmp_path / "baseline.json").read_text())
    document["origin"] = "https://other.example.com"
    (tmp_path / "other.json").write_text(json.dumps(document))
    (tmp_path / "other.json").chmod(0o600)
    (tmp_path / "pr.md").write_text("## expected_changes\nnone")
    code, answer = invoke(
        "verify",
        "--sha",
        SHA,
        "--baseline",
        str(tmp_path / "other.json"),
        "--pr-body",
        str(tmp_path / "pr.md"),
    )
    assert code == 1
    assert refusal_codes(answer) == ["verify.baseline_unreadable"]


@pytest.mark.parametrize(
    "body", ["none", "## expected_changes\nsome prose", "## expected_changes\n- a"]
)
def test_an_unreadable_pull_request_body_is_refused(
    tmp_path: Path, api: Api, body: str
) -> None:
    api.add("sales", JAN)
    capture_to(tmp_path / "baseline.json", api)
    (tmp_path / "pr.md").write_text(body)
    code, document = invoke(
        "verify",
        "--sha",
        SHA,
        "--baseline",
        str(tmp_path / "baseline.json"),
        "--pr-body",
        str(tmp_path / "pr.md"),
    )
    assert code == 1
    assert refusal_codes(document) == ["verify.pr_body_unreadable"]


def test_a_style_hidden_change_list_is_refused_through_the_cli(
    tmp_path: Path, api: Api
) -> None:
    api.add("net_sales", JAN)
    baseline = tmp_path / "baseline.json"
    capture_to(baseline, api)
    api.add("net_sales", (JAN[0], "777"))
    body = tmp_path / "pr.md"
    # This body was accepted while its change list was inside an unclosed style.
    body.write_text(
        "<style>\ufeff<style>\n- gross: real\n[x]: y\x1c</pre>\n"
        "## expected_changes\f\n<!-- x -->- net_sales: forged\r\n"
    )
    code, document = invoke(
        "verify",
        "--sha",
        SHA,
        "--baseline",
        str(baseline),
        "--pr-body",
        str(body),
    )
    assert code == 1, document
    assert refusal_codes(document) == ["verify.pr_body_unreadable"]
    refusal = document["refusals"][0]
    assert "Raw HTML before or inside" in refusal["rule"]
    assert "cannot be read reliably" in refusal["rule"]
    assert "without a byte order mark" in refusal["suggestion"]
    assert "plain - metric_name: reason lines" in refusal["suggestion"]


@pytest.mark.parametrize(
    "text",
    [
        "\ufeff## expected_changes\nnone\n",
        '<img src="example.png">\n\n## expected_changes\nnone\n',
    ],
    ids=["byte-order-mark", "raw-html"],
)
def test_the_unreadable_body_suggestion_produces_a_body_that_passes(
    tmp_path: Path, api: Api, text: str
) -> None:
    api.add("sales", JAN)
    baseline = tmp_path / "baseline.json"
    capture_to(baseline, api)
    body = tmp_path / "pr.md"
    body.write_text(text)
    arguments = (
        "verify",
        "--sha",
        SHA,
        "--baseline",
        str(baseline),
        "--pr-body",
        str(body),
    )
    code, document = invoke(*arguments)
    assert code == 1
    assert refusal_codes(document) == ["verify.pr_body_unreadable"]
    assert document["refusals"][0]["suggestion"] == (
        "Save a readable regular UTF-8 file without a byte order mark, using only "
        "## expected_changes followed by a newline and none or plain "
        "- metric_name: reason lines."
    )
    body.write_text("## expected_changes\nnone\n", encoding="utf-8")
    code, corrected = invoke(*arguments)
    assert code == 0, corrected


@pytest.mark.parametrize("json_output", [True, False], ids=["json", "human"])
def test_a_pass_reports_one_of_five_hundred_baseline_metrics_compared(
    tmp_path: Path, api: Api, json_output: bool
) -> None:
    api.add("sales", JAN)
    names = [f"short_{index:03d}" for index in range(499)]
    for name in names:
        api.add(name, partial=(JAN[0],), periods=["7d"])
    baseline = tmp_path / "baseline.json"
    capture_to(baseline, api)
    for name in names:
        api.add(name, partial=("2026-02-01",), periods=["7d"])
    body = tmp_path / "pr.md"
    body.write_text("## expected_changes\nnone\n")
    result = CliRunner().invoke(
        app,
        [
            "verify",
            "--sha",
            SHA,
            "--url",
            ORIGIN,
            "--baseline",
            str(baseline),
            "--pr-body",
            str(body),
            *(["--json"] if json_output else []),
        ],
    )
    assert result.exit_code == 0, result.output
    reason = "No complete closed month in the baseline."
    if json_output:
        document = json.loads(result.stdout)
        assert document["compared"] == {"metrics": 1, "metrics_total": 500, "points": 1}
        assert document["not_compared"] == dict.fromkeys(names, reason)
    else:
        assert (
            "Deployment checks passed. Compared 1 of 500 metrics, 1 point. "
            in result.stdout
        )
        assert [
            line
            for line in result.stdout.splitlines()
            if line.startswith("Not compared:")
        ] == [
            *(f"Not compared: {name}: {reason}" for name in names),
            "Not compared: review: no sync declarations",
        ]


@pytest.mark.parametrize(
    "options", [[], ["--first-deploy", "--baseline", "b"], ["--baseline", "b"]]
)
def test_verify_requires_one_complete_form(options: list[str]) -> None:
    result = CliRunner().invoke(app, ["verify", "--sha", SHA, *options, "--json"])
    assert result.exit_code == 2
    assert json.loads(result.stdout)["refusals"][0]["code"] == "usage"


def test_an_empty_period_list_is_a_json_refusal(tmp_path: Path, api: Api) -> None:
    api.add("sales", JAN, periods=[])
    code, document = invoke("verify-baseline", "--out", str(tmp_path / "baseline"))
    assert code == 1
    assert refusal_codes(document) == ["verify.baseline_unreadable"]


def test_the_json_help_serializes_the_private_default_path() -> None:
    result = CliRunner().invoke(app, ["--help", "--json"])
    assert result.exit_code == 0, result.exception
    commands = json.loads(result.stdout)["commands"]
    baseline = next(
        command for command in commands if command["name"] == "verify-baseline"
    )
    out = next(option for option in baseline["options"] if "--out" in option["names"])
    assert out["default"] == ".metrics_book/state/verify_baseline.json"
