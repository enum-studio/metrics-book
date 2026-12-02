import json
import os
import subprocess
import sys
from dataclasses import asdict, replace
from datetime import UTC, datetime
from pathlib import Path

import pytest
from test_checks import codes, run
from test_read_only import invoke
from verify_support import ORIGIN, READER, SHA, Api, Clock

from metrics_book.output.refusal import RefusalError
from metrics_book.remote.contracts import WireReply
from metrics_book.verify import readonly_client
from metrics_book.verify.baseline import (
    Baseline,
    capture,
    check_destination,
    read,
    write,
)
from metrics_book.verify.checks import same
from metrics_book.verify.pr_body import expected_changes

OLD_SHA = "b" * 40
MONTHS = [(f"2026-{month:02d}-01", "100") for month in range(1, 13)]


def before_deploy(api: Api) -> Baseline:
    api.git_sha = OLD_SHA
    before = capture(api.client(), READER)
    api.git_sha = SHA
    return before


@pytest.mark.parametrize("separator", ["\u2028", "\f", "\x85"])
def test_markdown_and_source_lines_agree(separator: str) -> None:
    body = (
        f"A{separator}B{separator}- net_sales: forged\n"
        "## expected_changes\nnone\n## next\nother\n"
    )
    assert expected_changes(body) == frozenset()
    assert expected_changes(
        f"## expected_changes\n- orders: note{separator}- net_sales: forged\n"
    ) == frozenset({"orders"})


@pytest.mark.parametrize("prefix", ["> ", "- "])
def test_nested_headings_cannot_authorize_a_change(prefix: str) -> None:
    body = prefix + "## expected_changes\n\n## expected_changes\nnone\n"
    assert expected_changes(body) == frozenset()


def test_an_h1_ends_the_change_section() -> None:
    assert (
        expected_changes("## expected_changes\nnone\n# Other\n- sales: unrelated\n")
        == frozenset()
    )


def test_capture_records_the_deployment_sha_and_chosen_period(api: Api) -> None:
    api.add("sales", MONTHS[0], periods=["3m", "6m"])
    before = before_deploy(api)
    assert before.git_sha == OLD_SHA
    assert before.metrics["sales"].period == "6m"


@pytest.mark.parametrize("remaining", [1, 0])
def test_a_shortened_window_cannot_silently_drop_a_metric(
    api: Api, remaining: int
) -> None:
    api.add("sales", *MONTHS)
    api.add("orders", MONTHS[0])
    before = before_deploy(api)
    api.add(
        "sales",
        *(MONTHS[-remaining:] if remaining else [("2027-06-01", "1")]),
        periods=["1m"],
    )
    failed = run(api, before)
    assert not failed.ok
    assert any(
        code == "verify.number_moved" and field.startswith("sales")
        for code, field in codes(failed)
    )
    assert run(api, before, frozenset({"sales"})).ok


def test_only_elapsed_calendar_months_can_drop(api: Api) -> None:
    api.add("sales", *MONTHS[:3])
    before = before_deploy(api)
    now = datetime.now(UTC)
    previous = now.replace(
        year=now.year - (now.month == 1), month=(now.month - 2) % 12 + 1, day=1
    )
    before = replace(before, captured_at=previous.isoformat())
    api.add("sales", *MONTHS[1:3])
    assert run(api, before).ok
    api.add("sales", MONTHS[2])
    assert not run(api, before).ok


def test_a_baseline_at_the_target_sha_is_refused_as_json(
    api: Api, tmp_path: Path
) -> None:
    api.add("sales", MONTHS[0])
    path = tmp_path / "baseline.json"
    assert invoke("verify-baseline", "--out", str(path))[0] == 0
    pr = tmp_path / "pr.md"
    pr.write_text("## expected_changes\nnone\n")
    code, doc = invoke(
        "verify", "--sha", SHA, "--baseline", str(path), "--pr-body", str(pr)
    )
    assert code == 1
    refusal = doc["refusals"][0]
    assert (refusal["code"], refusal["field"]) == (
        "verify.baseline_unreadable",
        "git_sha",
    )
    assert SHA in refusal["value"] and "before merging" in refusal["suggestion"]


