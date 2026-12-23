"""Send one request to an explicitly selected deployment, without retries.

The 60 s streaming limit is checked between chunks. A blocked read can add
its 30 s timeout; this is not a strict total wall-clock deadline.
"""

import ipaddress
import json
import re
import ssl
import unicodedata
from collections.abc import Mapping
from pathlib import Path
from time import monotonic
from typing import IO
from urllib.parse import unquote, urlencode, urlsplit

import httpx

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.remote.contracts import (
    HttpMethod,
    JsonValue,
    WireReply,
    _operations,
    json_value,
)
from metrics_book.remote.results import remote_refusal
from metrics_book.secrets.redact import written_forms

MAX_BODY_BYTES = 1_048_576
MAX_URL_LENGTH = 2_048
MAX_RESPONSE_BYTES = 32 * 1024 * 1024
TIMEOUT = httpx.Timeout(connect=5, read=30, write=30, pool=30)
_AUTH_PATHS = {"/api/auth/device/code", "/api/auth/oauth2/token"}
COMPILED_VERIFY_PATHS = ssl.get_default_verify_paths()


def _usage(field: str, rule: str, suggestion: str) -> RefusalError:
    error = refuse(codes.USAGE, rule, field=field, suggestion=suggestion, exit_code=2)
    error.details["request_may_have_reached_server"] = False
    return error


def _origin_error() -> RefusalError:
    error = refuse(
        codes.REMOTE_URL,
        "--url requires HTTPS or literal HTTP loopback, without credentials.",
        field="--url",
        suggestion="Use --url https://deployment.example without a path or query.",
        exit_code=2,
    )
    error.details["request_may_have_reached_server"] = False
    return error


def normalize_origin(value: str) -> str:
    if any(c.isspace() or not c.isprintable() for c in value) or any(
        c in value for c in "?#@\\%"
    ):
        raise _origin_error()
    try:
        parsed = urlsplit(value)
        hostname, port = parsed.hostname, parsed.port
        if (
            parsed.scheme not in ("https", "http")
            or not hostname
            or parsed.path not in ("", "/")
            or parsed.netloc.endswith(":")
            or port == 0
        ):
            raise _origin_error()
        if ":" in hostname:
            if not re.fullmatch(r"\[[0-9A-Fa-f:.]+\](?::[0-9]+)?", parsed.netloc):
                raise _origin_error()
            host = f"[{ipaddress.IPv6Address(hostname).compressed}]"
        else:
            host = hostname.encode("idna").decode("ascii").lower()
            if not re.fullmatch(r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9.])?", host):
                raise _origin_error()
        if parsed.scheme == "http" and host not in ("localhost", "127.0.0.1", "[::1]"):
            raise _origin_error()
        suffix = (
            ""
            if port in (None, 443 if parsed.scheme == "https" else 80)
            else f":{port}"
        )
        return f"{parsed.scheme}://{host}{suffix}"
    except (ValueError, UnicodeError):
        raise _origin_error() from None


def _path(method: HttpMethod, path: str) -> None:
    if (
        not path.startswith("/")
        or path.startswith("//")
        or any(c.isspace() or not c.isascii() or not c.isprintable() for c in path)
        or any(c in path for c in "?#\\")
    ):
        raise _usage(
            "path",
            "Use a fixed API operation path without raw controls or URL syntax.",
            "Use operation_path or the fixed device-code or token endpoint.",
        )
    matches = any(
        method == selected.method and _matches_path(selected.path, path)
        for selected, _definition in _operations().values()
    )
    auth_match = method == "POST" and path in _AUTH_PATHS
    if not matches and not auth_match:
        raise _usage(
            "path",
            "Use a packaged API operation or fixed auth endpoint method and path.",
            "Use operation_path or the fixed device-code or token endpoint.",
        )


