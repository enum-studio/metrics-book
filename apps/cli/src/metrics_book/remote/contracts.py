"""Decode the API wire shapes from the contract shipped in this package."""

import json
import math
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from functools import cache
from typing import Literal
from urllib.parse import quote

from jsonschema import Draft202012Validator
from referencing import Registry, Resource
from referencing.jsonschema import DRAFT202012

from metrics_book.assets.public_documents import OPENAPI, public_document
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.remote import JsonObject as JsonObject
from metrics_book.remote import JsonValue as JsonValue

type HttpMethod = Literal["GET", "POST", "PUT", "PATCH", "DELETE"]


@dataclass(frozen=True)
class Operation:
    operation_id: str
    method: HttpMethod
    path: str


@dataclass(frozen=True)
class WireReply:
    status_code: int
    data: JsonValue = field(repr=False)
    request_id: str | None
    retry_after: str | None
    report_role: str | None = None
    rendered_at: str | None = None
    git_sha: str | None = None


_ALLOWED = {
    "get_quality",
    "get_page",
    "read_page",
    "export_page",
    "get_page_export",
    "test_alert",
    "preview_alert",
    "list_alert_recipients",
    "find_alert_recipient",
    "list_personal_alerts",
    "create_personal_alert",
    "create_team_alert",
    "update_team_alert",
    "delete_team_alert",
    "team_alert_history",
    "mute_team_alert",
    "list_alert_editors",
    "set_alert_editors",
    "remove_personal_alert",
    "reset_personal_alert",
    "set_personal_alert_limit",
    "reset_team_alert",
    "get_ask_limits",
    "set_ask_limits",
    "get_warehouse_resources",
    "set_warehouse_resources",
    "reset_warehouse_resources",
    "get_notification_settings",
    "set_notification_settings",
    "list_notifications",
    "read_notification",
    "read_notifications",
    "count_notifications",
    "run_action",
    "get_action_limits",
    "get_action_send",
    "continue_action_send",
    "get_request",
    "list_action_sends",
    "read_sync_review",
    "list_syncs",
    "sync_status",
    "sync_run",
    "sync_discard",
    "list_people",
    "get_person_access",
    "access_test",
    "list_access_assignments",
    "list_access_invitations",
    "list_access_roles",
    "list_action_rights",
    "get_person_actions",
    "list_role_assistants",
    "get_person_assistants",
    "change_access",
    "preview_access_change",
    "issue_password_link",
    "list_access_pauses",
    "pause_access",
    "resume_access",
    "change_team_curation",
    "get_metric_owners",
    "list_metric_owners",
    "set_metric_owner",
    "unset_metric_owner",
    "set_person_title",
    "follow_metric",
    "unfollow_metric",
    "list_metric_follows",
    "get_curated_team",
    "get_own_home",
    "list_curated_teams",
    "list_catalog_tree",
    "list_catalog_sources",
    "list_catalog_syncs",
    "get_raw_table_preview",
    "get_raw_table_profile",
    "search",
    "get_metric",
    "get_metric_values",
    "list_metric_rows",
    "my_metrics",
    "get_goals",
    "get_dataset",
    "get_term",
    "trace_lineage",
    "get_model_sql",
    "get_model_tests",
    "get_model_preview",
    "get_model_profile",
    "request_model_profile",
    "query",
    "read_query_result",
    "download_query_result",
    "list_reports",
    "get_report",
    "get_report_definition",
    "get_report_preview",
    "get_page_preview",
    "list_records",
    "find_records",
    "get_record_history",
    "list_connections",
    "revoke_connection",
    "add_service_account_key",
    "revoke_service_account_key",
    "create_service_account_api_key",
    "revoke_service_account_api_key",
    "ops_top",
    "ops_usage",
    "ops_run",
    "ops_queries",
    "ops_diff",
    "ops_doctor",
    "ops_whoami",
    "ops_check",
    "ops_disk_report",
    "ops_enqueue_job",
    "ops_request",
    "ops_chain",
    "ops_start_chain",
    "ops_rollback_current",
    "read_audit",
    "list_secrets",
    "list_pins",
    "add_pin",
    "remove_pin",
    "list_saved",
    "create_saved_folder",
    "update_saved_folder",
    "delete_saved_folder",
    "restore_saved_folder",
    "save_item",
    "remove_saved_item",
    "list_questions",
    "list_resource_answers",
    "get_question",
    "ask_question",
    "answer_question",
    "verify_answer",
    "unverify_answer",
    "request_question_docs",
    "close_question_docs",
    "get_usage",
    "list_usage",
    "get_usage_report",
}


