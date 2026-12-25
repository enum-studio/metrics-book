"""Build one safe CLI result from a remote response.

Known values in ``sensitive_values`` are redacted in plain, percent-encoded,
standard base64, and URL-safe base64 forms, with either padding and any case
variant of an API-key prefix. Unknown shapes use one bounded rule: after
sanitizing controls and format characters, a run of 32 allowed characters
containing both uppercase and lowercase letters is suppressed; every
stack-minted credential and private JWK key value has at least 43 base64url
characters, JWTs are longer, and lower-case snake-case identifiers remain safe.
Keep this linear rule instead of adding decoders or parsers, which make cost and
coverage unbounded.
"""

import base64
import difflib
import json
import math
import re
from itertools import product

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.output.result import Result
from metrics_book.remote import JsonObject, JsonValue
from metrics_book.secrets.redact import redact

STATUS = {
    401: (
        codes.REMOTE_UNAUTHENTICATED,
        "The deployment requires a valid credential.",
        "Run mb login --url <origin> or replace the selected credential.",
    ),
    403: (
        codes.REMOTE_FORBIDDEN,
        "The credential is not allowed this operation.",
        "Ask an administrator to review the access declarations in git.",
    ),
    404: (
        codes.REMOTE_NOT_FOUND,
        "The resource is not available.",
        "List resources visible to this credential and choose one of them.",
    ),
    429: (
        codes.REMOTE_RATE_LIMITED,
        "The deployment's request limit was reached.",
        "Wait before retrying and reduce the request rate.",
    ),
    503: (
        codes.REMOTE_UNAVAILABLE,
        "The deployment is unavailable.",
        "Check the deployment status before retrying.",
    ),
}
STATUS[502] = STATUS[503]
DEFAULT = (
    codes.REMOTE_REFUSED,
    "The deployment refused the request.",
    "Check the command input and deployment status before retrying.",
)
_UNKNOWN_RUN = re.compile(r"[A-Za-z0-9+/=_.%~-]{32,}")
_REQUEST_ID = re.compile(r"[A-Za-z0-9_.:-]{1,128}")
_MAX_DISPLAY_CHARS = 1000
# The api caps detail at 4096 characters; the CLI shows it whole.
_MAX_ENGINE_CHARS = 4200
_TRUNCATION_MARKER = "[truncated]"


def remote_result(
    data: object,
    *,
    status_code: int,
    request_id: str | None = None,
    sensitive_values: tuple[str, ...] = (),
) -> Result:
    """Keep payload data and redact held values from the request id."""
    details: dict[str, object] = {"data": data, "http_status": status_code}
    if request_id is not None:
        safe_id = _safe_request_id(
            request_id,
            credential_forms(sensitive_values),
            _percent_patterns(sensitive_values),
        )
        if safe_id is not None:
            details["request_id"] = safe_id
    return Result(details=details)


def _text(
    value: object,
    sensitive_forms: tuple[str, ...],
    percent_patterns: tuple[re.Pattern[str], ...],
) -> str | None:
    if not isinstance(value, str):
        return None
    printable = "".join(c for c in value if c.isprintable())
    for form in sensitive_forms:
        if form and len(form) < 4:
            printable = printable.replace(form, "[redacted]")
    safe = redact(printable, sensitive_forms)
    for pattern in percent_patterns:
        safe = pattern.sub("[redacted]", safe)
    return safe or None


def _display_text(safe: str) -> str:
    if len(safe) > _MAX_DISPLAY_CHARS:
        safe = safe[: _MAX_DISPLAY_CHARS - len(_TRUNCATION_MARKER)] + _TRUNCATION_MARKER
    return safe


def credential_forms(values: tuple[str, ...]) -> tuple[str, ...]:
    """Each value with its prefix casings and their standard and URL-safe base64."""
    forms: set[str] = set()
    for value in values:
        variants = _known_variants(value)
        for variant in variants:
            forms.add(variant)
            standard = base64.b64encode(variant.encode("utf-8")).decode("ascii")
            url_safe = base64.urlsafe_b64encode(variant.encode("utf-8")).decode("ascii")
            for encoded in (standard, url_safe):
                forms.add(encoded)
                forms.add(encoded.rstrip("="))
    return tuple(sorted(forms))