def _matches_path(template: str, path: str) -> bool:
    pieces = re.split(r"(\{[^}]+\})", template)
    names: list[str] = []
    pattern_parts: list[str] = []
    for piece in pieces:
        if piece.startswith("{"):
            name = piece[1:-1]
            names.append(name)
            pattern_parts.append(
                f"(?P<p{len(names)}>.+?)"
                if name in ("path", "key")
                else f"(?P<p{len(names)}>[^/]+)"
            )
        else:
            pattern_parts.append(re.escape(piece))
    match = re.fullmatch("^" + "".join(pattern_parts) + "$", path)
    if match is None:
        return False
    for index, _name in enumerate(names, start=1):
        try:
            value = unquote(match.group(f"p{index}"), errors="strict")
        except UnicodeDecodeError:
            return False
        if not value or any(
            unicodedata.category(character) == "Cc" for character in value
        ):
            return False
        if any(segment in ("", ".", "..") for segment in value.split("/")):
            return False
    return True


def _tls_context() -> ssl.SSLContext:
    roots = COMPILED_VERIFY_PATHS
    cafile = roots.openssl_cafile
    capath = roots.openssl_capath
    file_exists = bool(cafile and Path(cafile).is_file())
    directory_exists = bool(capath and Path(capath).is_dir())
    checked = f"compiled OpenSSL CA file {cafile!r} and CA directory {capath!r}"
    if not file_exists and not directory_exists:
        error = refuse(
            codes.REMOTE_NETWORK,
            f"No system CA roots are available in {checked}.",
            field="request",
            suggestion="Install the system CA certificates and retry.",
        )
        error.details["request_may_have_reached_server"] = False
        raise error
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.check_hostname = True
    context.verify_mode = ssl.CERT_REQUIRED
    try:
        context.load_verify_locations(
            cafile=cafile if file_exists else None,
            capath=capath if directory_exists else None,
        )
    except (OSError, ssl.SSLError):
        error = refuse(
            codes.REMOTE_NETWORK,
            f"System CA roots could not be loaded from {checked}.",
            field="request",
            suggestion="Install the system CA certificates and retry.",
        )
        error.details["request_may_have_reached_server"] = False
        raise error from None
    return context


def verified_tls() -> ssl.SSLContext:
    """The TLS checks of every call to the stack, for other clients of the CLI."""
    return _tls_context()


def _remote_error(
    code: str,
    *,
    status_code: int | None = None,
    request_id: str | None = None,
    sensitive_values: tuple[str, ...] = (),
    request_may_have_reached_server: bool | None = None,
    budget_exhausted: bool = False,
) -> RefusalError:
    network = code == codes.REMOTE_NETWORK
    error = refuse(
        code,
        "The 60 s request budget was reached."
        if budget_exhausted
        else "The deployment could not complete the request."
        if network
        else "The deployment returned an unusable reply.",
        field="request" if network else "response",
        suggestion="Check the deployment before retrying; a write may have completed."
        if network
        else "Check the deployment and CLI versions before retrying.",
    )
    if status_code is not None:
        error.details.update(
            remote_refusal(
                status_code,
                None,
                sensitive_values=sensitive_values,
                request_id=request_id,
            ).details
        )
    error.details["request_may_have_reached_server"] = (
        status_code is not None
        if request_may_have_reached_server is None
        else request_may_have_reached_server
    )
    return error


def _bodyless_reply(
    status_code: int,
    request_id: str | None,
    sensitive_values: tuple[str, ...],
) -> WireReply:
    metadata = remote_refusal(
        status_code,
        None,
        sensitive_values=sensitive_values,
        request_id=request_id,
    ).details
    safe_id = metadata.get("request_id")
    return WireReply(
        status_code,
        None,
        safe_id if isinstance(safe_id, str) else None,
        None,
    )