# A dimension is a field name, often qualified: narrow.orders.country.
WHERE_KEY = r"^where\.[a-z][a-z0-9_]*$"
NARROW_KEY = r"^narrow\.[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$"


def _protocol() -> RefusalError:
    return refuse(
        codes.REMOTE_PROTOCOL,
        "The reply does not match the API wire contract.",
        field="response",
        suggestion="Check the CLI and deployment versions before retrying.",
    )


def _usage(field: str, rule: str, suggestion: str = "Fix this field.") -> RefusalError:
    return refuse(codes.USAGE, rule, field=field, suggestion=suggestion, exit_code=2)


def json_value(value: object) -> JsonValue:
    if value is None or isinstance(value, str | bool | int):
        return value
    if isinstance(value, float) and math.isfinite(value):
        return value
    if isinstance(value, list):
        return [json_value(item) for item in value]
    if isinstance(value, dict):
        result: JsonObject = {}
        for key, item in value.items():
            if not isinstance(key, str):
                raise _protocol()
            result[key] = json_value(item)
        return result
    raise _protocol()


# A malformed bundled document is a packaging bug, not remote input.
def _object(value: JsonValue) -> JsonObject:
    assert isinstance(value, dict)
    return value


def _check_local_references(value: JsonValue) -> None:
    if isinstance(value, dict):
        if "$ref" in value:
            reference = value["$ref"]
            if not isinstance(reference, str) or not reference.startswith("#/"):
                raise _protocol()
        for child in value.values():
            _check_local_references(child)
    elif isinstance(value, list):
        for child in value:
            _check_local_references(child)


@cache
def _document() -> JsonObject:
    resource = public_document(OPENAPI)
    document = _object(json_value(json.loads(resource.read_text())))
    _check_local_references(document)
    return document


@cache
def _registry() -> Registry[JsonValue]:
    resource = Resource.from_contents(_document(), default_specification=DRAFT202012)
    # The default retrieve callback refuses every URI outside this resource.
    registry: Registry[JsonValue] = Registry()
    registered: Registry[JsonValue] = registry.with_resource("", resource)
    return registered


@cache
def _operations() -> dict[str, tuple[Operation, JsonObject]]:
    result: dict[str, tuple[Operation, JsonObject]] = {}
    verbs: dict[str, HttpMethod] = {
        "get": "GET",
        "post": "POST",
        "put": "PUT",
        "patch": "PATCH",
        "delete": "DELETE",
    }
    for path, methods in _object(_document()["paths"]).items():
        for method, definition in _object(methods).items():
            entry = _object(definition)
            name = entry["operationId"]
            if isinstance(name, str) and name in _ALLOWED:
                result[name] = (Operation(name, verbs[method], path), entry)
    assert result.keys() == _ALLOWED
    return result


def operation(operation_id: str, *, json_response: bool = False) -> Operation:
    if operation_id not in _ALLOWED:
        raise _usage(
            "operation_id",
            "Use a packaged CLI operation.",
            "Choose an operation from mb --help.",
        )
    selected, definition = _operations()[operation_id]
    # A reply without a body, such as a 204, has no content to declare.
    if json_response and any(
        "application/json" not in _object(_object(reply)["content"])
        for status, reply in _object(definition["responses"]).items()
        if status.startswith("2") and "content" in _object(reply)
    ):
        raise _usage("operation_id", "Use a download sink for this operation.")
    return selected


def _definition(operation_id: str) -> JsonObject:
    operation(operation_id)
    return _operations()[operation_id][1]


def _parameters(entry: JsonObject, location: str) -> dict[str, JsonObject]:
    parameters = entry.get("parameters", [])
    assert isinstance(parameters, list)
    result: dict[str, JsonObject] = {}
    for parameter in parameters:
        item = _object(parameter)
        name = item["name"]
        assert isinstance(name, str)
        if item["in"] == location:
            result[name] = item
    return result


