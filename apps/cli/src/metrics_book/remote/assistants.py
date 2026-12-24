from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result
from metrics_book.remote import JsonObject, JsonValue
from metrics_book.remote.access import person_id
from metrics_book.remote.client import remote_client
from metrics_book.remote.results import remote_result
from metrics_book.semantic_rules.writes import nearest

HELD_BACK = {
    "person": "their own rights do not reach it",
    "file": "its file names no level that fits, under assistants:",
    "ceiling": "access/policies/assistant.yaml withholds it from assistants",
    "choice": "the person has not switched it on for this connection",
    "not_served": "it asks for a change, which an assistant cannot do yet",
}


def show_tools(role: str | None, *, url: str | None) -> Result:
    """What the assistants of each role get, or of one role."""
    reply = remote_client(url).call(
        "list_role_assistants", parameters={} if role is None else {"role": role}
    )
    return remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )


def can_use(tool: str, person: str, *, url: str | None) -> Result:
    """Whether one person's assistants get one tool, and which answer says no."""
    client = remote_client(url)
    reply = client.call(
        "get_person_assistants", path_parameters={"id": person_id(client, person)}
    )
    data = reply.data
    assert isinstance(data, dict)
    found = {str(each["tool"]): each for each in _rows(data["tools"])}
    if tool not in found:
        raise refuse(
            codes.ASSISTANTS_TOOL_UNKNOWN,
            f"No action and no read of an app has the tool name {tool}",
            field="tool",
            value=tool,
            suggestion=nearest(
                tool, found, "Declare an action or a read: mb help assistants."
            ),
        )
    connections: list[JsonValue] = [
        {
            "client": each["client"],
            "uses_apps": each["uses_apps"],
            "held_back_by": next(
                row["held_back_by"]
                for row in _rows(each["tools"])
                if row["tool"] == tool
            ),
        }
        for each in _rows(data["connections"])
    ]
    answer: JsonObject = {
        "id": data["id"],
        "email": data["email"],
        "suspended": data["suspended"],
        "roles": data["roles"],
        **found[tool],
        "connections": connections,
    }
    return remote_result(
        answer, status_code=reply.status_code, request_id=reply.request_id
    )


def _rows(value: JsonValue) -> list[JsonObject]:
    assert isinstance(value, list)
    return [row for row in value if isinstance(row, dict)]


def _why(row: JsonObject) -> str:
    by = row["held_back_by"]
    return f"No ({by}): {HELD_BACK.get(str(by), 'the deployment says no')}"


def tools_text(data: JsonObject) -> str:
    """Each role with what its assistants get, then what is held back and by what."""
    lines = []
    for role in _rows(data["roles"]):
        lines.append(str(role["role"]))
        tools = _rows(role["tools"])
        for tool in sorted(tools, key=lambda each: each["held_back_by"] is not None):
            level = tool["level"] or "no level"
            head = f"  {tool['tool']}, {level} ({tool['about']})"
            lines.append(
                head if tool["held_back_by"] is None else f"{head}. {_why(tool)}"
            )
        if not tools:
            lines.append("  The project has no action and no read of an app.")
    if data["truncated"]:
        lines.append("Not every role is listed. Ask for one with --role.")
    return "\n".join(lines)


def can_text(data: JsonObject) -> str:
    """The answer for any assistant of theirs, then for each one they connected."""
    who = (
        f"{data['email']}{' (suspended, so nobody signs in)' * bool(data['suspended'])}"
    )
    lines = [f"{data['label']} ({data['about']}), for an assistant of {who}"]
    if data["held_back_by"] is not None:
        return "\n".join([*lines, _why(data)])
    connections = _rows(data["connections"])
    if not connections:
        lines.append("Yes, once they connect an assistant and switch it on.")
    for each in connections:
        client = each["client"]
        assert isinstance(client, dict)
        name = client["name"] or client["id"]
        if each["held_back_by"] is None:
            said = "Yes"
        elif each["uses_apps"] is False:
            said = "No (choice): connected without apps:use; connect it again"
        else:
            said = _why(each)
        lines.append(f"{name}: {said}")
    return "\n".join(lines)
