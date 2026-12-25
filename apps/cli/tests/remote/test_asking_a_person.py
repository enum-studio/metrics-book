"""`mb` asks the person before it changes something, and says how they answered."""

import json
from collections.abc import Iterator

import pytest
from remote_support import ApiStub
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.remote import requests

ID = "11111111-1111-4111-8111-111111111111"
PRESS = "22222222-2222-4222-8222-222222222222"
LINK = f"https://metrics.example.com/requests/{ID}"
REQUEST = {"id": ID, "link": LINK, "expires_at": "2026-12-25T13:02:00.000Z"}
ASKED = {"status": "waiting", "record": None, "request": REQUEST}
RUN = ["actions", "run", "approve_order", "--entity-key", "PO-1042"]


def stands(state: str, **rest: object) -> dict[str, object]:
    return {"id": ID, "state": state, "expires_at": REQUEST["expires_at"], **rest}


@pytest.fixture
def answers(api: ApiStub, monkeypatch: pytest.MonkeyPatch) -> list[dict[str, object]]:
    """What the api says of the request at each look, the last one for good."""
    given: list[dict[str, object]] = []
    api.answer("POST", "/api/v1/actions/approve_order", ASKED, 202)
    api.answer("GET", f"/api/v1/requests/{ID}", stands("waiting"))

    def step() -> Iterator[None]:
        for each in given:
            api.answer("GET", f"/api/v1/requests/{ID}", each)
            yield
        raise AssertionError("It looked again after the last answer")

    steps = step()
    monkeypatch.setattr(requests, "sleep", lambda seconds: next(steps))
    return given


def test_it_prints_the_link_and_waits_until_the_change_is_done(
    api: ApiStub, answers: list[dict[str, object]]
) -> None:
    answers += [
        stands("waiting"),
        stands("approved", sent="pending"),
        stands("approved", sent="done"),
    ]
    result = CliRunner().invoke(app, [*RUN, "--press-id", PRESS, "--json"])
    assert result.exit_code == 0, result.output
    # The link comes on stderr, before the answer, and stdout is one document.
    assert LINK in result.stderr
    assert f"--press-id {PRESS}" in result.stderr
    document = json.loads(result.stdout)
    assert document["data"]["status"] == "approved"
    assert document["data"]["request"]["sent"] == "done"
    assert document["press_id"] == PRESS
    # It asked once, and after that it only looked.
    assert [call[0] for call in api.calls].count("POST") == 1


@pytest.mark.parametrize("state", ["declined", "expired", "gone"])
def test_what_was_not_approved_is_a_refusal(
    state: str, answers: list[dict[str, object]]
) -> None:
    answers.append(stands(state))
    result = CliRunner().invoke(app, [*RUN, "--json"])
    assert result.exit_code == 1
    document = json.loads(result.stdout)
    [refusal] = document["refusals"]
    assert (refusal["code"], refusal["value"]) == ("actions.not_approved", state)
    assert "nothing was changed" in refusal["rule"]
    assert document["request"]["state"] == state


def test_without_waiting_it_says_how_it_stands_now(
    answers: list[dict[str, object]],
) -> None:
    result = CliRunner().invoke(app, [*RUN, "--no-wait", "--json"])
    assert result.exit_code == 0, result.output
    data = json.loads(result.stdout)["data"]
    assert (data["status"], data["request"]["link"]) == ("waiting", LINK)
    text = CliRunner().invoke(app, [*RUN, "--no-wait"])
    assert "Nothing has changed." in text.stdout


def test_a_network_that_is_away_for_a_while_does_not_end_the_wait(
    api: ApiStub, monkeypatch: pytest.MonkeyPatch
) -> None:
    from types import SimpleNamespace

    from metrics_book.output import codes
    from metrics_book.output.refusal import refuse

    looks = iter([codes.REMOTE_NETWORK, None, codes.AUTH_EXPIRED])

    def call(operation_id: str, **request: object) -> SimpleNamespace:
        code = next(looks)
        if code is not None:
            raise refuse(code, "No answer.")
        return SimpleNamespace(data=stands("waiting"))

    monkeypatch.setattr(requests, "sleep", lambda seconds: None)
    with pytest.raises(Exception, match="No answer") as raised:
        requests.answered(
            SimpleNamespace(call=call),  # type: ignore[arg-type]
            dict(REQUEST),
            wait=True,
            again="",
        )
    # Another refusal ends it, and still names the request that is open.
    assert raised.value.refusals[0].code == "auth.expired"  # type: ignore[attr-defined]
    assert raised.value.details["request"]["link"] == LINK  # type: ignore[attr-defined]


def test_ctrl_c_leaves_the_request_open(
    api: ApiStub, answers: list[dict[str, object]], monkeypatch: pytest.MonkeyPatch
) -> None:
    def stop(seconds: float) -> None:
        raise KeyboardInterrupt

    monkeypatch.setattr(requests, "sleep", stop)
    result = CliRunner().invoke(app, [*RUN, "--press-id", PRESS])
    assert result.exit_code == 130
    assert "The request is still open." in result.stderr
    assert not any("decline" in path for _, path, _ in api.calls)


def test_a_budget_waits_for_the_answer_too(
    api: ApiStub, answers: list[dict[str, object]]
) -> None:
    api.answer("POST", "/api/v1/actions/set_budget", ASKED, 202)
    answers.append(stands("approved"))
    budget = ["budgets", "set", "net_sales", "--grain", "month"]
    period = ["--from", "2027-01", "--values", "12"]
    result = CliRunner().invoke(app, [*budget, *period, "--json"])
    assert result.exit_code == 0, result.output
    assert LINK in result.stderr
    assert json.loads(result.stdout)["status"] == "approved"
