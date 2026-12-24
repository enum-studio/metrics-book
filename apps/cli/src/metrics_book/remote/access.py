import json
import string
from collections.abc import Callable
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
    suggestion: str = "Use a JSON object whose values are string arrays or numbers.",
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


def preview_change(change: JsonObject, *, url: str | None) -> Result:
    """What the deployment says the change would open. It changes nothing."""
    validate_request("preview_access_change", body=change)
    reply = remote_client(url).call("preview_access_change", body=change)
    return remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )


def _opens(rows: list[JsonObject]) -> list[str]:
    """One line for each permission, in the api's order: sensitive ones first."""
    lines = []
    for row in rows:
        marks = [word for word in ("sensitive", "writes") if row[word]]
        lines.append(
            f"  opens {row['app_label']}: {row['label']}"
            f"{f' ({", ".join(marks)})' if marks else ''}"
        )
    return lines


def preview_text(data: JsonObject) -> str:
    """A refusal or the suspension that avoids it, who gains what, and who is told."""
    lines = []
    refused = data["refused"]
    if isinstance(refused, dict):
        lines.append(f"Refused ({refused['code']}): {refused['message']}")
    suspended = data["suspended"]
    if isinstance(suspended, dict):
        lines.append(str(suspended["message"]))
    for person in _rows(data, "people"):
        name = person["name"]
        who = person["email"] if name is None else f"{name} <{person['email']}>"
        if person["id"] is None:
            who = f"{who}, once they sign in"
        roles = [
            f"{sign}{role['role']}"
            for sign, key in (("+", "roles_added"), ("-", "roles_removed"))
            for role in _rows(person, key)
        ]
        lines.append(f"{who}: {', '.join(roles) or 'same roles'}")
        lines += _opens(_rows(person, "opens")) or ["  opens nothing more in the apps"]
    if not lines:
        lines.append("Nobody's roles or values change now.")
    if data["complete"] is False:
        lines.append("More people change than are listed.")
    if data["later"] is not None:
        lines.append("Whoever signs in later and matches the rule:")
        lines += _opens(_rows(data, "later")) or ["  opens nothing in the apps"]
    for told in _rows(data, "told"):
        owner = told["owner"]
        assert isinstance(owner, dict)
        who = owner["name"] or owner["email"]
        when = "" if told["now"] else " once somebody signs in with it"
        lines.append(
            f"{who} owns {told['app_label']} and is told{when}."
            if told["has_account"]
            else f"{who} owns {told['app_label']} and has no account here, "
            "so nobody is told. The audit records it."
        )
    return "\n".join(lines)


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


# As the database folds an address (access_fold): ASCII letters only, so two
# addresses it keeps apart are never taken for one.
_FOLD = str.maketrans(string.ascii_uppercase, string.ascii_lowercase)


def _fold(email: str) -> str:
    return email.translate(_FOLD)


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
                and _fold(email) == _fold(person)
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


def list_action_rights(*, url: str | None) -> Result:
    """Each action, and what each role may do with it."""
    reply = remote_client(url).call("list_action_rights")
    return remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )


def person_actions(person: str, *, url: str | None) -> Result:
    """What one person may do with each action now."""
    client = remote_client(url)
    reply = client.call(
        "get_person_actions", path_parameters={"id": person_id(client, person)}
    )
    return remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )


def _rows(data: JsonObject, key: str) -> list[JsonObject]:
    rows = data[key]
    assert isinstance(rows, list)
    return [row for row in rows if isinstance(row, dict)]


def _action_head(action: JsonObject) -> str:
    services = _listed(action, "services")
    return f"{action['label']}{f' ({", ".join(services)})' if services else ''}"


def action_rights_text(data: JsonObject) -> str:
    """Each action with a line for each role, in the api's own words and order."""
    lines = []
    for action in _rows(data, "actions"):
        lines.append(_action_head(action))
        for role in _rows(action, "roles"):
            who = "Everyone signed in" if role["everyone"] else str(role["role"])
            people = "1 person" if role["people"] == 1 else f"{role['people']} people"
            totals = ", ".join(
                f"{total['amount']} {total['span']}"
                if total["span"] is not None
                else str(total["amount"])
                for total in _rows(role, "in_total")
            )
            lines.append(
                f"  {who}, {people}. On: {role['on']}. "
                f"Each time: {role['each_time']}. In total: {totals}."
            )
            if role["reads_data"] is False:
                lines.append("    Needs another role that may read its data.")
    return "\n".join(lines) or "The project has no actions."


