import time
from collections.abc import Mapping
from dataclasses import replace
from functools import partial
from typing import IO
from uuid import UUID

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.output.result import Result
from metrics_book.remote import JsonValue
from metrics_book.remote.authentication import (
    Credential,
    access_credential,
    credential_source,
    login_required,
    resolve_credential,
    secrets_credential,
    write_credential,
)
from metrics_book.remote.config import resolve_origin
from metrics_book.remote.contracts import (
    WireReply,
    operation,
    operation_path,
    validate_request,
    validate_response,
)
from metrics_book.remote.results import remote_refusal, remote_result
from metrics_book.remote.store import (
    WriteToken,
    delete_write_token,
    login_lock,
    write_write_token,
)
from metrics_book.remote.transport import Transport

ANONYMOUS_OPERATIONS = frozenset(
    {
        "get_me",
        "search",
        "list_catalog_tree",
        "list_catalog_sources",
        "list_catalog_syncs",
        "get_raw_table_preview",
        "get_raw_table_profile",
        "get_metric",
        "get_metric_values",
        "list_metric_rows",
        "get_dataset",
        "get_term",
        "trace_lineage",
        "list_reports",
        "get_report",
        "get_report_definition",
        "get_report_preview",
        "query",
        "read_query_result",
        "download_query_result",
    }
)


# Writes the api may have done though its answer was lost: their id is kept.
UNCERTAIN_WRITES = frozenset(
    {"ops_enqueue_job", "ops_start_chain", "sync_run", "sync_discard"}
)
ADMIN_CREDENTIAL_OPERATIONS = frozenset(
    {
        "add_service_account_key",
        "revoke_service_account_key",
        "create_service_account_api_key",
        "revoke_service_account_api_key",
        "list_connections",
        "revoke_connection",
    }
)


def _contains_forms(value: object, forms: tuple[str, ...]) -> bool:
    def contains(item: object) -> bool:
        if isinstance(item, str):
            return any(form and form in item for form in forms)
        if isinstance(item, list):
            return any(contains(child) for child in item)
        if isinstance(item, dict):
            return any(contains(key) or contains(child) for key, child in item.items())
        return False

    return contains(value)