def _known_variants(value: str) -> set[str]:
    variants = {value}
    for prefix in ("mb_sk_", "mb_"):
        if value[: len(prefix)].casefold() == prefix:
            letters = tuple(
                (char.lower(), char.upper()) for char in prefix if char.isalpha()
            )
            for casing in product(*letters):
                replacement = iter(casing)
                variant_prefix = "".join(
                    next(replacement) if char.isalpha() else char for char in prefix
                )
                variants.add(variant_prefix + value[len(prefix) :])
            break
    return variants


def _looks_credential(value: str) -> bool:
    for match in _UNKNOWN_RUN.finditer(value):
        has_upper = False
        has_lower = False
        for char in match.group():
            has_upper |= "A" <= char <= "Z"
            has_lower |= "a" <= char <= "z"
            if has_upper and has_lower:
                return True
    return False


def _percent_patterns(values: tuple[str, ...]) -> tuple[re.Pattern[str], ...]:
    patterns: list[re.Pattern[str]] = []
    for value in values:
        if not value:
            continue
        for variant in _known_variants(value):
            encoded = "".join(f"%{byte:02X}" for byte in variant.encode("utf-8"))
            # Percent-encoded values contain only hex letters, so IGNORECASE
            # varies escape digits' letter case without changing encoded bytes.
            patterns.append(re.compile(re.escape(encoded), re.IGNORECASE))
    return tuple(patterns)


def _safe_request_id(
    value: object,
    sensitive_forms: tuple[str, ...],
    percent_patterns: tuple[re.Pattern[str], ...],
) -> str | None:
    safe_id = _text(value, sensitive_forms, percent_patterns)
    if safe_id and not _looks_credential(safe_id):
        displayed_id = _display_text(safe_id)
        if _REQUEST_ID.fullmatch(displayed_id):
            return displayed_id
    return None


