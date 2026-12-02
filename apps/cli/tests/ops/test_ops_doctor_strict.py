import json
from collections.abc import Mapping

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.output import codes
from metrics_book.remote.results import remote_result

MISSING = {
    "code": "external_check",
    "field": "monitoring.external_check_url",
    "value": None,
    "rule": "A check outside the VM must be recorded in monitoring.external_check_url.",
    "passed": True,
    "suggestion": "Set monitoring.external_check_url in stack.yml.",
    "evidence": "no_evidence",
}
PRESENT = {
    **MISSING,
    "value": "https://status.example.com/metrics-book",
    "rule": "External check status page recorded, not verified.",
    "evidence": "measured",
}


@pytest.mark.parametrize(
    ("row", "strict", "refusal_code", "suggestion"),
    [
        (MISSING, False, None, "no_evidence"),
        (MISSING, True, codes.OPS_CHECK, "stack.yml"),
        (PRESENT, True, None, "status.example.com"),
        (None, False, None, "Ops report"),
        (None, True, codes.OPS_EXTERNAL_CHECK_MISSING, "Upgrade the api"),
    ],
)
def test_doctor_requires_external_evidence_only_under_strict(
    monkeypatch: pytest.MonkeyPatch,
    row: Mapping[str, object] | None,
    strict: bool,
    refusal_code: str | None,
    suggestion: str,
) -> None:
    data = {
        "as_of": "2026-11-19T12:00:00Z",
        "git_sha": "a" * 40,
        "items": [],
        "checks": [] if row is None else [row],
        "next_cursor": None,
    }
    monkeypatch.setattr(
        "metrics_book.ops.reads.execute_read",
        lambda *positional, **named: remote_result(data, status_code=200),
    )
    command = ["ops", "doctor", *(["--strict"] if strict else [])]
    reply = CliRunner().invoke(app, [*command, "--json"])
    assert reply.exit_code == (1 if refusal_code else 0)
    refusals = json.loads(reply.stdout)["refusals"]
    assert [refusal["code"] for refusal in refusals] == (
        [refusal_code] if refusal_code else []
    )
    if refusal_code:
        assert refusals[0]["field"] == "monitoring.external_check_url"
        assert suggestion in refusals[0]["suggestion"]
    reply = CliRunner().invoke(app, command)
    assert reply.exit_code == (1 if refusal_code else 0)
    assert suggestion in reply.output
    if refusal_code:
        assert f"({refusal_code})" in reply.output