def test_a_measured_container_failure_cannot_be_hidden(api: Api) -> None:
    api.diff = (409, "ops_no_evidence")
    api.failing_doctor = {"containers", "crash_dumps", "deployment", "first_job"}
    failed = run(api, None, without_host_inventory=True)
    assert sorted(codes(failed)) == [
        *(
            ("verify.doctor", name)
            for name in ("containers", "deployment", "first_job")
        ),
        ("verify.host_crash_dumps", "crash_dumps"),
    ]


@pytest.mark.parametrize("number", ["1e999999999", "-1e999999999", "sNaN"])
def test_extreme_exponents_refuse_without_crashing(
    api: Api, tmp_path: Path, number: str
) -> None:
    assert not same(number, number)
    api.add("sales", ("2026-01-01", number))
    code, doc = invoke("verify-baseline", "--out", str(tmp_path / "baseline"))
    assert code == 1 and doc["refusals"][0]["code"] == "verify.baseline_unreadable"


def test_unanswered_metrics_keep_error_codes_without_values(api: Api) -> None:
    api.add("sales", MONTHS[0])
    api.refuse_values["sales"] = [(400, None)]
    before = capture(api.client(), READER)
    assert "invalid_query" in before.unanswered_reasons["sales"]
    assert "100" not in json.dumps(before.unanswered_reasons)


@pytest.mark.parametrize(
    "path", ["/api/v1/ops/whoami", "/api/v1/ops/doctor", "/api/v1/catalog/tree"]
)
def test_metadata_reads_retry_the_api_wait(
    api: Api, clock: Clock, monkeypatch: pytest.MonkeyPatch, path: str
) -> None:
    api.add("sales", MONTHS[0])
    original = api.reply
    refused = False

    def reply(route: str, parameters: dict[str, str]):
        nonlocal refused
        if route == path and not refused:
            refused = True
            api.paths.append(route)
            return WireReply(429, {"error": "rate_limited"}, None, "31")
        return original(route, parameters)

    monkeypatch.setattr(api, "reply", reply)
    client, principal = readonly_client(ORIGIN)
    assert capture(client, principal).metrics
    assert 31 in clock.sleeps
    assert api.paths.count(path) >= 2


def test_taken_destination_refuses_before_business_reads(
    api: Api, tmp_path: Path
) -> None:
    path = tmp_path / "baseline"
    path.write_text("private")
    code, _ = invoke("verify-baseline", "--out", str(path))
    assert code == 1
    assert not any(route.endswith(("/doctor", "/catalog/tree")) for route in api.paths)


def test_git_oserror_cannot_authorize_a_destination(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / ".git").mkdir()
    monkeypatch.setenv("PATH", str(tmp_path))

    with pytest.raises(RefusalError) as caught:
        check_destination(tmp_path / "baseline")
    assert caught.value.refusals[0].code == "verify.baseline_unreadable"


