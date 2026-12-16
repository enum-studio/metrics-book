import json
from pathlib import Path

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result
from metrics_book.remote import JsonObject
from metrics_book.remote.client import ApiClient, remote_client
from metrics_book.remote.contracts import json_value, validate_request
from metrics_book.remote.results import change_preview, remote_result

ACCESS_HIDDEN_KEYS = ("email", "domain", "idp_group", "attributes", "reason")


def change_file(
    path: Path | None,
    *,
    field: str = "attributes",
    message: str = "Attributes must be a JSON object.",
    suggestion: str = "Use a JSON object of string arrays.",
    allowed_keys: frozenset[str] | None = None,
) -> JsonObject:
    if path is None:
        return {}
    try:
        value = json_value(json.loads(path.read_bytes()))
    except (ValueError, UnicodeError, RecursionError):
        raise refuse(
            codes.USAGE,
            message,
            field=field,
            suggestion=suggestion,
            exit_code=2,
        ) from None
    if not isinstance(value, dict) or (
        allowed_keys is not None and value.keys() - allowed_keys
    ):
        raise refuse(
            codes.USAGE,
            message,
            field=field,
            suggestion=suggestion,
            exit_code=2,
        )
    return value


def proposed(
    change: JsonObject,
    *,
    target: str = "access",
    hidden_keys: tuple[str, ...] = ACCESS_HIDDEN_KEYS,
) -> Result:
    redacted = {
        key: "[redacted]" if key in hidden_keys else value
        for key, value in change.items()
    }
    result = change_preview(target, "[read current state before applying]", redacted)
    result.details["applied"] = False
    return result


def apply_change(
    change: JsonObject,
    *,
    url: str | None,
    dry_run: bool,
    operation: str = "change_access",
    target: str = "access",
    hidden_keys: tuple[str, ...] = ACCESS_HIDDEN_KEYS,
    result_keys: tuple[str, ...] = (
        "applied",
        "actor",
        "affected_count",
        "changes",
        "diff",
    ),
) -> Result:
    validate_request(operation, body=change)
    if dry_run:
        return proposed(change, target=target, hidden_keys=hidden_keys)
    client = remote_client(url)
    reply = client.call(operation, body=change)
    result = remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )
    assert isinstance(reply.data, dict)
    for key in result_keys:
        result.details[key] = reply.data[key]
    return result


def read_access(
    collection: str,
    *,
    url: str | None,
    limit: int = 50,
    cursor: str | None = None,
    identifier: str | None = None,
) -> Result:
    operation = "list_people" if collection == "people" else f"list_access_{collection}"
    client = remote_client(url)
    parameters = {"limit": str(limit)}
    if cursor:
        parameters["cursor"] = cursor
    while True:
        reply = client.call(operation, parameters=parameters)
        if identifier is None:
            return remote_result(
                reply.data, status_code=reply.status_code, request_id=reply.request_id
            )
        assert isinstance(reply.data, dict)
        rows = reply.data["people" if collection == "people" else "assignments"]
        assert isinstance(rows, list)
        for row in rows:
            assert isinstance(row, dict)
            if row["id"] == identifier:
                return remote_result(
                    row, status_code=reply.status_code, request_id=reply.request_id
                )
        next_cursor = reply.data["next_cursor"]
        if next_cursor is None:
            raise refuse(
                codes.ACCESS_TARGET_UNAVAILABLE,
                "The target is unavailable.",
                field="id",
                suggestion="List visible people or assignments and choose an ID.",
            )
        assert isinstance(next_cursor, str)
        parameters["cursor"] = next_cursor