def _validate(
    schema: JsonObject, value: JsonValue, field: str, *, request: bool
) -> None:
    rooted = {"components": _document()["components"], **schema}
    error = next(
        Draft202012Validator(rooted, registry=_registry()).iter_errors(value), None
    )
    if error is None:
        return
    if not request:
        raise _protocol()
    properties = _object(schema.get("properties", {}))
    path = list(error.absolute_path)
    if path and isinstance(path[0], str) and path[0] in properties:
        field = path[0]
    if error.validator == "required" and isinstance(value, dict):
        missing = [name for name in error.validator_value if name not in value]
        if missing:
            field = missing[0]
    constraint = json.dumps(error.validator_value)
    raise _usage(field, f"Satisfy OpenAPI {error.validator}: {constraint}.")


def operation_path(
    operation_id: str, path_parameters: Mapping[str, str] | None = None
) -> str:
    selected = operation(operation_id)
    expected = _parameters(_definition(operation_id), "path")
    supplied = dict(path_parameters or {})
    if supplied.keys() != expected.keys():
        raise _usage(
            "path_parameters",
            "Supply exactly the operation's path keys.",
            f"Supply these keys: {', '.join(expected) or '(none)'}.",
        )
    replacements: dict[str, str] = {}
    for name, value in supplied.items():
        _validate(_object(expected[name]["schema"]), value, name, request=True)
        segments = value.split("/") if name in ("path", "key") else [value]
        if (
            any(segment in ("", ".", "..") for segment in segments)
            or "\\" in value
            or "\x00" in value
            or value.startswith("/")
            or re.match(r"^[A-Za-z]:/", value)
        ):
            raise _usage(
                name,
                "Refuse empty segments, traversal, absolute paths, backslashes or NUL.",
                "Use a resource name or report path such as sales/daily.html.",
            )
        try:
            replacements[name] = "/".join(
                quote(segment, safe="") for segment in segments
            )
        except UnicodeError:
            raise _usage(
                name,
                "Use well-formed Unicode text.",
                "Replace invalid characters and retry.",
            ) from None
    return re.sub(r"\{([^}]+)\}", lambda match: replacements[match[1]], selected.path)


def validate_request(
    operation_id: str,
    *,
    parameters: Mapping[str, str | list[str]] | None = None,
    body: JsonValue = None,
) -> None:
    entry = _definition(operation_id)
    expected = _parameters(entry, "query")
    properties: JsonObject = {name: p["schema"] for name, p in expected.items()}
    query_schema: JsonObject = {
        "type": "object",
        "properties": properties,
        "additionalProperties": False,
        "required": [name for name, p in expected.items() if p.get("required") is True],
    }
    if operation_id == "find_records":
        query_schema["patternProperties"] = {
            WHERE_KEY: {"type": "string", "minLength": 1, "maxLength": 256}
        }
    if operation_id == "list_records":
        # One narrow.<dimension>=<value> key per narrowed dimension.
        query_schema["patternProperties"] = {
            NARROW_KEY: {"type": "string", "minLength": 1, "maxLength": 1024}
        }
    values: JsonObject = {
        key: json_value(value) for key, value in (parameters or {}).items()
    }
    for name, value in list(values.items()):
        if (
            name in properties
            and _object(properties[name]).get("type") == "boolean"
            and value in ("true", "false")
        ):
            values[name] = value == "true"
        if name in properties and _object(properties[name]).get("type") == "integer":
            try:
                if not isinstance(value, str) or not re.fullmatch(
                    r"[+-]?[0-9]+", value
                ):
                    raise ValueError
                values[name] = int(value)
            except ValueError:
                raise _usage(
                    name, "Use integer text within the documented bounds."
                ) from None
    _validate(query_schema, values, "parameters", request=True)
    request_body = entry.get("requestBody")
    if request_body is None:
        if body is not None:
            raise _usage("body", "This operation has no body.", "Omit the body.")
    else:
        definition = _object(request_body)
        if body is not None or definition.get("required") is True:
            schema = _object(
                _object(_object(definition["content"])["application/json"])["schema"]
            )
            _validate(schema, body, "body", request=True)


def validate_response(operation_id: str, status_code: int, data: JsonValue) -> None:
    """Validate documented replies; leave unknown errors to status-based refusal.

    Undocumented error bodies, including proxy HTML, are ignored so
    ``remote_refusal`` can map the status. Undocumented success statuses are
    protocol failures.
    """
    responses = _object(_definition(operation_id)["responses"])
    response = responses.get(str(status_code))
    if response is None:
        if status_code < 400:
            raise _protocol()
        return
    content = _object(response).get("content")
    if content is not None:
        schema = _object(_object(_object(content)["application/json"])["schema"])
        _validate(schema, data, "response", request=False)
    elif status_code < 400:
        raise _protocol()
