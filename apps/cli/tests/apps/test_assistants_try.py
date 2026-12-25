"""`mb assistants try` connects as a client does, calls what it may and disconnects.
The stack here is made up in this process: nothing is started."""

import json
from pathlib import Path
from typing import Any, cast
from urllib.parse import parse_qs

import httpx
import pytest

from metrics_book.app_backends import try_assistant
from metrics_book.app_backends.preview import ADMIN
from metrics_book.app_backends.try_assistant import made_up, refusals, try_tools
from metrics_book.dev.process import Executor
from metrics_book.dev.workspace import Workspace
from metrics_book.output.refusal import RefusalError
from metrics_book.project.assistant_tools import assistant_tools

URL = "http://localhost:3999"
STRING = {"type": "string", "maxLength": 40}
FIND = """\
label: Find an order
summary: Find one order at the shop by its number, with its lines and status.
does: read
unscoped: Everybody who handles orders may look one up.
fields:
  - {name: number, type: text, max: 40, required: true}
target: {connection: shop, operation: get_order}
roles: [support]
assistants: look
"""
CANCEL = """\
label: Cancel an order
summary: Cancel one order at the shop before it is packed.
entity: orders.order_id
fields: []
target: {connection: shop, operation: cancel_order}
roles: [support]
assistants: ask
"""
TESTED = """\
- name: an order
  fields: {number: PO-7}
  expect: {result: {}}
"""


class Stack:
    """The doors a client goes through, and what came through them."""

    def __init__(self, tools: dict[str, dict[str, Any]]) -> None:
        self.tools = tools
        self.answers: dict[str, dict[str, Any]] = {}
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.consent: dict[str, list[str]] = {}
        self.ended: list[str] = []
        self.cookies: list[str | None] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/api/auth/dev/sign-in":
            return httpx.Response(200, json={})
        if path == "/api/auth/oauth2/register":
            # The api takes an address of the person's own machine from no other type.
            if json.loads(request.content).get("application_type") != "native":
                return httpx.Response(400, json={"error": "invalid_redirect_uri"})
            return httpx.Response(201, json={"client_id": "c1"})
        if path == "/api/auth/oauth2/authorize":
            assert request.url.params["resource"] == f"{URL}/api/mcp"
            assert "apps:use" in request.url.params["scope"]
            return httpx.Response(302, headers={"location": "/consent?client_id=c1"})
        if path == "/consent":
            self.consent = parse_qs(request.content.decode())
            return httpx.Response(
                303, headers={"location": f"{try_assistant.REDIRECT}?code=k1"}
            )
        if path == "/api/auth/oauth2/token":
            assert parse_qs(request.content.decode())["code"] == ["k1"]
            return httpx.Response(200, json={"access_token": "t1"})
        if path == "/api/v1/me/connections":
            listed = [
                {"id": "other", "client": {"id": "c0"}},
                {"id": "mine", "client": {"id": "c1"}},
            ]
            return httpx.Response(200, json={"connections": listed})
        if request.method == "DELETE":
            self.ended.append(path.rsplit("/", 1)[-1])
            return httpx.Response(200, json={})
        assert path == "/api/mcp"
        assert request.headers["authorization"] == "Bearer t1"
        self.cookies.append(request.headers.get("cookie"))
        asked = json.loads(request.content)
        if asked["method"] == "tools/list":
            result: dict[str, Any] = {
                "tools": [{"name": name, **each} for name, each in self.tools.items()]
            }
        else:
            name = asked["params"]["name"]
            self.calls.append((name, asked["params"]["arguments"]))
            result = self.answers.get(name, {"structuredContent": {"status": "done"}})
        return httpx.Response(
            200, json={"jsonrpc": "2.0", "id": asked["id"], "result": result}
        )


@pytest.fixture
def project(tmp_path: Path) -> Path:
    for path, text in {
        "actions/find_order.yml": FIND,
        "actions/cancel_order.yml": CANCEL,
        "tests/actions/find_order.yml": TESTED,
    }.items():
        (tmp_path / path).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / path).write_text(text)
    return tmp_path


def schema(properties: dict[str, object]) -> dict[str, object]:
    return {
        "description": "Words",
        "inputSchema": {
            "type": "object",
            "properties": properties,
            "required": list(properties),
        },
    }


@pytest.fixture
def stack() -> Stack:
    return Stack(
        {
            "find_order": schema({"number": STRING}),
            "cancel_order": schema({"entity_key": {"type": "string"}}),
        }
    )


def tried(project: Path, stack: Stack, **options: Any) -> dict[str, dict[str, Any]]:
    transport = httpx.MockTransport(stack)
    person = httpx.Client(
        transport=transport, base_url=URL, cookies={"session": "theirs"}
    )
    assistant = httpx.Client(transport=transport, base_url=URL)
    tools = try_assistant.tools_in(project, "shop")
    found = try_tools(project, tools, person, assistant, URL, **options)
    return {each.tool.name: each.document() for each in found}


