"""The CLI runs a field's read action, reads its choices as the api does, and names
the nearest of them for a value that is none."""

from typing import Any

import pytest

from metrics_book.action_choices import Source, check_choices, choices_in, fetch
from metrics_book.output.refusal import RefusalError

SOURCE = Source("list_lists", "lists", "id", "title", about_row=False)
ROWS = [{"id": "a1", "title": "Spring"}, {"id": "a1", "title": "Twice"}, {"id": None}]


class Reply:
    def __init__(self, data: object) -> None:
        self.data = data


class Client:
    def __init__(self, answer: dict[str, Any]) -> None:
        self.answer = answer
        self.calls: list[str] = []

    def call(self, operation: str, **_: Any) -> Reply:
        self.calls.append(operation)
        if operation == "run_action":
            return Reply({"status": "pending", "send_id": "s1"})
        return Reply(self.answer)


def test_each_value_once_and_none_of_a_masked_column() -> None:
    answer = {"result": {"lists": ROWS}}

    assert choices_in(SOURCE, answer) == [{"value": "a1", "label": "Spring"}]
    masked = {**answer, "masked": [{"result": "lists", "column": "id"}]}
    assert choices_in(SOURCE, masked) == []


def test_the_read_is_run_and_waited_for() -> None:
    client = Client({"status": "done", "result": {"lists": ROWS}})

    found = fetch(client, SOURCE, None)  # type: ignore[arg-type]

    assert [each["value"] for each in found] == ["a1"]
    assert client.calls == ["run_action", "get_action_send"]


def test_a_read_that_failed_gives_no_choices() -> None:
    client = Client({"status": "failed"})

    with pytest.raises(RefusalError) as refused:
        fetch(client, SOURCE, None)  # type: ignore[arg-type]

    assert refused.value.refusals[0].code == "actions.choice_not_fetched"


def test_an_unknown_value_is_refused_with_the_nearest(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        "metrics_book.action_choices.sources", lambda _: {"list": SOURCE}
    )
    client = Client({"status": "done", "result": {"lists": ROWS}})

    check_choices(client, "add_member", {"list": "a1"}, None)  # type: ignore[arg-type]
    with pytest.raises(RefusalError) as refused:
        check_choices(client, "add_member", {"list": "a2"}, None)  # type: ignore[arg-type]

    [problem] = refused.value.refusals
    assert problem.suggestion == "Use one of: a1."
    assert problem.value is None


def test_what_the_service_gives_moves_no_terminal(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        "metrics_book.action_choices.sources", lambda _: {"list": SOURCE}
    )
    rows = [{"id": "a1\x1b[2J\r\u202e", "title": "Spring"}]
    client = Client({"status": "done", "result": {"lists": rows}})

    with pytest.raises(RefusalError) as refused:
        check_choices(client, "add_member", {"list": "a2"}, None)  # type: ignore[arg-type]

    [problem] = refused.value.refusals
    assert problem.suggestion == "Use one of: a1[2J."