def test_a_fifo_baseline_refuses_without_waiting_for_a_writer(tmp_path: Path) -> None:
    fifo = tmp_path / "fifo"
    os.mkfifo(fifo, 0o600)
    code = """
import json,sys
from pathlib import Path
from metrics_book.verify.baseline import read
from metrics_book.output.refusal import RefusalError
try:
    read(Path(sys.argv[1]))
except RefusalError as error:
    print(json.dumps({'code': error.refusals[0].code}))
"""
    done = subprocess.run(
        [sys.executable, "-c", code, str(fifo)],
        check=False,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert json.loads(done.stdout) == {"code": "verify.baseline_unreadable"}


def test_the_selected_period_survives_a_private_roundtrip(
    api: Api, tmp_path: Path
) -> None:

    api.add("sales", MONTHS[0], periods=["6m"])
    before = before_deploy(api)
    write(before, tmp_path / "baseline")
    assert read(tmp_path / "baseline").metrics["sales"].period == "6m"


def test_huge_fresh_values_and_saved_values_are_json_refusals(
    api: Api, tmp_path: Path
) -> None:

    api.add("sales", MONTHS[0])
    before = before_deploy(api)
    path = tmp_path / "baseline"
    write(before, path)
    pr = tmp_path / "pr.md"
    pr.write_text("## expected_changes\nnone\n")
    api.add("sales", (MONTHS[0][0], "1e999999999"))
    code, doc = invoke(
        "verify", "--sha", SHA, "--baseline", str(path), "--pr-body", str(pr)
    )
    assert code == 1 and doc["refusals"][0]["code"] == "verify.metric_unanswered"
    data = json.loads(path.read_text())
    data["metrics"]["sales"]["points"][0]["value"] = "1e999999999"
    path.write_text(json.dumps(data))
    code, doc = invoke(
        "verify", "--sha", SHA, "--baseline", str(path), "--pr-body", str(pr)
    )
    assert code == 1 and doc["refusals"][0]["code"] == "verify.baseline_unreadable"


def test_a_failed_no_evidence_budget_is_refused_by_the_wire_contract(api: Api) -> None:

    api.diff = (409, "ops_no_evidence")
    api.budgets = [
        {
            "code": "disk",
            "field": "disk",
            "value": None,
            "passed": False,
            "evidence": "no_evidence",
            "rule": "not measured",
            "suggestion": "measure",
        }
    ]
    with pytest.raises(RefusalError) as caught:
        run(api, None)
    assert caught.value.refusals[0].code == "remote.protocol"


@pytest.mark.parametrize("newline", ["\r", "\r\n", "\n"])
def test_markdown_normalizes_only_real_newlines(newline: str) -> None:
    body = newline.join(
        ["prefix", "## expected_changes", "- sales: corrected", "# End", "none"]
    )
    assert expected_changes(body) == frozenset({"sales"})


def test_a_changed_period_requires_a_declaration_even_with_overlap(api: Api) -> None:
    api.add("sales", *MONTHS[:2])
    before = before_deploy(api)
    api.add("sales", *MONTHS[:2], periods=["6m"])
    assert codes(run(api, before)) == [("verify.number_moved", "sales")]
    assert run(api, before, frozenset({"sales"})).ok


def test_a_compared_metric_cannot_age_out_without_a_declaration(api: Api) -> None:
    api.add("sales", MONTHS[0])
    api.add("orders", MONTHS[0])
    before = before_deploy(api)
    now = datetime.now(UTC)
    before = replace(
        before,
        captured_at=now.replace(
            year=now.year - (now.month == 1), month=(now.month - 2) % 12 + 1, day=1
        ).isoformat(),
    )
    api.add("sales", ("2026-02-01", "5"))
    failed = run(api, before)
    assert codes(failed) == [("verify.number_moved", "sales")]
    assert run(api, before, frozenset({"sales"})).ok


def test_a_private_baseline_still_refuses_more_than_five_hundred_metrics(
    api: Api, tmp_path: Path
) -> None:

    api.add("sales", MONTHS[0])
    data = asdict(before_deploy(api))
    metric = data["metrics"]["sales"]
    data["metrics"] = {f"metric_{i}": metric for i in range(501)}
    path = tmp_path / "baseline"
    path.write_text(json.dumps(data))
    path.chmod(0o600)
    with pytest.raises(RefusalError) as caught:
        read(path)
    assert caught.value.refusals[0].field == "--baseline"


def test_a_fifo_containing_valid_json_is_still_not_a_baseline(
    api: Api, tmp_path: Path
) -> None:

    api.add("sales", MONTHS[0])
    body = json.dumps(asdict(before_deploy(api))).encode()
    fifo = tmp_path / "fifo"
    os.mkfifo(fifo, 0o600)
    reader = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)
    try:
        writer = os.open(fifo, os.O_WRONLY | os.O_NONBLOCK)
        try:
            assert os.write(writer, body) == len(body)
        finally:
            os.close(writer)
        with pytest.raises(RefusalError) as caught:
            read(fifo)
        assert caught.value.refusals[0].field == "--baseline"
    finally:
        os.close(reader)
