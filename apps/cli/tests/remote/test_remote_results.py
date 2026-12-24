import base64
import json
import secrets
import sys
import tracemalloc
from types import FrameType
from typing import TYPE_CHECKING
from urllib.parse import quote

import pytest
import typer

from metrics_book.commands import DryRunOption, JsonOption
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.output.result import Result, refusing
from metrics_book.remote.results import change_preview, remote_refusal, remote_result

if TYPE_CHECKING:
    from _typeshed import TraceFunction


def _render_both_modes(
    error: RefusalError, capsys: pytest.CaptureFixture[str]
) -> tuple[str, str]:
    @refusing("remote_probe")
    def sample(json_output: bool = False) -> None:
        raise error

    try:
        rendered: list[str] = []
        for json_output in (False, True):
            with pytest.raises(typer.Exit):
                sample(json_output=json_output)
            captured = capsys.readouterr()
            rendered.append(captured.out if json_output else captured.err)
        return rendered[0], rendered[1]
    finally:
        from metrics_book.output.result import REFUSAL_CODES

        REFUSAL_CODES.pop("remote_probe")


def _require(condition: bool, message: str) -> None:
    if not condition:
        pytest.fail(message)


def _percent_encode_all(value: str) -> str:
    return "".join(f"%{byte:02X}" for byte in value.encode())


def _sensitive_forms(value: str) -> tuple[str, ...]:
    variants = [value]
    for prefix in ("mb_sk_", "mb_"):
        if value[: len(prefix)].casefold() == prefix:
            variants.append(prefix.upper() + value[len(prefix) :])
            break
    forms: set[str] = set()
    for variant in variants:
        forms.add(variant)
        forms.add(quote(variant, safe=""))
        forms.add(_percent_encode_all(variant))
        encoded = base64.b64encode(variant.encode()).decode()
        url_encoded = base64.urlsafe_b64encode(variant.encode()).decode()
        for form in (encoded, url_encoded):
            forms.add(form)
            forms.add(form.rstrip("="))
    return tuple(sorted(forms))


def test_remote_payload_cannot_replace_result_fields() -> None:
    payload = {"command": "injected", "ok": False, "changed": ["remote"]}

    document = remote_result(payload, status_code=200).document("metric")

    assert document == {
        "command": "metric",
        "ok": True,
        "changed": [],
        "checks": [],
        "refusals": [],
        "data": payload,
        "http_status": 200,
    }


def test_remote_result_omits_credential_shaped_request_ids() -> None:
    credential = "mb_sk_" + secrets.token_urlsafe(32)

    result = remote_result({"safe": True}, status_code=200, request_id=credential)

    _require("request_id" not in result.details, "credential request id was retained")
    _require(
        credential not in json.dumps(result.document("metric")),
        "credential request id was displayed",
    )


@pytest.mark.parametrize(
    "form", ["safe", "plain", "prefix_case", "base64", "percent", "control"]
)
def test_remote_result_redacts_held_request_ids(form: str) -> None:
    credential = "mb_sk_" + secrets.token_hex(22)[:43]
    request_ids = {
        "safe": "create-request-1",
        "plain": "request-" + credential,
        "prefix_case": "MB_SK_" + credential[6:],
        "base64": base64.b64encode(credential.encode()).decode().rstrip("="),
        "percent": _percent_encode_all(credential),
        "control": credential[:12] + "\n" + credential[12:],
    }
    result = remote_result(
        {"safe": True},
        status_code=201,
        request_id=request_ids[form],
        sensitive_values=(credential,),
    )
    if form == "safe":
        assert result.details["request_id"] == "create-request-1"
    else:
        _require("request_id" not in result.details, "held request id was retained")
    _require(
        credential not in json.dumps(result.document("create")),
        "held key was displayed",
    )