def person_actions_text(data: JsonObject) -> str:
    """The person's roles and values, then a line for each action."""
    lines = [f"{data['email']}{' (suspended)' if data['suspended'] else ''}"]
    lines.append(f"Roles: {', '.join(_listed(data, 'roles')) or 'none'}")
    held = data["attributes"]
    assert isinstance(held, dict)
    lines += [
        f"{name}: {', '.join(map(str, value)) if isinstance(value, list) else value}"
        for name, value in sorted(held.items())
    ]
    for action in _rows(data, "actions"):
        through = _listed(action, "through")
        by = f" (through {', '.join(through)})" if through else ""
        lines.append(f"{_action_head(action)}: {action['text']}{by}")
    return "\n".join(lines)


def _listed(rights: JsonObject, key: str) -> list[str]:
    values = rights[key]
    assert isinstance(values, list)
    return [str(value) for value in values]


# What a person reads for each list of a role's rights, in the page's order.
RIGHTS = (
    ("policy_tags", "Sees hidden values"),
    ("pages", "Opens pages"),
    ("reports", "Opens reports"),
    ("actions", "Runs actions"),
    ("record_types", "Writes records"),
    ("target_folders", "Sets targets for"),
    ("ops_actions", "Operations"),
    ("admin_actions", "Admin"),
)


def _domain_count(rights: JsonObject, domain: str) -> int | None:
    """How many datasets of a restricted domain these rights open. None where
    the api does not count them, as one before 0.5.25."""
    counts = rights.get("restricted_domain_datasets")
    if not isinstance(counts, dict):
        return None
    return int(str(counts.get(domain, 0)))


def _unnamed(rights: JsonObject) -> int:
    """The restricted datasets of no domain: those no domain's count holds. 0
    where the api does not count domains."""
    counts = rights.get("restricted_domain_datasets")
    if not isinstance(counts, dict):
        return 0
    return int(str(rights["restricted_datasets"])) - sum(
        int(str(count)) for count in counts.values()
    )


def _domain_lines(
    data: JsonObject,
    together: JsonObject,
    held: list[JsonObject],
    line: Callable[[str, str, list[str]], str],
) -> list[str]:
    """Each restricted domain, with how many of its datasets where not all open,
    and apart the restricted datasets that declare no domain."""
    lines = []
    for domain in _listed(together, "restricted_domains"):
        opens = _domain_count(together, domain)
        total = _domain_count(data, domain)
        listed = [r for r in held if domain in _listed(r, "restricted_domains")]
        # A role that opens all they do gives it alone; else each gives a part.
        alone = [r for r in listed if _domain_count(r, domain) == opens]
        part = opens is not None and total is not None and opens < total
        value = f"{domain}, {opens} of {total} datasets" if part else domain
        givers = [str(r["role"]) for r in alone or listed]
        lines.append(line("Reads restricted data", value, givers))
    unnamed = _unnamed(together)
    if unnamed > 0:
        total = _unnamed(data)
        of = f" of {total}" if unnamed < total else ""
        noun = "dataset" if max(unnamed, total) == 1 else "datasets"
        alone = [r for r in held if _unnamed(r) == unnamed]
        givers = [str(r["role"]) for r in alone or held if _unnamed(r) > 0]
        value = f"{unnamed}{of} {noun} without a domain"
        lines.append(line("Reads restricted data", value, givers))
    return lines


def person_text(data: JsonObject) -> str:
    """The person's rules, then their rights, each with the roles that give it alone."""
    roles, together = data["roles"], data["together"]
    assert isinstance(roles, list) and isinstance(together, dict)
    held = [role for role in roles if isinstance(role, dict)]
    unnamed = (
        "a role past the first ones listed, or several together"
        if data["truncated"]
        else "several roles together"
    )

    def line(label: str, value: str, givers: list[str]) -> str:
        return f"{label}: {value} ({', '.join(givers) or unnamed})"

    lines = [f"{data['email']}{' (suspended)' if data['suspended'] else ''}"]
    lines.append(f"Roles: {', '.join(str(role['role']) for role in held) or 'none'}")
    rules = data["assignments"]
    assert isinstance(rules, list)
    lines += [_rule_text(rule) for rule in rules if isinstance(rule, dict)]
    if together["datasets"]:
        lines.append(
            line(
                "Reads datasets",
                f"{together['datasets']} of {data['datasets']}",
                [str(role["role"]) for role in held if role["datasets"]],
            )
        )
    lines += _domain_lines(data, together, held, line)
    unread = (
        _listed(data, "unread_target_folders")
        if "unread_target_folders" in data
        else []
    )

    def said(key: str, value: str) -> str:
        # A folder's targets are what the policies let them set. The write also
        # refuses a metric whose value they cannot see.
        if key != "target_folders":
            return value
        waits = ", once they can read its data" if value in unread else ""
        return f"{value}{waits}, except for metrics whose values they cannot see"

    for key, label in RIGHTS:
        lines += [
            line(
                label,
                said(key, value),
                [str(role["role"]) for role in held if value in _listed(role, key)],
            )
            for value in _listed(together, key)
        ]
    if together["secrets"]:
        lines.append(
            line(
                "Opens",
                "the Secrets section",
                [str(role["role"]) for role in held if role["secrets"]],
            )
        )
    hidden = _listed(data, "hidden_policy_tags")
    if hidden:
        lines.append(f"Hidden from them: {', '.join(hidden)}")
    limits = data["row_limits"]
    assert isinstance(limits, list)
    lines += [
        f"Only these rows: {limit['attribute']} "
        f"{', '.join(_listed(limit, 'values')) or 'has no value, so no row'} "
        f"(in {', '.join(_listed(limit, 'datasets'))})"
        for limit in limits
        if isinstance(limit, dict)
    ]
    lines += _number_lines(data, [rule for rule in rules if isinstance(rule, dict)])
    return "\n".join(lines)


