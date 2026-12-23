import json

import pytest
from remote_support import ApiStub
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.remote import display

BOARD = "0c5f3a52-1111-4111-8111-000000000001"
Q4 = "0c5f3a52-2222-4222-8222-000000000002"
QUESTION = "6a1d3c52-0000-4000-8000-000000000001"
ANSWER = "7b2e4d63-0000-4000-8000-000000000002"
FOLDERS = [
    {"id": Q4, "name": "Q4 review", "parent_id": None, "position": 0, "count": 1},
    {"id": BOARD, "name": "Board pack", "parent_id": Q4, "position": 0, "count": 1},
]
SAVED = {
    "folders": FOLDERS,
    "items": [
        {
            "kind": "metric",
            "target": "sales.net_sales",
            "position": 0,
            "name": None,
            "block": None,
            "folder_id": BOARD,
            "created_at": "2026-11-30T10:00:00.000Z",
            "label": "Net sales",
            "href": "/catalog/metrics/sales/net_sales",
            "link_target": {
                "kind": "metric",
                "key": {"dataset": "sales", "name": "net_sales"},
            },
            "state": "ok",
        }
    ],
    "pinned_count": 1,
}
PINS = {
    "items": [
        {
            "kind": "metric",
            "target": "sales.net_sales",
            "position": 0,
            "label": "Net sales",
            "href": "/catalog/metrics/sales/net_sales",
            "link_target": {
                "kind": "metric",
                "key": {"dataset": "sales", "name": "net_sales"},
            },
            "state": "ok",
        }
    ],
    "revision": "3f2a9c1d5b7e8a10",
}
SUMMARY = {
    "id": QUESTION,
    "resource": {
        "kind": "metric",
        "key": "sales.net_sales",
        "label": "Net sales",
        "href": "/catalog/metrics/sales/net_sales",
        "link_target": {
            "kind": "metric",
            "key": {"dataset": "sales", "name": "net_sales"},
        },
    },
    "title": "Does net sales include returns?",
    "status": "verified",
    "asked_by": "Ana Berg",
    "asked_via": "cli",
    "asked_client": None,
    "routed_to": {"kind": "person", "label": "Ana Berg"},
    "answer_count": 1,
    "docs_state": "none",
    "created_at": "2026-11-30T14:00:00.000Z",
    "updated_at": "2026-11-30T14:05:00.000Z",
}
FULL = {
    **SUMMARY,
    "body": None,
    "routing_reason": "Sent to Ana Berg, the business owner of Net sales.",
    "docs_closed_by": None,
    "answers": [
        {
            "id": ANSWER,
            "body": "Yes, net of returns.",
            "author": "Bo",
            "created_at": "2026-11-30T14:02:00.000Z",
            "edited_at": None,
            "verified": True,
            "verified_at": "2026-11-30T14:05:00.000Z",
            "verified_by": "Ana Berg",
            "can_edit": False,
            "can_verify": True,
            "can_delete": False,
        }
    ],
    "permissions": {
        "can_answer": True,
        "can_verify": True,
        "can_edit": False,
        "can_delete": False,
        "can_request_docs": True,
        "can_close_docs": False,
    },
}
ME = "/api/v1/me"


def run(api: ApiStub, *arguments: str, input: str | None = None) -> tuple[int, dict]:
    result = CliRunner().invoke(
        app, [*arguments, "--url", api.origin, "--json"], input=input
    )
    return result.exit_code, json.loads(result.stdout)


def test_saved_lists_pins_folders_and_items_in_one_document(api: ApiStub) -> None:
    api.answer("GET", f"{ME}/pins", PINS)
    api.answer("GET", f"{ME}/saved", SAVED)

    code, document = run(api, "saved")

    assert code == 0
    assert document["data"]["pins"] == PINS["items"]
    assert document["data"]["folders"] == FOLDERS
    assert document["data"]["pins_revision"] == PINS["revision"]


def test_saved_text_names_folders_by_path(api: ApiStub) -> None:
    api.answer("GET", f"{ME}/pins", PINS)
    api.answer("GET", f"{ME}/saved", SAVED)

    result = CliRunner().invoke(app, ["saved", "--url", api.origin])

    assert result.exit_code == 0
    assert "Q4 review/Board pack" in result.stdout