@pytest.mark.parametrize(
    ("status", "code"),
    [
        (401, "remote.unauthenticated"),
        (403, "remote.forbidden"),
        (404, "remote.not_found"),
        (429, "remote.rate_limited"),
        (502, "remote.unavailable"),
        (503, "remote.unavailable"),
        (400, "remote.refused"),
        (409, "remote.refused"),
        (500, "remote.refused"),
    ],
)
def test_http_status_maps_to_a_known_cli_code(status: int, code: str) -> None:
    error = remote_refusal(status, None, request_id="request-1")
    refusal = error.refusals[0]
    assert (refusal.code, error.exit_code) == (code, 1)
    assert refusal.rule and refusal.suggestion
    assert refusal.value is None
    assert error.details == {"http_status": status, "request_id": "request-1"}


@pytest.mark.parametrize("value", [42, True, 10**1000])
def test_safe_api_fields_are_preserved_without_spreading_the_body(value: int) -> None:
    rule = "Use at most 10 rows."
    suggestion = "Set --limit 10."
    body = dict(
        error="invalid_input",
        message="ignored",
        field="limit",
        value=value,
        rule=rule,
        suggestion=suggestion,
        ok=True,
    )
    error = remote_refusal(400, body)
    assert error.refusals == [
        Refusal(codes.REMOTE_REFUSED, "limit", value, rule, suggestion)
    ]
    assert error.details == {"http_status": 400, "api_error": "invalid_input"}


@pytest.mark.parametrize("status", [502, 503])
def test_a_coded_unavailable_refusal_shows_its_field_rule_and_suggestion(
    status: int,
) -> None:
    body = dict(
        error="unavailable",
        message="The served generation's policy tag lineage record does not list aql.",
        field="aql",
        value="8ee00dbb-7587-4f36-b971-d0339ff222e9",
        rule="Every data exit reads the declared tags of the runs in force.",
        suggestion="Send a plan without a name over 63 bytes.",
    )
    error = remote_refusal(status, body)
    assert error.refusals == [
        Refusal(
            codes.REMOTE_UNAVAILABLE,
            "aql",
            "8ee00dbb-7587-4f36-b971-d0339ff222e9",
            body["rule"],
            body["suggestion"],
        )
    ]
    assert error.details == {"http_status": status, "api_error": "unavailable"}


@pytest.mark.parametrize(
    ("api_error", "status"),
    [
        ("access.assignment_exists", 409),
        ("access.stale_revision", 409),
        ("access.target_unavailable", 404),
        ("access.self_suspend", 409),
        ("access.sensitive_self", 409),
    ],
)
def test_access_refusal_codes_pass_through_from_the_api(
    api_error: str, status: int
) -> None:
    body = dict(
        error=api_error,
        message="Access change refused.",
        field="target",
        value=None,
        rule="the requested access change is unavailable",
        suggestion="Read current access and retry with a valid change.",
    )

    error = remote_refusal(status, body)

    assert error.refusals[0].code == api_error
    assert error.details["api_error"] == api_error


def test_retired_access_refusal_code_uses_http_status_mapping() -> None:
    body = dict(
        error="access.duplicate",
        message="Access change refused.",
        field="target",
        value=None,
        rule="the requested access change is unavailable",
        suggestion="Read current access and retry with a valid change.",
    )

    error = remote_refusal(409, body)

    assert error.refusals[0].code == codes.REMOTE_REFUSED
    assert error.details["api_error"] == "access.duplicate"


def test_long_lowercase_identifiers_remain_unchanged() -> None:
    metric_id = "metric:ecommerce_sales.total_net_sales_excl_vat"
    digest = "a" * 40
    body = dict(
        error="invalid_input",
        message="ignored",
        field=metric_id,
        value=digest,
        rule="Use the exact metric identifier.",
        suggestion="Check the metric definition.",
    )

    refusal = remote_refusal(400, body).refusals[0]

    assert refusal.field == metric_id
    assert refusal.value == digest
    assert refusal.rule == body["rule"]
    assert refusal.suggestion == body["suggestion"]