def person_id(client: ApiClient, person: str) -> str:
    """A person's ID. An address is looked up in the people pages, so it never
    goes into a request's path."""
    if "@" not in person:
        return person
    parameters = {"limit": "200"}
    while True:
        reply = client.call("list_people", parameters=parameters)
        assert isinstance(reply.data, dict)
        rows = reply.data["people"]
        assert isinstance(rows, list)
        for row in rows:
            assert isinstance(row, dict)
            email, identifier = row["email"], row["id"]
            if (
                isinstance(email, str)
                and isinstance(identifier, str)
                and email.casefold() == person.casefold()
            ):
                return identifier
        next_cursor = reply.data["next_cursor"]
        if not isinstance(next_cursor, str):
            raise refuse(
                codes.ACCESS_TARGET_UNAVAILABLE,
                "Nobody with this address has an account.",
                field="person",
                suggestion="List people, or preview the address with: "
                "mb access test --email ADDRESS",
            )
        parameters["cursor"] = next_cursor


def explain_person(person: str, *, url: str | None) -> Result:
    """What one person can do now, and what each of their roles opens alone."""
    client = remote_client(url)
    reply = client.call(
        "get_person_access", path_parameters={"id": person_id(client, person)}
    )
    return remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )


def _listed(rights: JsonObject, key: str) -> list[str]:
    values = rights[key]
    assert isinstance(values, list)
    return [str(value) for value in values]


# What a person reads for each list of a role's rights, in the page's order.
RIGHTS = (
    ("restricted_domains", "Reads restricted data"),
    ("policy_tags", "Sees hidden values"),
    ("pages", "Opens pages"),
    ("reports", "Opens reports"),
    ("actions", "Runs actions"),
    ("record_types", "Writes records"),
    ("target_folders", "Sets targets for"),
    ("ops_actions", "Operations"),
    ("admin_actions", "Admin"),
)


def person_text(data: JsonObject) -> str:
    """The person's rights as lines, each with the roles that give it alone."""
    roles, together = data["roles"], data["together"]
    assert isinstance(roles, list) and isinstance(together, dict)
    held = [role for role in roles if isinstance(role, dict)]

    def line(label: str, value: str, givers: list[str]) -> str:
        source = ", ".join(givers) or "several roles together"
        return f"{label}: {value} ({source})"

    lines = [f"{data['email']}{' (suspended)' if data['suspended'] else ''}"]
    lines.append(f"Roles: {', '.join(str(role['role']) for role in held) or 'none'}")
    if together["datasets"]:
        lines.append(
            line(
                "Reads datasets",
                f"{together['datasets']} of {data['datasets']}",
                [str(role["role"]) for role in held if role["datasets"]],
            )
        )
    for key, label in RIGHTS:
        lines += [
            line(
                label,
                value,
                [str(role["role"]) for role in held if value in _listed(role, key)],
            )
            for value in _listed(together, key)
        ]
    hidden = _listed(data, "hidden_policy_tags")
    if hidden:
        lines.append(f"Hidden from them: {', '.join(hidden)}")
    attributes = data["attributes"]
    assert isinstance(attributes, dict)
    lines += [
        f"Only these rows: {name} {', '.join(map(str, values))}"
        for name, values in attributes.items()
        if isinstance(values, list)
    ]
    return "\n".join(lines)


def list_roles(*, url: str | None) -> Result:
    """The roles access can be given with, and what each opens by itself."""
    reply = remote_client(url).call("list_access_roles")
    return remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )


def test_address(email: str, *, url: str | None) -> Result:
    client = remote_client(url)
    reply = client.call("access_test", body={"email": email})
    return remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )


def issue_password_link(email: str, *, url: str | None, dry_run: bool) -> Result:
    """Ask the api for a one-time set-password link, which is in this result alone."""
    body: JsonObject = {"email": email}
    validate_request("issue_password_link", body=body)
    if dry_run:
        return proposed({"kind": "password-link", "email": email})
    client = remote_client(url)
    reply = client.call("issue_password_link", body=body)
    result = remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )
    assert isinstance(reply.data, dict)
    result.details.update(
        {
            "applied": True,
            "actor": reply.data["actor"],
            "affected_count": 1,
            "changes": [{"kind": "password_link", "id": reply.data["email"]}],
        }
    )
    return result