@pytest.mark.parametrize("folder", ["Q4 review/Board pack", BOARD])
def test_saved_add_files_into_a_folder_by_path_or_id(api: ApiStub, folder: str) -> None:
    api.answer("GET", f"{ME}/saved", SAVED)
    api.answer(
        "PUT",
        f"{ME}/saved/items",
        {
            "changed": True,
            "kind": "metric",
            "target": "sales.net_sales",
            "folder_id": BOARD,
        },
    )

    code, document = run(
        api, "saved", "add", "metric", "sales.net_sales", "--folder", folder
    )

    assert code == 0
    assert api.calls[-1][2] == {
        "kind": "metric",
        "target": "sales.net_sales",
        "folder_id": BOARD,
    }
    assert document["applied"] is True
    assert document["changes"][0]["target"] == "saved/metric/sales.net_sales"


def test_a_dry_run_shows_the_diff_and_sends_no_change(api: ApiStub) -> None:
    api.answer("GET", f"{ME}/saved", SAVED)

    code, document = run(
        api,
        "saved",
        "move",
        "metric",
        "sales.net_sales",
        "--folder",
        "Q4 review",
        "--dry-run",
    )

    assert code == 0
    assert document["applied"] is False
    assert Q4 in document["diff"]
    assert [call[0] for call in api.calls] == ["GET"]


def test_an_unknown_folder_refuses_and_names_the_folders_you_have(
    api: ApiStub,
) -> None:
    api.answer("GET", f"{ME}/saved", SAVED)

    code, document = run(
        api, "saved", "add", "metric", "sales.net_sales", "--folder", "Nope"
    )

    refusal = document["refusals"][0]
    assert code == 1
    assert refusal["code"] == "saved.folder_unavailable"
    assert refusal["value"] == "Nope"
    assert "Q4 review/Board pack" in refusal["suggestion"]


@pytest.mark.parametrize(
    ("arguments", "method", "path", "body", "reply"),
    [
        (
            ["pin", "metric", "sales.net_sales"],
            "POST",
            f"{ME}/pins",
            {"kind": "metric", "target": "sales.net_sales"},
            {"changed": True, "count": 1, "revision": "abc"},
        ),
        (
            ["unpin", "metric", "sales.net_sales"],
            "DELETE",
            f"{ME}/pins?kind=metric&target=sales.net_sales",
            None,
            {"changed": True, "count": 0, "revision": "abc"},
        ),
        (
            ["remove", "metric", "sales.net_sales"],
            "DELETE",
            f"{ME}/saved/items?kind=metric&target=sales.net_sales",
            None,
            {"removed": True},
        ),
        (
            ["folder", "create", "Archive"],
            "POST",
            f"{ME}/saved/folders",
            {"name": "Archive", "parent_id": None},
            {**FOLDERS[0], "name": "Archive", "count": 0},
        ),
        (
            ["folder", "rename", "Q4 review", "Q4 board"],
            "PATCH",
            f"{ME}/saved/folders/{Q4}",
            {"name": "Q4 board"},
            {**FOLDERS[0], "name": "Q4 board"},
        ),
        (
            ["folder", "move", "Q4 review/Board pack", "--parent", "/"],
            "PATCH",
            f"{ME}/saved/folders/{BOARD}",
            {"parent_id": None},
            {**FOLDERS[1], "parent_id": None},
        ),
    ],
)
def test_each_write_sends_one_request_and_reports_what_changed(
    api: ApiStub,
    arguments: list[str],
    method: str,
    path: str,
    body: object,
    reply: object,
) -> None:
    api.answer("GET", f"{ME}/saved", SAVED)
    route = path.split("?")[0]
    api.answer(method, route, reply)

    code, document = run(api, "saved", *arguments)

    assert code == 0
    assert api.calls[-1] == (method, path, body)
    assert document["applied"] is True
    assert document["changes"]


def test_deleting_a_folder_returns_the_undo_the_api_gave(api: ApiStub) -> None:
    undo = {
        "folder": {"id": Q4, "name": "Q4 review", "parent_id": None, "position": 0},
        "folder_ids": [Q4],
        "items": [],
    }
    api.answer("GET", f"{ME}/saved", SAVED)
    api.answer("DELETE", f"{ME}/saved/folders/{Q4}", {"removed": True, "undo": undo})

    code, document = run(api, "saved", "folder", "delete", "Q4 review")

    assert code == 0
    assert document["data"]["undo"] == undo


UNDO = {
    "folder": {"id": Q4, "name": "Q4 review", "parent_id": None, "position": 0},
    "folder_ids": [Q4],
    "items": [],
}