@pytest.mark.parametrize("empty", [None, ""])
def test_missing_rule_and_suggestion_have_actionable_defaults(empty: object) -> None:
    body = dict(
        error="invalid_input",
        message=None,
        field=None,
        value=None,
        rule=empty,
        suggestion=empty,
    )
    refusal = remote_refusal(401, body).refusals[0]
    assert "credential" in refusal.rule.lower()
    assert refusal.suggestion is not None
    assert "mb login --url" in refusal.suggestion


def test_known_plain_and_encoded_credentials_are_redacted() -> None:
    credential = secrets.token_urlsafe(24) + '/" '
    forms = [credential, quote(credential, safe=""), json.dumps(credential)[1:-1]]
    body = dict(
        error="invalid_input",
        message=credential,
        field=credential,
        value=" ".join(forms),
        rule=" ".join(forms),
        suggestion=credential,
    )
    error = remote_refusal(
        400, body, sensitive_values=(credential,), request_id=credential
    )
    output = json.dumps(
        Result(refusals=tuple(error.refusals), details=error.details).document("query")
    )
    for form in forms:
        assert form not in output
        assert form not in repr(error)
    assert error.refusals[0].suggestion == "[redacted]"
    assert error.refusals[0].rule == "[redacted] [redacted] [redacted]"
    assert "request_id" not in error.details