class ApiClient:
    def __init__(self, origin: str) -> None:
        self.origin = resolve_origin(origin)
        self.transport = Transport(self.origin)
        self.origin = self.transport.base_url
        self.credential: Credential | None = None
        self._sensitive_values: tuple[str, ...] = ()

    def download(
        self,
        operation_id: str,
        path_parameters: Mapping[str, str],
        sink: IO[bytes],
        parameters: Mapping[str, str | list[str]] | None = None,
    ) -> WireReply:
        return self.call(
            operation_id,
            path_parameters=path_parameters,
            parameters=parameters,
            sink=sink,
        )

    def call(
        self,
        operation_id: str,
        *,
        path_parameters: Mapping[str, str] | None = None,
        parameters: Mapping[str, str | list[str]] | None = None,
        body: JsonValue = None,
        sink: IO[bytes] | None = None,
    ) -> WireReply:
        operation(operation_id, json_response=sink is None)
        operation_path(operation_id, path_parameters)
        validate_request(operation_id, parameters=parameters, body=body)
        if operation_id == "list_secrets":
            self.credential = secrets_credential(self.origin)
            return self._send(
                operation_id, self.credential, path_parameters, parameters, body, sink
            )
        if operation_id == "set_ask_limits":
            self.credential = access_credential(
                self.origin, area="Ask AI limit", scope="limits:write"
            )
            return self._send(
                operation_id, self.credential, path_parameters, parameters, body, sink
            )
        if operation_id in {
            "change_access",
            "issue_password_link",
            "pause_access",
            "resume_access",
            "change_team_curation",
            "set_alert_editors",
            "set_warehouse_resources",
            "reset_warehouse_resources",
            "set_metric_owner",
            "unset_metric_owner",
            "set_person_title",
        }:
            self.credential = access_credential(
                self.origin,
                area=(
                    "curation"
                    if operation_id in {"change_team_curation", "set_alert_editors"}
                    else "warehouse resources"
                    if operation_id
                    in {"set_warehouse_resources", "reset_warehouse_resources"}
                    else "owners"
                    if operation_id in {"set_metric_owner", "unset_metric_owner"}
                    else "titles"
                    if operation_id == "set_person_title"
                    else "access"
                ),
            )
            return self._send(
                operation_id, self.credential, path_parameters, parameters, body, sink
            )
        if (
            operation_id in ADMIN_CREDENTIAL_OPERATIONS
            and (
                self.credential.source
                if self.credential is not None
                else credential_source(self.origin)
            )
            == "device"
        ):
            credential = access_credential(self.origin, area="credential")
            return self._send(
                operation_id, credential, path_parameters, parameters, body, sink
            )
        if (
            self.credential is None
            or (
                self.credential.source == "anonymous"
                and operation_id not in ANONYMOUS_OPERATIONS
            )
            or (
                self.credential.expires_at is not None
                and self.credential.expires_at <= int(time.time()) + 30
            )
        ):
            self.credential = resolve_credential(
                self.origin,
                allow_anonymous=operation_id in ANONYMOUS_OPERATIONS,
            )
        if operation_id not in UNCERTAIN_WRITES or self.credential.source != "device":
            return self._send(
                operation_id, self.credential, path_parameters, parameters, body, sink
            )
        # Spend before sending: a lost reply or interrupted process must not
        # leave a grant available for another rollback or run.
        spends = operation_id == "ops_start_chain" or (
            path_parameters is not None and path_parameters.get("job") == "rollback"
        )
        spent: WriteToken | None = None
        with login_lock(self.origin):
            credential = write_credential(self.origin) or self.credential
            if spends and credential is not self.credential:
                assert credential.expires_at is not None
                assert credential.bearer is not None
                spent = WriteToken(
                    credential.bearer, credential.expires_at, "metrics:read ops:write"
                )
                delete_write_token(self.origin)
        try:
            return self._send(
                operation_id, credential, path_parameters, parameters, body, sink
            )
        except RefusalError as error:
            status = error.details.get("http_status")
            definite = (
                isinstance(status, int) and 400 <= status < 500 and status != 401
            ) or error.details.get("request_may_have_reached_server") is False
            if status == 401 and credential is not self.credential and spent is None:
                self._recover_grant(error, credential, None)
            elif spent is not None and definite:
                self._recover_grant(error, credential, spent)
            raise

    def revoke_unsaved_api_key(self, name: str, key_id: str) -> WireReply:
        parameters = {"name": name, "id": key_id}
        if credential_source(self.origin) != "device":
            return self.call(
                "revoke_service_account_api_key", path_parameters=parameters
            )
        # A confirmed create needs cleanup even inside the ordinary 30-second margin.
        credential = access_credential(
            self.origin, area="credential", minimum_remaining_seconds=0
        )
        return self._send(
            "revoke_service_account_api_key", credential, parameters, None, None, None
        )

    def _recover_grant(
        self, error: RefusalError, used: Credential, spent: WriteToken | None
    ) -> None:
        try:
            with login_lock(self.origin):
                current = write_credential(self.origin)
                if spent is not None:
                    # An approval issued during the POST takes precedence.
                    if current is None:
                        write_write_token(self.origin, spent)
                elif current is not None and current.bearer == used.bearer:
                    delete_write_token(self.origin)
        except (RefusalError, OSError):
            error.details["write_grant_recovery_failed"] = True
            error.refusals[:] = [
                replace(
                    item,
                    suggestion=(item.suggestion or "")
                    + " Local grant recovery failed; "
                    f"run mb logout --url {self.origin}, then request a fresh "
                    f"approval with mb login --scopes ops:write --url {self.origin}.",
                )
                for item in error.refusals
            ]

    def _send(
        self,
        operation_id: str,
        credential: Credential,
        path_parameters: Mapping[str, str] | None,
        parameters: Mapping[str, str | list[str]] | None,
        body: JsonValue,
        sink: IO[bytes] | None,
    ) -> WireReply:
        selected = operation(operation_id, json_response=sink is None)
        path = operation_path(operation_id, path_parameters)
        held = self.credential or credential
        sensitive_values = tuple(
            dict.fromkeys(
                (
                    *self._sensitive_values,
                    *credential.sensitive_values,
                    *held.sensitive_values,
                )
            )
        )
        if sensitive_values != credential.sensitive_values:
            credential = replace(credential, sensitive_values=sensitive_values)
        self._sensitive_values = credential.sensitive_values
        send = (
            self.transport.request
            if sink is None
            else partial(
                self.transport.stream,
                sink=sink,
                byte_cap=5 * 1024 * 1024
                if operation_id in {"get_report_preview", "get_page_preview"}
                # A page read runs at most 40 queries, each one page of rows, and
                # those it splits further hold one row each.
                else 64 * 1024 * 1024
                if operation_id == "read_page"
                else 512 * 1024 * 1024,
                accept_pending=operation_id in {"export_page", "get_page_export"},
                accepted_media_type=(
                    "text/markdown",
                    "application/pdf",
                    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
                )
                if operation_id in {"export_page", "get_page_export"}
                else "image/png"
                if operation_id in {"get_report_preview", "get_page_preview"}
                else "application/x-ndjson"
                if operation_id == "read_page"
                else "text/csv",
                require_report_role=operation_id
                in {"get_report_preview", "get_page_preview"},
                require_preview_metadata=operation_id == "get_page_preview",
            )
        )
        try:
            reply = send(
                selected.method,
                path,
                parameters=parameters,
                json_body=body,
                bearer=credential.bearer,
                sensitive_values=credential.sensitive_values,
            )
        except RefusalError as transport_error:
            transport_error.details["tightened_paths"] = list(held.tightened_paths)
            raise
        if reply.status_code >= 400:
            error = remote_refusal(
                reply.status_code,
                reply.data,
                sensitive_values=credential.sensitive_values,
                request_id=reply.request_id,
            )
            if reply.status_code == 429:
                error.details["retry_after"] = reply.retry_after
            if (
                operation_id in UNCERTAIN_WRITES
                and reply.status_code == 503
                and isinstance(reply.data, dict)
                and reply.data.get("error") == "ops_write_uncertain"
                and reply.data.get("field") == "request_id"
            ):
                value = reply.data.get("value")
                if isinstance(value, str):
                    try:
                        job_request_id = str(UUID(value))
                    except ValueError:
                        job_request_id = None
                    if job_request_id == value:
                        error.details["job_request_id"] = job_request_id
            if reply.status_code == 401:
                if held.source == "anonymous":
                    missing = login_required(self.origin, codes.AUTH_MISSING)
                    missing.details.update(error.details)
                    error = missing
                if held.source == "api_key":
                    suggestion = f"Fix MB_API_KEY for {self.origin} or unset it."
                elif held.source == "key_pair":
                    suggestion = (
                        f"Fix MB_CLIENT_ID and MB_PRIVATE_KEY_FILE for {self.origin} "
                        "or unset them."
                    )
                else:
                    suggestion = (
                        f"mb login --scopes secrets:read --url {self.origin}"
                        if operation_id == "list_secrets"
                        else f"mb login --scopes limits:write --url {self.origin}"
                        if operation_id == "set_ask_limits"
                        else f"mb login --scopes access:write --url {self.origin}"
                        if operation_id
                        in {
                            "change_access",
                            "issue_password_link",
                            "pause_access",
                            "resume_access",
                            "change_team_curation",
                            "set_alert_editors",
                            "set_warehouse_resources",
                            "reset_warehouse_resources",
                            "set_metric_owner",
                            "unset_metric_owner",
                            "set_person_title",
                            *ADMIN_CREDENTIAL_OPERATIONS,
                        }
                        else f"Run mb login --url {self.origin}."
                    )
                original = error.refusals[0]
                error.refusals[0] = Refusal(
                    original.code,
                    original.field,
                    original.value,
                    original.rule,
                    suggestion,
                )
            error.details["tightened_paths"] = list(held.tightened_paths)
            raise error
        if sink is not None and reply.status_code != 202:
            return reply
        try:
            validate_response(operation_id, reply.status_code, reply.data)
            contains_credential = _contains_forms(
                reply.data, credential.redaction_forms
            )
        except RecursionError:
            error = refuse(
                codes.REMOTE_PROTOCOL,
                "The successful response exceeds the supported nesting depth.",
                field="response",
                suggestion="Check the deployment and CLI versions before retrying.",
            )
            error.details.update(
                remote_refusal(
                    reply.status_code,
                    None,
                    sensitive_values=credential.sensitive_values,
                    request_id=reply.request_id,
                ).details
            )
            error.details["tightened_paths"] = list(held.tightened_paths)
            raise error from None
        except RefusalError as error:
            error.details.update(
                remote_refusal(
                    reply.status_code,
                    reply.data,
                    sensitive_values=credential.sensitive_values,
                    request_id=reply.request_id,
                ).details
            )
            if (
                operation_id in UNCERTAIN_WRITES
                and reply.status_code == 202
                and isinstance(reply.data, dict)
            ):
                value = reply.data.get("request_id")
                if isinstance(value, str):
                    try:
                        canonical = str(UUID(value))
                    except ValueError:
                        canonical = None
                    if canonical == value:
                        error.details["job_request_id"] = canonical
            raise
        if contains_credential:
            protocol_error = refuse(
                codes.REMOTE_PROTOCOL,
                "The successful response contained credential material.",
                field="response",
                suggestion="Check the deployment and CLI versions before retrying.",
            )
            protocol_error.details.update(
                remote_refusal(
                    reply.status_code,
                    None,
                    sensitive_values=credential.sensitive_values,
                    request_id=reply.request_id,
                ).details
            )
            protocol_error.details["tightened_paths"] = list(held.tightened_paths)
            raise protocol_error
        return reply


def remote_client(url: str | None) -> ApiClient:
    return ApiClient(resolve_origin(url))


def execute_read(
    operation_id: str,
    *,
    url: str | None,
    path_parameters: Mapping[str, str] | None = None,
    parameters: Mapping[str, str | list[str]] | None = None,
) -> Result:
    if operation(operation_id).method != "GET":
        raise refuse(
            codes.USAGE,
            "execute_read requires a GET operation.",
            field="operation_id",
            suggestion="Use ApiClient.call for a changing operation or POST query.",
            exit_code=2,
        )
    client = remote_client(url)
    reply = client.call(
        operation_id, path_parameters=path_parameters, parameters=parameters
    )
    result = remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )
    if client.credential is not None:
        result.details["tightened_paths"] = list(client.credential.tightened_paths)
    return result