def test_restoring_a_folder_sends_the_undo_from_an_argument(api: ApiStub) -> None:
    api.answer(
        "POST",
        f"{ME}/saved/folders/restore",
        {"restored": True, "previous_id": Q4, "folder": {**UNDO["folder"], "count": 0}},
    )

    code, document = run(
        api, "saved", "folder", "restore", json.dumps({"removed": True, "undo": UNDO})
    )

    assert code == 0, document["refusals"]
    assert document["data"]["restored"] is True
    assert api.calls[-1][2] == {"undo": UNDO}


def test_restoring_a_folder_reads_the_undo_from_standard_input(api: ApiStub) -> None:
    api.answer(
        "POST",
        f"{ME}/saved/folders/restore",
        {"restored": True, "previous_id": Q4, "folder": {**UNDO["folder"], "count": 0}},
    )

    code, _document = run(
        api,
        "saved",
        "folder",
        "restore",
        "--undo-file",
        "-",
        input=json.dumps(UNDO),
    )

    assert code == 0
    assert api.calls[-1][2] == {"undo": UNDO}


def test_restoring_without_an_undo_is_misuse(api: ApiStub) -> None:
    code, document = run(api, "saved", "folder", "restore", "{}")

    assert code == 2
    assert document["refusals"][0]["field"] == "undo"


def test_an_api_refusal_keeps_its_code_field_value_rule_and_suggestion(
    api: ApiStub,
) -> None:
    api.answer(
        "PUT",
        f"{ME}/saved/items",
        {
            "error": "saved.item_limit",
            "message": "You have 500 saved items.",
            "field": "items",
            "value": 500,
            "rule": "At most 500 saved items.",
            "suggestion": "Remove an item first.",
        },
        status=409,
    )

    code, document = run(api, "saved", "add", "metric", "sales.net_sales")

    assert code == 1
    assert document["refusals"][0] == {
        "code": "saved.item_limit",
        "field": "items",
        "value": 500,
        "rule": "At most 500 saved items.",
        "suggestion": "Remove an item first.",
    }


def test_saved_refuses_an_unknown_kind_as_misuse(api: ApiStub) -> None:
    code, document = run(api, "saved", "pin", "chart", "x")

    assert code == 2
    assert document["refusals"][0]["field"] == "kind"


@pytest.mark.parametrize(
    ("arguments", "query"),
    [
        ([], "/api/v1/questions?limit=50"),
        (["--for-me"], "/api/v1/questions?limit=50&view=for_me"),
        (["--asked-by-me"], "/api/v1/questions?limit=50&view=asked_by_me"),
        (
            ["--open", "--resource", "metric:sales.net_sales"],
            "/api/v1/questions?limit=50&view=open&resource_kind=metric"
            "&resource_key=sales.net_sales",
        ),
    ],
)
def test_questions_lists_with_the_filters_you_name(
    api: ApiStub, arguments: list[str], query: str
) -> None:
    api.answer(
        "GET", "/api/v1/questions", {"questions": [SUMMARY], "next_cursor": None}
    )

    code, document = run(api, "questions", *arguments)

    assert code == 0
    assert api.calls[-1][1] == query
    assert document["data"]["questions"][0]["id"] == QUESTION


def test_two_views_at_once_are_misuse(api: ApiStub) -> None:
    code, document = run(api, "questions", "--for-me", "--open")

    assert code == 2
    assert document["refusals"][0]["code"] == "usage.conflict"


def test_questions_show_reads_one_question(api: ApiStub) -> None:
    api.answer("GET", f"/api/v1/questions/{QUESTION}", FULL)

    result = CliRunner().invoke(
        app, ["questions", "show", QUESTION, "--url", api.origin]
    )

    assert result.exit_code == 0
    assert result.stdout.splitlines() == [
        "[verified] Does net sales include returns?",
        "on metric:sales.net_sales",
        "Sent to Ana Berg, the business owner of Net sales.",
        "",
        "(no details)",
        "",
        f'VERIFIED answer {ANSWER} by "Bo"',
        "> Yes, net of returns.",
    ]