def test_control_characters_inside_known_credentials_are_redacted_in_both_modes(
    capsys: pytest.CaptureFixture[str],
) -> None:
    credential = secrets.token_urlsafe(24) + '/+ "'
    encoded_forms = [quote(credential, safe=""), json.dumps(credential)[1:-1]]
    split = len(credential) // 2
    plain_with_control = credential[:split] + "\n" + credential[split:]
    request_credential = secrets.token_urlsafe(24)
    request_split = len(request_credential) // 2
    request_id_with_control = (
        request_credential[:request_split] + "\n" + request_credential[request_split:]
    )
    encoded_with_control = [
        form[: len(form) // 2] + "\r" + form[len(form) // 2 :] for form in encoded_forms
    ]
    body = dict(
        error="invalid_input",
        message="ignored",
        field="limit",
        value=None,
        rule=plain_with_control,
        suggestion=" ".join(encoded_with_control),
    )
    error = remote_refusal(
        400,
        body,
        sensitive_values=(credential, request_credential),
        request_id=request_id_with_control,
    )
    text, document = _render_both_modes(error, capsys)

    for displayed in (text, document, repr(error), str(error)):
        for form in (credential, *encoded_forms):
            _require(form not in displayed, "a control-split credential was displayed")
        _require(
            request_credential not in displayed,
            "a control-split request id was displayed",
        )
    _require(error.refusals[0].rule == "[redacted]", "rule was not redacted")
    _require(
        error.refusals[0].suggestion == "[redacted] [redacted]",
        "suggestion was not redacted",
    )
    _require("request_id" not in error.details, "unsafe request id was retained")


def test_credential_shapes_are_suppressed_without_known_values_in_both_modes(
    capsys: pytest.CaptureFixture[str],
) -> None:
    def payload(value: bytes) -> str:
        return base64.urlsafe_b64encode(value).decode().rstrip("=")

    credentials = (
        "Bearer " + secrets.token_urlsafe(24),
        "mb_sk_" + secrets.token_urlsafe(32),
        ".".join(
            payload(part)
            for part in (
                b'{"alg":"EdDSA"}',
                b'{"sub":"user"}',
                b"signature-bytes",
            )
        ),
        json.dumps(
            {
                "kty": "OKP",
                "crv": "Ed25519",
                "x": "public",
                "d": secrets.token_urlsafe(24),
            }
        ),
    )
    safe_body = dict(
        error="invalid_input",
        message="ignored",
        field="limit",
        value="ordinary",
        rule="Use a valid limit.",
        suggestion="Set --limit 10.",
    )
    for credential in credentials:
        for key in ("field", "value", "rule", "suggestion", "error"):
            body = dict(safe_body)
            body[key] = credential
            error = remote_refusal(400, body)
            text, document = _render_both_modes(error, capsys)
            _require(
                credential not in text and credential not in document,
                "a credential-shaped API field was displayed",
            )
            _require(
                credential not in repr(error) and credential not in str(error),
                "a credential-shaped API field was retained in the error",
            )
            refusal = json.loads(document)["refusals"][0]
            safe_text = remote_refusal(400, None).refusals[0].rule
            if key == "field":
                _require(refusal["field"] == safe_text, "unsafe field was not replaced")
            elif key == "value":
                _require(refusal["value"] == safe_text, "unsafe value was not replaced")
            elif key == "rule":
                _require(
                    refusal["rule"] == safe_text,
                    "unsafe rule did not use the status default",
                )
            elif key == "suggestion":
                _require(
                    refusal["suggestion"] == safe_text,
                    "unsafe suggestion did not use the status default",
                )
            else:
                _require(
                    "api_error" not in json.loads(document), "unsafe API error was kept"
                )
        error = remote_refusal(400, safe_body, request_id=credential)
        text, document = _render_both_modes(error, capsys)
        _require(
            credential not in text and credential not in document,
            "a credential-shaped request id was displayed",
        )
        _require(
            "request_id" not in error.details,
            "credential-shaped request id was retained",
        )


def test_known_values_redact_computed_forms_from_every_refusal_slot_in_both_modes(
    capsys: pytest.CaptureFixture[str],
) -> None:
    credential = "mb_sk_" + secrets.token_hex(32) + "/+ "
    forms = _sensitive_forms(credential)
    safe_body = dict(
        error="invalid_input",
        message="ignored",
        field="limit",
        value="ordinary",
        rule="Use a valid limit.",
        suggestion="Set --limit 10.",
    )
    for form in forms:
        for key in ("field", "value", "rule", "suggestion", "error", "request_id"):
            body = dict(safe_body)
            request_id = None
            if key == "request_id":
                request_id = form
            else:
                body[key] = form
            error = remote_refusal(
                400, body, sensitive_values=(credential,), request_id=request_id
            )
            text, document = _render_both_modes(error, capsys)
            _require(
                form not in text and form not in document,
                "a computed known-credential form was displayed",
            )
            _require(
                credential not in text and credential not in document,
                "the known credential was displayed",
            )


def test_known_value_redacts_lowercase_and_mixed_case_percent_escapes_in_both_modes(
    capsys: pytest.CaptureFixture[str],
) -> None:
    credential = "opaque-secret/+"
    escaped_forms = (
        "%6f%70%61%71%75%65%2d%73%65%63%72%65%74%2f%2b",
        "%6F%70%61%71%75%65%2D%73%65%63%72%65%74%2f%2B",
    )
    safe_body = dict(
        error="invalid_input",
        message="ignored",
        field="limit",
        value="ordinary",
        rule="Use a valid limit.",
        suggestion="Set --limit 10.",
    )
    for form in escaped_forms:
        for key in ("field", "value", "rule", "suggestion", "error", "request_id"):
            body = dict(safe_body)
            request_id = None
            if key == "request_id":
                request_id = form
            else:
                body[key] = form
            error = remote_refusal(
                400, body, sensitive_values=(credential,), request_id=request_id
            )
            text, document = _render_both_modes(error, capsys)
            _require(form not in text and form not in document, "percent form leaked")


def test_known_value_redacts_mixed_case_key_prefix_in_both_modes(
    capsys: pytest.CaptureFixture[str],
) -> None:
    credential = "mb_sk_" + secrets.token_urlsafe(32)
    presented = "mB_sK_" + credential[len("mb_sk_") :]
    body = dict(
        error="invalid_input",
        message="ignored",
        field="limit",
        value="ordinary",
        rule=presented,
        suggestion="Set --limit 10.",
    )

    error = remote_refusal(400, body, sensitive_values=(credential,))
    text, document = _render_both_modes(error, capsys)

    _require(
        presented not in text and presented not in document, "prefix variant leaked"
    )


def test_credential_detection_precedes_display_truncation_in_both_modes(
    capsys: pytest.CaptureFixture[str],
) -> None:
    minted_key = "mb_sk_" + secrets.token_urlsafe(32)
    late_uppercase_key = "mb_sk_" + "a" * 1000 + "A" + "b" * 40
    candidates = (" " * 970 + minted_key, late_uppercase_key)
    safe_text = remote_refusal(400, None).refusals[0].rule
    safe_body = dict(
        error="invalid_input",
        message="ignored",
        field="limit",
        value="ordinary",
        rule="Use a valid limit.",
        suggestion="Set --limit 10.",
    )

    for candidate in candidates:
        for key in ("field", "value", "rule", "suggestion"):
            body = dict(safe_body)
            body[key] = candidate
            error = remote_refusal(400, body)
            text, document = _render_both_modes(error, capsys)
            refusal = json.loads(document)["refusals"][0]
            _require(
                refusal[key] == safe_text, "truncated credential was not suppressed"
            )
            _require(safe_text in text, "text output omitted the fixed safe text")


def test_short_known_percent_form_is_redacted_inside_prose_in_both_modes(
    capsys: pytest.CaptureFixture[str],
) -> None:
    secret = "oo//"
    prose = "Keep this explanation; hide " + "%6f%6F%2f%2F" + " and keep this ending."
    expected = "Keep this explanation; hide [redacted] and keep this ending."
    body = dict(
        error="invalid_input",
        message="ignored",
        field="limit",
        value="ordinary",
        rule=prose,
        suggestion="Set --limit 10.",
    )

    error = remote_refusal(400, body, sensitive_values=(secret,))
    text, document = _render_both_modes(error, capsys)

    _require(error.refusals[0].rule == expected, "short percent form was not redacted")
    _require(
        expected in text and expected in document, "ordinary prose was not preserved"
    )


def test_encoded_unknown_credential_shapes_are_suppressed_in_both_modes(
    capsys: pytest.CaptureFixture[str],
) -> None:
    token = "AbCDefGhIjKlMnOpQrStUvWxYz0123456789_-"
    encoded = base64.urlsafe_b64encode(token.encode()).decode().rstrip("=")
    quoted_jwk = 'Invalid key "{\\"kty\\":\\"OKP\\",\\"d\\":\\"' + token + '\\"}".'
    safe_body = dict(
        error="invalid_input",
        message="ignored",
        field="limit",
        value="ordinary",
        rule="Use a valid limit.",
        suggestion="Set --limit 10.",
    )
    for credential in (encoded + ".", "token=" + encoded, quoted_jwk):
        for key in ("field", "value", "rule", "suggestion", "error", "request_id"):
            body = dict(safe_body)
            request_id = None
            if key == "request_id":
                request_id = credential
            else:
                body[key] = credential
            error = remote_refusal(400, body, request_id=request_id)
            text, document = _render_both_modes(error, capsys)
            _require(
                credential not in text and credential not in document,
                "an encoded unknown credential shape was displayed",
            )


def test_long_inputs_are_bounded_in_work_and_allocation(
    capsys: pytest.CaptureFixture[str],
) -> None:
    import time

    costs = []
    for size in (16_384, 65_536):
        body = dict(
            error="invalid_input",
            message="ignored",
            field="limit",
            value="a" * size,
            rule="Use a valid limit.",
            suggestion="Set --limit 10.",
        )
        samples = []
        for _ in range(3):
            started = time.process_time()
            remote_refusal(400, body)
            samples.append(time.process_time() - started)
        costs.append(min(samples))
    _require(costs[1] / costs[0] < 8, "long refusal exceeded linear CPU scaling")
    long_input = "a" * 65_536
    nested_json = (
        ('{"x":' * 900) + '{"d":"AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-"}' + ("}" * 900)
    )
    for value in (long_input, nested_json):
        body = dict(
            error="invalid_input",
            message="ignored",
            field="limit",
            value=value,
            rule="Use a valid limit.",
            suggestion="Set --limit 10.",
        )
        lines = 0

        def trace(frame: FrameType, event: str, arg: object) -> "TraceFunction":
            nonlocal lines
            if event == "line":
                lines += 1
            return trace

        previous = sys.gettrace()
        tracemalloc.start()
        try:
            sys.settrace(trace)
            error = remote_refusal(400, body)
        finally:
            sys.settrace(previous)
            _, peak = tracemalloc.get_traced_memory()
            tracemalloc.stop()
        _require(lines < 30 * len(value) + 5000, "long refusal exceeded linear work")
        _require(peak < 1_048_576, "long refusal input exceeded the allocation bound")
        text, document = _render_both_modes(error, capsys)
        if value is long_input:
            _require(
                "[truncated]" in text and "[truncated]" in document,
                "cut not marked",
            )
        else:
            safe_text = remote_refusal(400, None).refusals[0].rule
            refusal = json.loads(document)["refusals"][0]
            _require(
                "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-" not in text + document,
                "nested credential was displayed",
            )
            _require(refusal["value"] == safe_text, "nested value was not replaced")
            _require(safe_text in text, "nested credential missed the safe text")


@pytest.mark.parametrize(
    "kind", ["oauth", "text", "exception", "internal", "unavailable"]
)
def test_untrusted_failure_bodies_are_never_reflected(kind: str) -> None:
    credential = secrets.token_urlsafe(32)
    bodies = {
        "oauth": {"error": "invalid_grant", "error_description": credential},
        "text": credential,
        "exception": RuntimeError(credential),
        "internal": dict(
            error="internal",
            message=credential,
            field=credential,
            value=credential,
            rule=credential,
            suggestion=credential,
        ),
        "unavailable": dict(
            error="unavailable",
            message=credential,
            field=credential,
            value=credential,
            rule=credential,
            suggestion=credential,
        ),
    }
    status = {"internal": 500, "unavailable": 503}.get(kind, 400)
    error = remote_refusal(status, bodies[kind])
    assert credential not in repr(error)
    assert credential not in str(error)
    assert credential not in json.dumps(error.details)
    assert credential not in repr(error.refusals)


def test_hidden_and_missing_documents_are_byte_equal_after_request_id_removal() -> None:
    documents = []
    for request_id in ("hidden-request", "missing-request"):
        body = dict(
            error="metric_not_found",
            message="Metric not found.",
            field=None,
            value=None,
            rule=None,
            suggestion=None,
        )
        error = remote_refusal(404, body, request_id=request_id)
        document = Result(
            refusals=tuple(error.refusals), details=error.details
        ).document("metric")
        document.pop("request_id")
        documents.append(json.dumps(document, sort_keys=True).encode())
    assert documents[0] == documents[1]
    assert json.loads(documents[0])["refusals"][0]["value"] is None


@pytest.mark.parametrize("api_error", ["invalid code", "x\nheader", "x" * 81])
def test_unsafe_api_codes_are_omitted(api_error: str) -> None:
    error = remote_refusal(400, {"error": api_error})
    assert error.details == {"http_status": 400}


def test_old_refusal_callers_and_controlled_details_use_one_envelope(
    capsys: pytest.CaptureFixture[str],
) -> None:
    refusal = Refusal(codes.REMOTE_REFUSED, "", None, "Refused.", "Retry.")
    assert RefusalError([refusal], "Old message", 2).details == {}
    details = dict(
        http_status=403,
        error="overridden",
        command="bad",
        ok=True,
        changed=["bad"],
        checks=["bad"],
        refusals=["bad"],
    )
    error = RefusalError([refusal], "Safe message", details=details)
    details["http_status"] = 200

    @refusing("sample")
    def sample(json_output: bool = False) -> None:
        raise error

    try:
        with pytest.raises(typer.Exit) as exited:
            sample(json_output=True)
        document = json.loads(capsys.readouterr().out)
        assert exited.value.exit_code == 1
        assert document["http_status"] == 403
        assert document["error"] == "Safe message"
        assert document["ok"] is False
        assert document["command"] == "sample"
        assert document["changed"] == document["checks"] == []
        assert document["refusals"][0]["code"] == codes.REMOTE_REFUSED
    finally:
        from metrics_book.output.result import REFUSAL_CODES

        REFUSAL_CODES.pop("sample")


def test_change_preview_contains_only_supplied_redacted_metadata() -> None:
    result = change_preview(
        "sa/account",
        {"kid": "old", "key": "[redacted]"},
        {"kid": "new", "key": "[redacted]"},
        changed=("public.json",),
    )
    document = result.document("sa keygen")
    assert document["changed"] == ["public.json"]
    assert document["dry_run"] is True
    assert document["authorization_checked"] is False
    assert document["changes"] == [{"target": "sa/account", "operation": "update"}]
    diff = document["diff"]
    assert isinstance(diff, str)
    assert "--- a/sa/account\n+++ b/sa/account\n" in diff
    assert '-  "kid": "old"' in diff
    assert '+  "kid": "new"' in diff
    assert change_preview("remote", None, {"id": 1}).changed == ()


@pytest.mark.parametrize(
    ("before", "after", "operation"),
    [(None, {}, "create"), ({}, None, "delete"), ({}, {}, "update")],
)
def test_preview_operation(before: object, after: object, operation: str) -> None:
    assert change_preview("remote", before, after).details["changes"] == [
        {"target": "remote", "operation": operation}
    ]


def test_preview_rejects_non_metadata_without_echoing_it() -> None:
    credential = secrets.token_bytes(32)
    with pytest.raises(ValueError, match="JSON metadata") as caught:
        change_preview("remote", {}, {"key": credential})
    assert repr(credential) not in str(caught.value)


def test_remote_codes_are_separate_from_brand_and_options_are_shared() -> None:
    from metrics_book.remote import options

    assert len(codes.REMOTE_CODES) == 18
    assert not set(codes.REMOTE_CODES) & set(codes.BRAND)
    assert options.DryRunOption is DryRunOption
    assert options.JsonOption is JsonOption


@pytest.mark.parametrize("empty", [None, ""])
@pytest.mark.parametrize("held", [False, True])
def test_api_message_uses_the_rule_redaction_path(empty: object, held: bool) -> None:
    credential = secrets.token_urlsafe(32)
    message = "expires_in_days 8 is over 7; use 7 or less."
    if held:
        message += " Credential: " + credential
    body = dict(
        error="expiry_too_long",
        message=message,
        field=None,
        value=None,
        rule=empty,
        suggestion=None,
    )
    error = remote_refusal(400, body, sensitive_values=(credential,))
    expected = "expires_in_days 8 is over 7; use 7 or less."
    if held:
        expected += " Credential: [redacted]"
    _require(error.refusals[0].rule == expected, "message fallback lost or unsafe")
    _require(credential not in repr(error.refusals), "held credential was exposed")


def test_empty_refusal_value_is_preserved() -> None:
    error = remote_refusal(
        400,
        {
            "error": "invalid_body",
            "message": "The database refused this title.",
            "field": "title",
            "value": "",
            "rule": "a nonblank title",
            "suggestion": "Use Finance lead.",
        },
    )
    assert error.refusals[0].value == ""


def test_query_engine_message_reaches_the_cli_whole_and_redacted() -> None:
    said = (
        'compile AQL for dataset "ecommerce_sales": Syntax error. \n'
        "> 1 | explore { filters { orders.country == } }\n"
        "    |                                       ^"
    )
    token = "mb_pat_" + "Ab1" * 12
    detail = {"code": "query_invalid", "message": f"{said}\nheld {token}"}
    body = {
        "error": "invalid_query",
        "message": "The query engine refused the query. Its message is in detail.",
        "field": "aql",
        "value": None,
        "rule": "A query compiles against the dataset's models.",
        "suggestion": "Fix the AQL where detail.diagnostics points.",
        "detail": detail,
    }
    error = remote_refusal(400, body, sensitive_values=(token,))
    assert error.details["engine"] == {
        "code": "query_invalid",
        "message": f"{said}\nheld [redacted]",
    }
    # An answer outside the refusal contract carries no engine message.
    assert "engine" not in remote_refusal(400, {"detail": detail}).details
