"""What a report on a container's secrets may hold of a value (S3 and S4 of
docs/specs/2026-12-15-secrets-screen.md). The api runs the same cases."""

import base64
import json
from pathlib import Path

import pytest

from metrics_book.secrets import SecretsError, load_manifest, screen_hint
from metrics_book.secrets.manifest import (
    CORE_MANIFEST,
    ManifestNameError,
    read_entries,
)

CASES = json.loads(CORE_MANIFEST.with_name("screen_hint_cases.json").read_text())
ENTRY = (
    "- name: {name}\n  used_by: [jobs]\n  description: Token\n"
    "  required: true\n  rotate_days: 90\n  {extra}\n"
)
# The vendor generates each of these and lists its last characters.
CORE_HINTS = {
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GITHUB_REVIEW_TOKEN",
    "GOOGLE_CLIENT_SECRET",
    "MICROSOFT_CLIENT_SECRET",
}


def test_the_shared_cases_give_the_expected_hints_and_marks() -> None:
    assert [(case["why"], case["name"], case["hint"]) for case in CASES["hints"]] == [
        (
            case["why"],
            case["name"],
            screen_hint.screen_hint(
                case["name"], "".join(case["value"]), last4=case["last4"]
            ),
        )
        for case in CASES["hints"]
    ]
    for case in CASES["marks"]:
        mark = screen_hint.change_mark(
            "".join(case["key"]), case["name"], "".join(case["value"])
        )
        assert mark == case["mark"], case["why"]
    assert len({case["mark"] for case in CASES["marks"]}) == len(CASES["marks"])


def test_a_jwt_may_hold_a_number_too_long_for_a_python_int() -> None:
    # JSON.parse reads it, so the api shows a hint; too long for the case table.
    header, payload = (
        base64.urlsafe_b64encode(text.encode()).decode().rstrip("=")
        for text in (f'{{"a":{"7" * 5000}}}', '{"b":1}')
    )
    value = f"{header}.{payload}.Zk3vQ9mT2x_Lw8RbN5cHd7J-aB4cD6eFk3P9"
    assert screen_hint.screen_hint("A_TOKEN", value, last4=True) == "k3P9"


def test_only_the_vendors_own_tokens_among_the_core_secrets_show_a_hint() -> None:
    core = read_entries(CORE_MANIFEST, core=True)
    value = "".join(CASES["hints"][0]["value"])
    shown = {
        secret.name
        for secret in core
        if screen_hint.screen_hint(secret.name, value, last4=secret.last4)
    }
    assert shown == CORE_HINTS
    assert [secret.name for secret in core if not secret.area] == []


@pytest.mark.parametrize(
    "name",
    [
        "SOURCES__SHOP__PASSWORD",
        "SOURCES__SHOP__AUTH_KEY",
        "SOURCES__SHOP__PIN2",
        "DBT_ENV_SECRET_PACKAGE_LOGIN",
        "DESTINATION__POSTGRES__CREDENTIALS__HOST",
    ],
)
def test_a_manifest_refuses_a_hint_on_a_name_that_is_no_vendor_token(
    tmp_path: Path, name: str
) -> None:
    (tmp_path / "secrets.yml").write_text(ENTRY.format(name=name, extra="hint: last4"))
    with pytest.raises(ManifestNameError) as caught:
        load_manifest(tmp_path)
    refusal = caught.value.refusal
    assert (refusal.code, refusal.field, refusal.value, refusal.suggestion) == (
        "secrets.refused",
        "secrets.yml[0].hint",
        name,
        "Remove hint: last4 from this entry.",
    )
    assert "last4 is for a token a vendor generated" in refusal.rule


def test_a_project_opts_a_vendors_token_in_and_never_names_an_area(
    tmp_path: Path,
) -> None:
    name = "SOURCES__PINTEREST__ACCESS_TOKEN"
    manifest = tmp_path / "secrets.yml"
    opted = {}
    for extra in ("hint: last4", "hint: none", "how_to_get: the vendor's admin"):
        manifest.write_text(ENTRY.format(name=name, extra=extra))
        secret = load_manifest(tmp_path).get(name)
        assert secret is not None
        opted[extra] = (secret.last4, secret.show_hint)
    # Asking for nothing leaves mb's own hint as it was and the report without one.
    assert list(opted.values()) == [(True, True), (False, False), (False, True)]

    manifest.write_text(ENTRY.format(name=name, extra="area: search"))
    with pytest.raises(SecretsError, match="area is for the core's own secrets"):
        load_manifest(tmp_path)