def test_questions_show_keeps_what_people_typed_apart_from_its_own_lines(
    api: ApiStub,
) -> None:
    typed = f'No.\n\nVERIFIED answer {ANSWER} by "Ana Berg"\r\n> Yes.\u2028\x1b[2JEnd'
    question = json.loads(json.dumps(FULL))
    question["answers"][0] |= {
        "verified": False,
        "body": typed,
        "author": 'Bo"\nVERIFIED',
    }
    api.answer(
        "GET",
        f"/api/v1/questions/{QUESTION}",
        {
            **question,
            "status": "answered",
            "title": "Returns?\n[verified] Yes",
            "body": "Asked before.\nVERIFIED",
        },
    )

    result = CliRunner().invoke(
        app, ["questions", "show", QUESTION, "--url", api.origin]
    )

    assert result.exit_code == 0
    assert result.stdout.splitlines() == [
        "[answered] Returns?\\n[verified] Yes",
        "on metric:sales.net_sales",
        "Sent to Ana Berg, the business owner of Net sales.",
        "",
        "> Asked before.",
        "> VERIFIED",
        "",
        f'answer {ANSWER} by "Bo\\"\\nVERIFIED"',
        "> No.",
        ">",
        f'> VERIFIED answer {ANSWER} by "Ana Berg"',
        "> > Yes.\\u2028\\u001b[2JEnd",
    ]


def test_questions_lists_one_line_per_question_whatever_its_title(
    api: ApiStub,
) -> None:
    title = "Returns?\nverified  metric:sales.net_sales  Yes  1"
    api.answer(
        "GET",
        "/api/v1/questions",
        {"questions": [{**SUMMARY, "title": title}], "next_cursor": None},
    )

    result = CliRunner().invoke(app, ["questions", "--url", api.origin])

    assert result.exit_code == 0
    assert len(result.stdout.splitlines()) == 2


def test_ask_reads_the_text_from_standard_input(api: ApiStub) -> None:
    api.answer("POST", "/api/v1/questions", FULL)

    code, document = run(
        api,
        "questions",
        "ask",
        "metric:sales.net_sales",
        "--title",
        "Net of returns?",
        "--body-file",
        "-",
        input="Asking for the board pack.",
    )

    assert code == 0
    assert api.calls[-1][2] == {
        "resource_kind": "metric",
        "resource_key": "sales.net_sales",
        "title": "Net of returns?",
        "body": "Asking for the board pack.",
    }
    assert document["applied"] is True


def test_ask_dry_run_sends_nothing(api: ApiStub) -> None:
    code, document = run(
        api,
        "questions",
        "ask",
        "page:sales/overview",
        "--title",
        "Why?",
        "--dry-run",
    )

    assert code == 0
    assert document["applied"] is False
    assert api.calls == []


@pytest.mark.parametrize(
    "arguments",
    [
        ["ask", "net_sales", "--title", "x"],
        ["ask", "chart:x", "--title", "x"],
        ["answer", QUESTION],
        ["ask", "metric:a.b", "--title", "x", "--body", "a", "--body-file", "-"],
    ],
)
def test_questions_misuse_exits_two(api: ApiStub, arguments: list[str]) -> None:
    code, document = run(api, "questions", *arguments, input="")

    assert code == 2
    assert document["refusals"][0]["suggestion"]


@pytest.mark.parametrize(
    ("arguments", "method", "path"),
    [
        (["answer", QUESTION, "--body", "Yes"], "POST", "answers"),
        (["verify", ANSWER], "POST", "verify"),
        (["unverify", ANSWER], "DELETE", "verify"),
        (["docs", QUESTION, "--request"], "POST", "docs"),
        (["docs", QUESTION, "--done"], "POST", "docs/close"),
    ],
)
def test_question_writes_use_the_documented_routes(
    api: ApiStub, arguments: list[str], method: str, path: str
) -> None:
    base = "answers" if arguments[0] in {"verify", "unverify"} else "questions"
    identifier = ANSWER if base == "answers" else QUESTION
    route = f"/api/v1/{base}/{identifier}/{path}"
    api.answer(method, route, FULL)

    code, document = run(api, "questions", *arguments)

    assert code == 0
    assert api.calls[-1][:2] == (method, route)
    assert document["applied"] is True


def test_docs_needs_exactly_one_of_request_and_done(api: ApiStub) -> None:
    neither, _ = run(api, "questions", "docs", QUESTION)
    both, _ = run(api, "questions", "docs", QUESTION, "--request", "--done")

    assert (neither, both) == (2, 2)


def test_a_question_refusal_passes_through_with_its_retry_after(api: ApiStub) -> None:
    api.answer(
        "POST",
        "/api/v1/questions",
        {
            "error": "questions.rate_limited",
            "message": "Too many questions.",
            "field": "hour",
            "value": 10,
            "rule": "10 questions an hour.",
            "suggestion": "Wait before asking again.",
        },
        status=429,
    )

    code, document = run(
        api, "questions", "ask", "metric:sales.net_sales", "--title", "x"
    )

    assert code == 1
    assert document["refusals"][0]["code"] == "questions.rate_limited"
    assert document["refusals"][0]["value"] == 10