def remote_refusal(
    status_code: int,
    body: object,
    *,
    sensitive_values: tuple[str, ...] = (),
    request_id: str | None = None,
) -> RefusalError:
    code, rule, suggestion = STATUS.get(status_code, DEFAULT)
    sensitive_forms = credential_forms(sensitive_values)
    percent_patterns = _percent_patterns(sensitive_values)
    details: dict[str, object] = {"http_status": status_code}
    field = ""
    value: str | float | None = None
    if isinstance(body, dict):
        raw_error = body.get("error")
        api_error = (
            _text(raw_error, sensitive_forms, percent_patterns)
            if isinstance(raw_error, str) and raw_error.isprintable()
            else None
        )
        if (
            api_error
            and not _looks_credential(api_error)
            and re.fullmatch(r"[a-z][a-z0-9_.]{0,79}", api_error)
        ):
            details["api_error"] = _display_text(api_error)
        # Only the API refusal contract carries displayable metadata. OAuth and
        # unexpected failures can carry credential bytes in arbitrary fields.
        # A 502 or 503 in that contract is the api's own coded refusal, such
        # as a plan the masking check cannot bind: its field, rule and
        # suggestion say what to change. An unhandled 500 never shows; the one
        # coded 500 is a record write that may have been saved.
        if (
            (
                status_code < 500
                or (status_code == 500 and api_error == codes.ACTIONS_OUTCOME_UNKNOWN)
                or (status_code == 501 and api_error == codes.PAGES_EXPORT_NOT_YET)
                or (status_code in (502, 503) and api_error != "internal")
            )
            and api_error
            and "api_error" in details
            and {"message", "field", "value", "rule", "suggestion"} <= body.keys()
        ):
            if api_error in (
                *codes.ACCESS_CODES,
                *codes.ACTIONS_CODES,
                *codes.CURATION_CODES,
                *codes.SAVED_CODES,
                *codes.QUESTION_CODES,
                *codes.TEAM_ALERT_CODES,
                *codes.ALERT_RESET_CODES,
                codes.ALERTS_INVALID_PERIOD,
                codes.SECRETS_SCOPE_REQUIRED,
                *codes.PAGES_EXPORT_CODES,
                codes.PAGE_TOO_MANY_QUERIES,
            ):
                code = api_error
            safe_field = _text(body["field"], sensitive_forms, percent_patterns)
            field = "" if safe_field is None else _display_text(safe_field)
            fixed_safe_text = rule
            if safe_field is not None and _looks_credential(safe_field):
                field = fixed_safe_text
            raw_value = body["value"]
            if isinstance(raw_value, str):
                safe_value = (
                    ""
                    if raw_value == ""
                    else _text(raw_value, sensitive_forms, percent_patterns)
                )
                if safe_value is not None:
                    value = (
                        fixed_safe_text
                        if _looks_credential(safe_value)
                        else _display_text(safe_value)
                    )
            elif isinstance(raw_value, int) or (
                isinstance(raw_value, float) and math.isfinite(raw_value)
            ):
                value = raw_value
            safe_rule = _text(
                body["message"] if body["rule"] in (None, "") else body["rule"],
                sensitive_forms,
                percent_patterns,
            )
            if safe_rule:
                rule = (
                    fixed_safe_text
                    if _looks_credential(safe_rule)
                    else _display_text(safe_rule)
                )
            safe_suggestion = _text(
                body["suggestion"], sensitive_forms, percent_patterns
            )
            if safe_suggestion:
                suggestion = (
                    fixed_safe_text
                    if _looks_credential(safe_suggestion)
                    else _display_text(safe_suggestion)
                )
        if (
            api_error
            in (
                codes.ACTIONS_ROW_UNCONFIRMED,
                codes.ACTIONS_ROW_CHANGED,
                codes.ACTIONS_UNCONFIRMED,
            )
            and body.get("row") is not None
        ):
            # A person confirms exactly these values, so they are kept as an answer's
            # payload is, and not cut or cleaned as a refusal's words are. A delete of a
            # row that nothing names has none.
            details["row"] = body["row"]
        engine = body.get("detail")
        if (
            api_error
            and "api_error" in details
            and {"message", "field", "value", "rule", "suggestion"} <= body.keys()
            and isinstance(engine, dict)
        ):
            # The query engine's own message, which the api already redacted
            # (apps/api/src/semantic/engine-errors.ts), line by line so the
            # caret under a line of AQL stays where it points.
            lines = [
                _text(line, sensitive_forms, percent_patterns)
                for line in str(engine.get("message", "")).split("\n")
            ]
            said = _UNKNOWN_RUN.sub(
                lambda run: (
                    "[redacted]" if _looks_credential(run.group()) else run.group()
                ),
                "\n".join(line or "" for line in lines).strip(),
            )
            if said:
                safe_code = _text(engine.get("code"), sensitive_forms, percent_patterns)
                details["engine"] = {
                    "code": safe_code
                    if safe_code and re.fullmatch(r"[a-z][a-z0-9_.]{0,79}", safe_code)
                    else None,
                    "message": said[:_MAX_ENGINE_CHARS],
                }
    safe_id = _safe_request_id(request_id, sensitive_forms, percent_patterns)
    if safe_id is not None:
        details["request_id"] = safe_id
    return RefusalError(
        [Refusal(code, field, value, rule, suggestion)], details=details
    )


def _metadata(value: object) -> JsonValue:
    if value is None or isinstance(value, (str, bool, int)):
        return value
    if isinstance(value, float) and math.isfinite(value):
        return value
    if isinstance(value, list):
        return [_metadata(item) for item in value]
    if isinstance(value, dict) and all(isinstance(key, str) for key in value):
        metadata: JsonObject = {}
        for key, item in value.items():
            if isinstance(key, str):
                metadata[key] = _metadata(item)
        return metadata
    raise ValueError(
        "A change preview requires JSON metadata with secret placeholders."
    )


def change_preview(
    target: str, before: object, after: object, *, changed: tuple[str, ...] = ()
) -> Result:
    """Preview metadata only. Callers must replace secrets before passing either
    object; this helper has no credential access and cannot discover secret bytes."""
    old, new = _metadata(before), _metadata(after)
    diff = "".join(
        difflib.unified_diff(
            (json.dumps(old, indent=2, sort_keys=True) + "\n").splitlines(True),
            (json.dumps(new, indent=2, sort_keys=True) + "\n").splitlines(True),
            fromfile=f"a/{target}",
            tofile=f"b/{target}",
        )
    )
    operation = "create" if before is None else "delete" if after is None else "update"
    return Result(
        changed=changed,
        details={
            "diff": diff,
            "dry_run": True,
            "authorization_checked": False,
            "changes": [{"target": target, "operation": operation}],
        },
    )