class Transport:
    def __init__(self, base_url: str) -> None:
        self.base_url = normalize_origin(base_url)
        self.last_request_may_have_reached_server = False

    def stream(
        self,
        method: HttpMethod,
        path: str,
        *,
        sink: IO[bytes],
        byte_cap: int,
        accepted_media_type: str | tuple[str, ...],
        accept_pending: bool = False,
        require_report_role: bool = False,
        require_preview_metadata: bool = False,
        parameters: Mapping[str, str | list[str]] | None = None,
        json_body: JsonValue = None,
        bearer: str | None = None,
        sensitive_values: tuple[str, ...] = (),
    ) -> WireReply:
        return self.request(
            method,
            path,
            parameters=parameters,
            json_body=json_body,
            bearer=bearer,
            sensitive_values=sensitive_values,
            sink=sink,
            byte_cap=byte_cap,
            accepted_media_type=accepted_media_type,
            accept_pending=accept_pending,
            require_report_role=require_report_role,
            require_preview_metadata=require_preview_metadata,
        )

    def request(
        self,
        method: HttpMethod,
        path: str,
        *,
        parameters: Mapping[str, str | list[str]] | None = None,
        json_body: JsonValue = None,
        form: Mapping[str, str] | None = None,
        bearer: str | None = None,
        sensitive_values: tuple[str, ...] = (),
        timeout: float | None = None,
        sink: IO[bytes] | None = None,
        byte_cap: int = MAX_RESPONSE_BYTES,
        accepted_media_type: str | tuple[str, ...] = "application/json",
        accept_pending: bool = False,
        require_report_role: bool = False,
        require_preview_metadata: bool = False,
    ) -> WireReply:
        self.last_request_may_have_reached_server = False
        if timeout is not None and timeout <= 0:
            raise _remote_error(
                codes.REMOTE_NETWORK, request_may_have_reached_server=False
            )
        _path(method, path)
        public_form_fields = {
            "client_id",
            "resource",
            "scope",
            "grant_type",
            "client_assertion_type",
        }
        sensitive = tuple(
            value
            for value in (
                bearer,
                *sensitive_values,
                *(
                    value
                    for name, value in (form or {}).items()
                    if name not in public_form_fields
                ),
            )
            if value
        )
        if form is not None and (
            path != "/api/auth/oauth2/token" or json_body is not None
        ):
            raise _usage(
                "form",
                "OAuth forms require the fixed token endpoint.",
                "Use the token endpoint without a JSON body.",
            )
        url = self.base_url + path
        if parameters:
            url += "?" + urlencode(parameters, doseq=True)
        if any(
            form in url for value in sensitive for form in written_forms(value)
        ) or any(
            name.casefold()
            in {
                "authorization",
                "token",
                "access_token",
                "refresh_token",
                "client_assertion",
                "api_key",
            }
            for name in parameters or {}
        ):
            raise _usage(
                "parameters",
                "Credentials cannot travel in a URL.",
                "Use a Bearer header or an OAuth token form.",
            )
        try:
            url = str(httpx.URL(url))
        except (httpx.InvalidURL, UnicodeError):
            raise _usage(
                "url",
                "Use a well-formed request URL.",
                "Shorten the operation path and parameters.",
            ) from None
        if len(url) > MAX_URL_LENGTH:
            raise _usage(
                "url",
                "The complete request URL must fit 2048 characters.",
                "Shorten the path or query parameters; send AQL in the POST body.",
            )
        headers = {
            "Accept": accepted_media_type
            if isinstance(accepted_media_type, str)
            else ", ".join(accepted_media_type),
            "Accept-Encoding": "identity",
        }
        content: bytes | None = None
        try:
            if json_body is not None:
                content = json.dumps(
                    json_body,
                    ensure_ascii=False,
                    allow_nan=False,
                    separators=(",", ":"),
                ).encode("utf-8")
                headers["Content-Type"] = "application/json"
            elif form is not None:
                content = urlencode(form).encode("ascii")
                headers["Content-Type"] = "application/x-www-form-urlencoded"
        except (ValueError, UnicodeError, RecursionError):
            raise _usage(
                "body",
                "Use a finite JSON body or OAuth form.",
                "Replace malformed input before retrying.",
            ) from None
        if content is not None and len(content) > MAX_BODY_BYTES:
            raise _usage(
                "body",
                "The request body must fit 1048576 bytes.",
                "Shorten the request body.",
            )
        if bearer is not None:
            if not bearer.isascii() or any(
                c.isspace() or not c.isprintable() for c in bearer
            ):
                raise _usage(
                    "bearer",
                    "Use a valid Bearer credential.",
                    "Replace the selected credential.",
                )
            headers["Authorization"] = f"Bearer {bearer}"
        response_status: int | None = None
        response_request_id: str | None = None
        try:
            context = _tls_context() if url.startswith("https://") else False
            started = monotonic()
            with httpx.Client(
                verify=context,
                follow_redirects=False,
                trust_env=False,
                timeout=TIMEOUT
                if timeout is None
                else httpx.Timeout(
                    **{
                        name: min(timeout, seconds) if seconds is not None else timeout
                        for name, seconds in TIMEOUT.as_dict().items()
                    }
                ),
            ) as client:
                self.last_request_may_have_reached_server = True
                with client.stream(
                    method, url, content=content, headers=headers
                ) as response:
                    response_status = response.status_code
                    response_request_id = response.headers.get("x-request-id")
                    if 300 <= response.status_code < 400:
                        raise _remote_error(
                            codes.REMOTE_REDIRECT,
                            status_code=response.status_code,
                            request_id=response.headers.get("x-request-id"),
                            sensitive_values=sensitive,
                        )
                    # Refuse compression so decoding cannot allocate past the cap or
                    # hide raw chunks from the elapsed-time check.
                    if (
                        response.headers.get("content-encoding", "identity").lower()
                        != "identity"
                    ):
                        if response.status_code >= 400:
                            return _bodyless_reply(
                                response.status_code, response_request_id, sensitive
                            )
                        raise _remote_error(
                            codes.REMOTE_PROTOCOL,
                            status_code=response.status_code,
                            request_id=response.headers.get("x-request-id"),
                            sensitive_values=sensitive,
                        )
                    pending = accept_pending and response.status_code == 202
                    streaming = (
                        sink is not None and response.status_code < 400 and not pending
                    )
                    if streaming and (
                        response.status_code != 200
                        or response.headers.get("content-type", "")
                        .split(";")[0]
                        .lower()
                        not in (
                            (accepted_media_type,)
                            if isinstance(accepted_media_type, str)
                            else accepted_media_type
                        )
                    ):
                        raise _remote_error(
                            codes.REMOTE_PROTOCOL,
                            status_code=response.status_code,
                            request_id=response_request_id,
                            sensitive_values=sensitive,
                        )
                    body = bytearray()
                    received = 0
                    for chunk in response.iter_raw():
                        if monotonic() - started >= (
                            60 if timeout is None else min(60, timeout)
                        ):
                            raise _remote_error(
                                codes.REMOTE_NETWORK,
                                budget_exhausted=True,
                                status_code=response.status_code,
                                request_id=response.headers.get("x-request-id"),
                                sensitive_values=sensitive,
                            )
                        received += len(chunk)
                        if received > (
                            MAX_RESPONSE_BYTES
                            if response.status_code >= 400 or pending
                            else byte_cap
                        ):
                            if response.status_code >= 400:
                                return _bodyless_reply(
                                    response.status_code,
                                    response.headers.get("x-request-id"),
                                    sensitive,
                                )
                            raise _remote_error(
                                codes.REMOTE_PROTOCOL,
                                status_code=response.status_code,
                                request_id=response.headers.get("x-request-id"),
                                sensitive_values=sensitive,
                            )
                        if streaming:
                            assert sink is not None
                            sink.write(chunk)
                        else:
                            body.extend(chunk)
                    if streaming:
                        reply = _bodyless_reply(
                            response.status_code, response_request_id, sensitive
                        )
                        role = response.headers.get("x-report-role")
                        if require_report_role and (
                            role is None
                            or re.fullmatch(r"[a-z][a-z0-9_]*", role) is None
                            or any(value and value in role for value in sensitive)
                        ):
                            raise _remote_error(
                                codes.REMOTE_PROTOCOL,
                                status_code=response.status_code,
                                request_id=response_request_id,
                                sensitive_values=sensitive,
                            )
                        preview_metadata = tuple(
                            response.headers.get(name)
                            for name in ("x-preview-rendered-at", "x-preview-git-sha")
                        )
                        if require_preview_metadata and any(
                            not value
                            or len(value) > 256
                            or any(secret and secret in value for secret in sensitive)
                            for value in preview_metadata
                        ):
                            raise _remote_error(
                                codes.REMOTE_PROTOCOL,
                                status_code=response.status_code,
                                request_id=response_request_id,
                                sensitive_values=sensitive,
                            )
                        return WireReply(
                            reply.status_code,
                            reply.data,
                            reply.request_id,
                            reply.retry_after,
                            role if require_report_role else None,
                            preview_metadata[0] if require_preview_metadata else None,
                            preview_metadata[1] if require_preview_metadata else None,
                        )
                    try:
                        data = json_value(json.loads(body))
                    except RefusalError:
                        if response.status_code >= 400:
                            return _bodyless_reply(
                                response.status_code,
                                response_request_id,
                                sensitive,
                            )
                        raise _remote_error(
                            codes.REMOTE_PROTOCOL,
                            status_code=response.status_code,
                            request_id=response_request_id,
                            sensitive_values=sensitive,
                        ) from None
                    except (ValueError, UnicodeError, RecursionError):
                        if response.status_code >= 400:
                            return _bodyless_reply(
                                response.status_code,
                                response.headers.get("x-request-id"),
                                sensitive,
                            )
                        raise _remote_error(
                            codes.REMOTE_PROTOCOL,
                            status_code=response.status_code,
                            request_id=response.headers.get("x-request-id"),
                            sensitive_values=sensitive,
                        ) from None
                    metadata = remote_refusal(
                        response.status_code,
                        None,
                        sensitive_values=sensitive,
                        request_id=response.headers.get("x-request-id"),
                    ).details
                    request_id = metadata.get("request_id")
                    retry = response.headers.get("retry-after", "")
                    retry_after = (
                        retry
                        if re.fullmatch(
                            r"[0-9]{1,10}|[A-Za-z]{3}, [0-9]{2} [A-Za-z]{3} "
                            r"[0-9]{4} [0-9:]{8} GMT",
                            retry,
                        )
                        and retry not in sensitive
                        else None
                    )
                    return WireReply(
                        response.status_code,
                        data,
                        request_id if isinstance(request_id, str) else None,
                        retry_after,
                    )
        except (httpx.DecodingError, httpx.RemoteProtocolError):
            if response_status is not None and response_status >= 400:
                return _bodyless_reply(
                    response_status,
                    response_request_id,
                    sensitive,
                )
            raise _remote_error(
                codes.REMOTE_PROTOCOL,
                status_code=response_status,
                request_id=response_request_id,
                sensitive_values=sensitive,
                request_may_have_reached_server=self.last_request_may_have_reached_server,
            ) from None
        except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout):
            raise _remote_error(
                codes.REMOTE_NETWORK,
                status_code=response_status,
                request_id=response_request_id,
                sensitive_values=sensitive,
                request_may_have_reached_server=False,
            ) from None
        except (httpx.RequestError, OSError) as error:
            if sink is not None and isinstance(error, OSError):
                raise
            if response_status is not None and response_status >= 400:
                return _bodyless_reply(
                    response_status,
                    response_request_id,
                    sensitive,
                )
            raise _remote_error(
                codes.REMOTE_NETWORK,
                status_code=response_status,
                request_id=response_request_id,
                sensitive_values=sensitive,
                request_may_have_reached_server=self.last_request_may_have_reached_server,
            ) from None