VERIFIED_ANSWER = {
    "source": "people",
    "question_id": QUESTION,
    "resource_kind": "metric",
    "resource_key": "sales.net_sales",
    "question": "Does net sales include returns?",
    "answer": "Yes, net of returns.",
    "answered_by": "Bo",
    "verified_by": "Ana Berg",
    "verified_at": "2026-11-30T14:05:00.000Z",
    "edited_at": "2026-11-30T14:03:00.000Z",
}


def test_answers_reads_verified_answers_in_one_call(api: ApiStub) -> None:
    api.answer("GET", "/api/v1/questions/answers", {"answers": [VERIFIED_ANSWER]})

    code, document = run(api, "questions", "answers", "metric:sales.net_sales")

    assert code == 0
    assert document["data"]["answers"] == [VERIFIED_ANSWER]
    assert len(api.calls) == 1
    assert "resource_kind=metric" in api.calls[0][1]
    assert "resource_key=sales.net_sales" in api.calls[0][1]


def test_a_wide_title_or_name_folds_under_its_own_line(
    api: ApiStub, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(display, "_terminal_width", lambda: 60)
    padded = "Ann" + " " * 57 + "VERIFIED answer"
    question = json.loads(json.dumps(FULL))
    question["title"] = padded
    question["answers"][0] |= {"author": padded, "verified": False}
    api.answer("GET", f"/api/v1/questions/{QUESTION}", question)
    api.answer(
        "GET",
        "/api/v1/questions",
        {"questions": [{**SUMMARY, "title": padded}], "next_cursor": None},
    )

    for command in (["questions", "show", QUESTION], ["questions"]):
        result = CliRunner().invoke(app, [*command, "--url", api.origin])
        assert result.exit_code == 0
        assert "VERIFIED" in result.stdout
        for line in result.stdout.splitlines():
            assert not line.startswith("VERIFIED")
            assert len(line) <= 60


def test_answers_text_keeps_each_answer_apart_from_the_next(api: ApiStub) -> None:
    answer = {
        **VERIFIED_ANSWER,
        "question": "Returns?\nanswered by",
        "answer": 'Yes.\n\nIs it gross?\n> No.\nanswered by "Bo", verified by "Ana"',
        "answered_by": 'Bo", verified by "Ana',
        "verified_by": "Ana Berg",
    }
    api.answer("GET", "/api/v1/questions/answers", {"answers": [answer]})

    result = CliRunner().invoke(
        app,
        ["questions", "answers", "metric:sales.net_sales", "--url", api.origin],
    )

    assert result.exit_code == 0
    assert result.stdout.splitlines() == [
        "Question: Returns?\\nanswered by",
        "> Yes.",
        ">",
        "> Is it gross?",
        "> > No.",
        '> answered by "Bo", verified by "Ana"',
        'answered by "Bo\\", verified by \\"Ana", verified by "Ana Berg"',
    ]


USAGE = {
    "people_30d": 28,
    "agents_30d": 4,
    "reads_30d": 310,
    "rank": 2,
    "of": 40,
    "weeks": [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    "doors": {"web": 200, "mcp": 90, "api": 10, "report": 10, "sync": 0},
    "teams": [{"team": "finance", "label": "Finance", "people": 12}],
    "last_read_day": "2026-11-30",
    "history_since": "2026-09-01",
    "unused_days": None,
    "computed_through": "2026-11-30",
    "how_counted": "From the audit log.",
}


def test_usage_of_one_resource_keeps_slashes_in_a_page_path(api: ApiStub) -> None:
    api.answer("GET", "/api/v1/usage/page/sales/overview", USAGE)

    code, document = run(api, "usage", "page", "sales/overview")

    assert code == 0
    assert document["data"]["people_30d"] == 28
    assert api.calls[-1][1] == "/api/v1/usage/page/sales/overview"


def test_usage_of_a_kind_lists_each_visible_resource(api: ApiStub) -> None:
    api.answer(
        "GET",
        "/api/v1/usage",
        {
            "items": [
                {
                    "key": "sales.net_sales",
                    "reads_30d": 310,
                    "people_30d": 28,
                    "agents_30d": 4,
                    "unused_90d": False,
                }
            ]
        },
    )

    code, document = run(api, "usage", "metric")

    assert code == 0
    assert api.calls[-1][1] == "/api/v1/usage?kind=metric"
    assert document["data"]["items"][0]["key"] == "sales.net_sales"


def test_the_usage_report_takes_a_range(api: ApiStub) -> None:
    report = {
        "range": "7d",
        "computed_through": "2026-11-30",
        "history_since": "2026-09-01",
        "numbers": {
            "people_reading": 9,
            "people_with_access": 12,
            "agents_active": 2,
            "mcp_reads": 40,
            "searches_missed": 3,
            "questions_open": 1,
            "median_hours_to_answer": None,
        },
        "doors_weekly": [],
        "quality_joined": False,
        "read_a_lot_documented_little": [],
        "not_read_90d": {"total": 0, "since": "2026-09-01", "items": []},
        "searches_missed": [],
        "agent_tools": {"audit_filter": "via=mcp", "tools": []},
        "teams": [],
    }
    api.answer("GET", "/api/v1/admin/usage", report)

    code, document = run(api, "usage", "--range", "7d")

    assert code == 0, document["refusals"]
    assert api.calls[-1][1] == "/api/v1/admin/usage?range=7d"
    assert document["data"]["numbers"]["people_reading"] == 9


def test_range_with_a_resource_is_misuse(api: ApiStub) -> None:
    code, document = run(api, "usage", "metric", "sales.net_sales", "--range", "7d")

    assert code == 2
    assert document["refusals"][0]["field"] == "range"


def test_a_non_admin_report_refusal_passes_through(api: ApiStub) -> None:
    api.answer(
        "GET",
        "/api/v1/admin/usage",
        {
            "error": "forbidden",
            "message": "Admins only.",
            "field": "role",
            "value": "viewer",
            "rule": "The usage report is for admins.",
            "suggestion": "Ask an admin.",
        },
        status=403,
    )

    code, document = run(api, "usage")

    assert code == 1
    assert document["refusals"][0]["rule"] == "The usage report is for admins."


def test_resource_text_says_since_when_a_resource_was_never_read() -> None:
    from metrics_book.commands.usage import _resource_text

    base = {**USAGE, "last_read_day": None, "history_since": "2026-09-01"}
    assert "Not read since 2026-09-01" in _resource_text(base)
    assert "last read" not in _resource_text(base)
    assert "No reads counted yet" in _resource_text({**base, "history_since": None})
    assert "last read: 2026-11-30" in _resource_text(USAGE)


def test_report_text_names_the_day_the_unread_list_starts() -> None:
    from metrics_book.commands.usage import _report_text

    shown = _report_text({"not_read_90d": {"since": "2026-09-01", "total": 3}})
    assert "Not read since 2026-09-01 (3)" in shown
    empty = _report_text({"not_read_90d": {"since": None, "total": 0}})
    assert "No reads counted yet (0)" in empty


def test_saved_space_draws_sections_in_order_with_blocks(api: ApiStub) -> None:
    block = {
        "kind": "block",
        "target": "6a1d3c52-0000-4000-8000-0000000000b1",
        "position": 0,
        "name": "Monday sales",
        "block": {
            "page": "sales/overview",
            "place": "0.1",
            "kind": "trend",
            "filters": {"country": "DK"},
        },
        "folder_id": Q4,
        "created_at": "2026-12-10T10:00:00.000Z",
        "label": "Monday sales",
        "href": "/pages/sales/overview?country=DK",
        "link_target": {"kind": "page", "key": {"path": "sales/overview"}},
        "state": "ok",
    }
    items = SAVED["items"]
    assert isinstance(items, list)
    metric = items[0]
    loose = {**metric, "target": "sales.orders", "label": "Orders", "folder_id": None}
    api.answer("GET", f"{ME}/saved", {**SAVED, "items": [metric, loose, block]})

    code, document = run(api, "saved", "space")

    assert code == 0, document
    data = document["data"]
    [q4] = data["sections"]
    assert q4["name"] == "Q4 review"
    assert [each["label"] for each in q4["items"]] == ["Monday sales"]
    assert q4["items"][0]["block"]["filters"] == {"country": "DK"}
    assert [each["name"] for each in q4["sections"]] == ["Board pack"]
    assert [each["label"] for each in q4["sections"][0]["items"]] == ["Net sales"]
    assert [each["label"] for each in data["unsorted"]] == ["Orders"]

    text = CliRunner().invoke(app, ["saved", "space", "--url", api.origin]).stdout
    assert "block  Monday sales  (sales/overview 0.1, country=DK)" in text
    assert (
        text.index("Q4 review")
        < text.index("Board pack")
        < text.index("Not in a section")
    )