def _number_lines(data: JsonObject, rules: list[JsonObject]) -> list[str]:
    """Each number the person was given, the most they may, with the rules that give
    the one that holds. A name that is a list in another rule holds none, which must
    not read as no limit."""
    held = data["attributes"]
    assert isinstance(held, dict)
    given: dict[str, list[tuple[object, str]]] = {}
    for rule in rules:
        attributes = rule.get("attributes")
        for name, value in attributes.items() if isinstance(attributes, dict) else ():
            given.setdefault(name, []).append(
                (value, f"{_rule_for(rule)}, {rule['id']}")
            )

    def line(name: str, said: str, givers: list[str]) -> str:
        return f"At most: {name} {said}{f' ({"; ".join(givers)})' if givers else ''}"

    lines = []
    for name in sorted({*held, *given}):
        value, giving = held.get(name), given.get(name, [])
        if isinstance(value, int | float):
            givers = [who for each, who in giving if each == value]
            lines.append(line(name, str(value), givers))
        elif name not in held and any(isinstance(v, int | float) for v, _ in giving):
            said = (
                "has no value, a number in one rule and a list in another, so a "
                "policy that needs it refuses"
            )
            lines.append(line(name, said, [who for _, who in giving]))
    return lines


def _rule_for(rule: JsonObject) -> str:
    return (
        "this address"
        if rule["email"] is not None
        else f"everyone at {rule['domain']}"
        if rule["domain"] is not None
        else f"group {rule['idp_group']}"
    )


def _rule_text(rule: JsonObject) -> str:
    roles = ", ".join(_listed(rule, "roles"))
    return f"Rule for {_rule_for(rule)}: {roles} ({rule['id']})"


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


def list_pauses(*, url: str | None) -> Result:
    """The apps and connections a person can pause, and what is paused."""
    reply = remote_client(url).call("list_access_pauses")
    return remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )


def set_paused(
    kind: str,
    name: str,
    *,
    hold: bool,
    url: str | None,
    dry_run: bool,
    reason: str | None = None,
) -> Result:
    """Pause or resume one name. One that is already so answers the same."""
    body: JsonObject | None = None if reason is None else {"reason": reason}
    if dry_run:
        change: JsonObject = {"kind": "pause" if hold else "resume", kind: name}
        return proposed(change if body is None else {**change, **body})
    reply = remote_client(url).call(
        "pause_access" if hold else "resume_access",
        path_parameters={"kind": kind, "name": name},
        body=body,
    )
    return remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )


def pauses_text(data: JsonObject) -> str:
    """Each app, then each connection: who paused it, and what a connection carries."""
    lines = []
    for kind, rows in (
        ("app", _rows(data, "apps")),
        ("connection", _rows(data, "connections")),
    ):
        lines += [f"{kind} {row['name']}: {_shown(row)}" for row in rows]
    return "\n".join(lines) or "The project has no apps and no connections."


def _paused(row: JsonObject) -> str:
    held = row["paused"]
    if not isinstance(held, dict):
        return "not paused"
    by = held["by"]
    assert isinstance(by, dict)
    who = by["email"] if by["name"] is None else f"{by['name']} <{by['email']}>"
    why = "" if held["reason"] is None else f", reason: {held['reason']}"
    return f"paused by {who} at {held['at']}{why}"


def _shown(row: JsonObject) -> str:
    parts = [_paused(row)]
    if row["waiting"]:
        parts.append(f"waiting sends: {row['waiting']}")
    if "host" in row:
        actions = row["actions"]
        assert isinstance(actions, list)
        parts.append(f"host: {row['host']}")
        parts.append(f"actions: {', '.join(map(str, actions)) or 'none'}")
    return "; ".join(parts)


def paused_text(kind: str, data: JsonObject) -> str:
    return f"{kind} {data['name']}: {_shown(data)}"
