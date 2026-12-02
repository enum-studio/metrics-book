"""Run the real client with synthetic credentials supplied by the API harness."""

import hashlib
import json
import os
import time
from dataclasses import dataclass, field
from pathlib import Path

from metrics_book.output import codes
from metrics_book.output.result import emit, refusing
from metrics_book.remote.client import ApiClient, remote_client
from metrics_book.remote.config import resolve_origin
from metrics_book.remote.key_material import (
    SigningKey,
    client_assertion,
    read_private_key,
)
from metrics_book.remote.results import remote_refusal, remote_result
from metrics_book.remote.transport import Transport

_real_client_assertion = client_assertion


@dataclass
class _ProbeState:
    assertion_digests: set[str] = field(default_factory=set)
    client: ApiClient | None = None


_probe_state = _ProbeState()


def _recording_client_assertion(
    key: SigningKey, client_id: str, token_url: str, *, now: int
) -> str:
    assertion = _real_client_assertion(key, client_id, token_url, now=now)
    _probe_state.assertion_digests.add(
        hashlib.sha256(assertion.encode("ascii")).hexdigest()
    )
    return assertion


def _write_credential_digests() -> None:
    values = set(_probe_state.assertion_digests)
    if _probe_state.client is not None and _probe_state.client.credential is not None:
        values.update(
            hashlib.sha256(value.encode("utf-8")).hexdigest()
            for value in _probe_state.client.credential.sensitive_values
        )
    if not values:
        return
    digest_path = Path.home() / "credential-digests.json"
    digest_path.write_text(json.dumps(sorted(values)), encoding="ascii")
    os.chmod(digest_path, 0o600)


@refusing("authentication probe", codes.REMOTE_CODES)
def command(*, json_output: bool = True) -> None:
    _probe_state.assertion_digests.clear()
    _probe_state.client = None
    import metrics_book.remote.authentication as authentication

    authentication.client_assertion = _recording_client_assertion
    try:
        _command_body(json_output=json_output)
    finally:
        _write_credential_digests()


def _command_body(*, json_output: bool) -> None:
    origin = resolve_origin(None)
    mode = os.environ.get("PROBE_MODE")
    if mode in (
        "wrong_audience",
        "wrong_resource",
        "expired_assertion",
        "assertion_bearer",
    ):
        resource = origin + ("/api/mcp" if mode == "wrong_resource" else "/api/v1")
        key = read_private_key(Path(os.environ["MB_PRIVATE_KEY_FILE"]))
        assertion = _recording_client_assertion(
            key,
            os.environ["MB_CLIENT_ID"],
            origin
            + ("/api/v1" if mode == "wrong_audience" else "/api/auth/oauth2/token"),
            now=int(time.time()) - (120 if mode == "expired_assertion" else 0),
        )
        digest_path = Path.home() / "assertion.digest"
        digest_path.write_text(
            hashlib.sha256(assertion.encode("ascii")).hexdigest(),
            encoding="ascii",
        )
        os.chmod(digest_path, 0o600)
        if mode == "assertion_bearer":
            reply = Transport(origin).request(
                "GET",
                "/api/v1/reports",
                bearer=assertion,
                sensitive_values=(assertion, str(key.private_jwk["d"])),
            )
            raise remote_refusal(
                reply.status_code,
                reply.data,
                sensitive_values=(assertion,),
                request_id=reply.request_id,
            )
        reply = Transport(origin).request(
            "POST",
            "/api/auth/oauth2/token",
            form={
                "grant_type": "client_credentials",
                "client_id": os.environ["MB_CLIENT_ID"],
                "client_assertion_type": (
                    "urn:ietf:params:oauth:client-assertion-type:jwt-bearer"
                ),
                "client_assertion": assertion,
                "scope": "metrics:read",
                "resource": resource,
            },
        )
        raise remote_refusal(
            reply.status_code, reply.data, sensitive_values=(assertion,)
        )
    operation_id = os.environ.get("PROBE_OPERATION", "get_dataset")
    path_parameters = (
        {os.environ.get("PROBE_PARAMETER", "name"): os.environ["PROBE_NAME"]}
        if operation_id in ("get_dataset", "revoke_connection")
        else None
    )
    parameters = {"q": os.environ["PROBE_NAME"]} if operation_id == "search" else None
    client = remote_client(origin)
    _probe_state.client = client
    reply = client.call(
        operation_id,
        path_parameters=path_parameters,
        parameters=parameters,
    )
    credential = client.credential
    if credential is not None:
        digest_path = Path.home() / "credential-digests.json"
        digest_path.write_text(
            json.dumps(
                sorted(
                    {
                        hashlib.sha256(value.encode("utf-8")).hexdigest()
                        for value in credential.sensitive_values
                    }
                )
            ),
            encoding="ascii",
        )
        os.chmod(digest_path, 0o600)
    emit(
        "authentication probe",
        remote_result(
            reply.data, status_code=reply.status_code, request_id=reply.request_id
        ),
        json_output=json_output,
    )


if __name__ == "__main__":
    command(json_output=True)
