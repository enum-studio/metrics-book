import json

from remote_support import ApiStub
from typer.testing import CliRunner

from metrics_book.cli import app

PEOPLE = "/api/v1/admin/people"


def tool(
    name: str, held_back_by: str | None, level: str | None = "look"
) -> dict[str, object]:
    return {
        "tool": name,
        "label": name.replace("_", " ").capitalize(),
        "about": "The shop",
        "kind": "action",
        "level": level,
        "held_back_by": held_back_by,
    }


def test_show_says_what_a_role_gets_and_what_holds_back_the_rest(api: ApiStub) -> None:
    api.routes[("GET", "/api/v1/admin/assistants")] = (
        200,
        {
            "roles": [
                {
                    "role": "buyer",
                    "tools": [
                        tool("approve_order", "not_served", "ask"),
                        tool("find_cost", "ceiling"),
                        tool("find_note", "file", None),
                        tool("find_order", None),
                    ],
                }
            ],
            "truncated": False,
        },
    )
    result = CliRunner().invoke(app, ["assistants", "show", "--role", "buyer"])
    assert result.exit_code == 0, result.output
    assert api.calls == [("GET", "/api/v1/admin/assistants?role=buyer", None)]
    lines = result.output.splitlines()
    assert lines[:2] == ["buyer", "  find_order, look (The shop)"]
    assert "approve_order, ask (The shop). No (not_served): " in lines[2]
    assert "find_cost, look (The shop). No (ceiling): " in lines[3]
    assert "find_note, no level (The shop). No (file): " in lines[4]


def of_person(
    api: ApiStub, theirs: str | None, connections: list[dict[str, object]]
) -> None:
    api.routes[("GET", f"{PEOPLE}/p1/assistants")] = (
        200,
        {
            "id": "p1",
            "email": "b@example.com",
            "suspended": False,
            "roles": ["buyer"],
            "tools": [tool("find_order", theirs)],
            "connections": connections,
        },
    )


def connected(
    name: str, held_back_by: str | None, uses_apps: bool = True
) -> dict[str, object]:
    return {
        "client": {"id": name.lower(), "name": name},
        "uses_apps": uses_apps,
        "tools": [tool("find_order", held_back_by)],
    }


def test_can_answers_for_each_assistant_the_person_connected(api: ApiStub) -> None:
    of_person(
        api,
        None,
        [
            connected("Claude", None),
            connected("ChatGPT", "choice"),
            connected("Old", "choice", uses_apps=False),
        ],
    )
    asked = ["assistants", "can", "find_order", "--as", "p1"]
    lines = CliRunner().invoke(app, asked).output.splitlines()
    assert lines[1] == "Claude: Yes"
    assert lines[2].startswith("ChatGPT: No (choice): ")
    assert lines[3].startswith("Old: No (choice): ")
    assert "connect it again" in lines[3]
    data = json.loads(CliRunner().invoke(app, [*asked, "--json"]).output)["data"]
    assert [each["held_back_by"] for each in data["connections"]] == [
        None,
        "choice",
        "choice",
    ]


def test_can_says_why_no_assistant_of_theirs_gets_it(api: ApiStub) -> None:
    of_person(api, "ceiling", [])
    result = CliRunner().invoke(app, ["assistants", "can", "find_order", "--as", "p1"])
    assert "No (ceiling): access/policies/assistant.yaml" in result.output


def test_can_refuses_a_name_that_is_no_tool(api: ApiStub) -> None:
    of_person(api, None, [])
    result = CliRunner().invoke(
        app, ["assistants", "can", "find_ordr", "--as", "p1", "--json"]
    )
    assert result.exit_code == 1
    refusal = json.loads(result.output)["refusals"][0]
    assert refusal["code"] == "assistants.tool_unknown"
    assert refusal["suggestion"] == "find_order"