def test_it_calls_a_look_with_the_values_of_its_test_and_disconnects(
    project: Path, stack: Stack
) -> None:
    found = tried(project, stack)
    assert stack.calls == [("find_order", {"number": "PO-7"})]
    assert found["find_order"]["outcome"] == "answered"
    assert found["find_order"]["sample"] == "test"
    # The change is listed as a client sees it, and is not made.
    assert found["cancel_order"]["outcome"] == "not_called"
    assert found["cancel_order"]["input_schema"]["required"] == ["entity_key"]
    # Switched on for this service alone, as far as its tools go.
    assert stack.consent["app:shop"] == ["ask"]
    assert stack.consent["decision"] == ["allow"]
    # Its own token and no cookie of the person's; and only its own connection ends.
    assert set(stack.cookies) == {None}
    assert stack.ended == ["mine"]


@pytest.mark.parametrize("role", [None, "support"])
def test_the_command_signs_in_and_connects_with_the_clients_it_opens(
    project: Path, stack: Stack, monkeypatch: pytest.MonkeyPatch, role: str | None
) -> None:
    # Below httpx.Client, so that its own rules on opening and closing hold.
    monkeypatch.setattr(
        httpx.HTTPTransport, "handle_request", lambda _, request: stack(request)
    )
    monkeypatch.setattr(try_assistant, "stack_address", lambda *_: URL)
    monkeypatch.setattr(try_assistant, "holder", lambda *_: "support@example.com")

    email, found = try_assistant.try_app(
        project,
        "shop",
        cast(Workspace, None),
        cast(Executor, None),
        role=role,
        key=None,
        changes=False,
    )

    assert email == (ADMIN if role is None else "support@example.com")
    assert [each.outcome for each in found] == ["not_called", "answered"]
    assert stack.ended == ["mine"]


def test_a_change_is_called_only_when_asked_for_and_with_a_row(
    project: Path, stack: Stack
) -> None:
    assert "--entity-key" in tried(project, stack, changes=True)["cancel_order"]["why"]
    stack.answers["cancel_order"] = {"structuredContent": {"status": "waiting"}}
    assert "--changes" in tried(project, stack, key="1001")["cancel_order"]["why"]
    assert not [name for name, _ in stack.calls if name == "cancel_order"]
    found = tried(project, stack, key="1001", changes=True)["cancel_order"]
    assert found["outcome"] == "waiting"
    assert ("cancel_order", {"entity_key": "1001"}) in stack.calls


def test_a_refused_call_and_an_empty_list_are_refusals(
    project: Path, stack: Stack
) -> None:
    tools = {each.name: each for each in assistant_tools(project)}
    refused = try_assistant.Try(
        tools["find_order"], {}, "refused", {}, "test", {"error": "not_found"}
    )
    withheld = try_assistant.Try(tools["cancel_order"], None, "not_listed")
    [one] = refusals([refused, withheld])
    assert (one.code, one.field) == ("assistants.try_failed", "find_order")
    [none] = refusals([withheld])
    assert (none.code, none.field) == ("assistants.try_failed", "app")
    stack.answers["find_order"] = {
        "isError": True,
        "content": [{"type": "text", "text": '{"error": "not_found"}'}],
    }
    del stack.tools["cancel_order"]
    found = tried(project, stack)
    assert found["find_order"]["outcome"] == "refused"
    assert found["find_order"]["answer"] == {"error": "not_found"}
    assert found["cancel_order"]["outcome"] == "not_listed"


def test_the_connection_ends_where_the_connector_breaks(
    project: Path, stack: Stack
) -> None:
    def broken(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/mcp":
            return httpx.Response(500, text="secret words")
        return stack(request)

    transport = httpx.MockTransport(broken)
    with pytest.raises(RefusalError, match="did not answer tools/list") as raised:
        try_tools(
            project,
            try_assistant.tools_in(project, "shop"),
            httpx.Client(transport=transport, base_url=URL),
            httpx.Client(transport=transport, base_url=URL),
            URL,
        )
    assert "secret words" not in str(raised.value)
    assert stack.ended == ["mine"]


def test_a_name_with_no_tool_names_the_nearest(project: Path) -> None:
    with pytest.raises(RefusalError) as raised:
        try_assistant.tools_in(project, "shp")
    [refusal] = raised.value.refusals
    assert (refusal.code, refusal.suggestion) == ("assistants.tool_unknown", "shop")


@pytest.mark.parametrize(
    ("declared", "value"),
    [
        ({"type": "string", "enum": ["DK", "SE"]}, "DK"),
        ({"type": "string", "maxLength": 3}, "Sam"),
        ({"type": "integer", "minimum": 5}, 5),
        ({"type": "number", "maximum": 0.5}, 0.5),
        ({"type": "array", "items": {"enum": ["a"]}}, ["a"]),
        ({"anyOf": [{"type": "null"}, {"type": "boolean"}]}, False),
    ],
)
def test_a_made_up_value_fits_its_schema(
    declared: dict[str, Any], value: object
) -> None:
    assert made_up(declared) == value
