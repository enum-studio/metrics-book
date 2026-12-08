"""stack.yml's sign_in decides which sign-in clients exist, before the api does.

A client whose secret is stored for an option nobody declared is inactive: mb
build never hands it to the api, and mb check refuses it where it is stored. A
declared option whose client is not stored is refused too, since the api would
refuse to start without it.
"""

from pathlib import Path

import pytest
from secrets_support import stack_yml

from metrics_book.output.refusal import RefusalError
from metrics_book.project import ProjectError, load_project, parse_stack
from metrics_book.secrets import SopsProvider, load_manifest
from metrics_book.secrets.manifest import SIGN_IN_CLIENTS
from metrics_book.secrets.stored import check_stored_names

CLIENT_NAMES = {name for names in SIGN_IN_CLIENTS.values() for name in names}


def declare(project: Path, block: str) -> None:
    path = project / "stack.yml"
    path.write_text(stack_yml("sops") + block)


def active(project: Path) -> dict[str, bool]:
    """Each sign-in client name that applies to the api, and whether it is required."""
    manifest = load_manifest(project).applying_to(load_project(project).stack)
    return {
        secret.name: secret.required
        for secret in manifest.for_container("api")
        if secret.name in CLIENT_NAMES
    }


def refusals(project: Path) -> list[tuple[str, str | None]]:
    try:
        check_stored_names(load_project(project))
    except RefusalError as error:
        return [(refusal.field, refusal.value) for refusal in error.refusals]
    return []


def test_without_the_block_every_client_applies_and_none_is_required(
    project: Path,
) -> None:
    assert active(project) == dict.fromkeys(CLIENT_NAMES, False)


def test_only_the_declared_clients_apply_and_they_are_required(
    project: Path,
) -> None:
    declare(project, "sign_in:\n  providers: [microsoft, oidc]\n")
    assert active(project) == {
        "MICROSOFT_CLIENT_ID": True,
        "MICROSOFT_CLIENT_SECRET": True,
        "OIDC_CLIENT_ID": True,
        "OIDC_CLIENT_SECRET": True,
    }
    declare(project, "sign_in:\n  providers: []\n")
    assert active(project) == {}


def test_a_stored_client_of_an_undeclared_option_is_refused(
    project: Path, keys_dir: Path
) -> None:
    provider = SopsProvider(project, keys_dir / "api.key")
    provider.set("api", "GOOGLE_CLIENT_ID", "synthetic-google-client")
    provider.set("api", "GOOGLE_CLIENT_SECRET", "synthetic-google-secret")
    assert refusals(project) == []
    declare(project, "sign_in:\n  providers: []\n")
    found = refusals(project)
    assert found == [
        ("secrets/api.enc.yaml.GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_ID"),
        ("secrets/api.enc.yaml.GOOGLE_CLIENT_SECRET", "GOOGLE_CLIENT_SECRET"),
    ]
    with pytest.raises(RefusalError) as refused:
        check_stored_names(load_project(project))
    assert "Add google to sign_in.providers" in refused.value.refusals[0].suggestion
    declare(project, "sign_in:\n  providers: [google]\n")
    assert refusals(project) == []


def test_a_declared_option_without_its_stored_client_is_refused(
    project: Path, keys_dir: Path
) -> None:
    provider = SopsProvider(project, keys_dir / "api.key")
    provider.set("api", "MICROSOFT_CLIENT_ID", "synthetic-microsoft-client")
    declare(project, "sign_in:\n  providers: [oidc, microsoft]\n")
    assert refusals(project) == [
        ("stack.yml:sign_in.providers[0]", "OIDC_CLIENT_ID"),
        ("stack.yml:sign_in.providers[0]", "OIDC_CLIENT_SECRET"),
        ("stack.yml:sign_in.providers[1]", "MICROSOFT_CLIENT_SECRET"),
    ]


BASE = stack_yml("sops")


@pytest.mark.parametrize(
    ("block", "field"),
    [
        ("sign_in:\n  providers: [dev]\n", "stack.yml:sign_in.providers[0]"),
        ("sign_in:\n  providers: [github]\n", "stack.yml:sign_in.providers[0]"),
        ("sign_in:\n  providers: [google, google]\n", "stack.yml:sign_in.providers"),
        (
            "sign_in:\n  providers: [password, password]\n",
            "stack.yml:sign_in.providers",
        ),
        ("sign_in:\n  providers: [Password]\n", "stack.yml:sign_in.providers[0]"),
        ("sign_in:\n  oidc_label: Acme\n", "stack.yml:sign_in"),
        ("sign_in:\n  providers: []\n  dev: true\n", "stack.yml:sign_in"),
        (
            'sign_in:\n  providers: [oidc]\n  oidc_label: "Acme\\u202eOSS"\n',
            "stack.yml:sign_in.oidc_label",
        ),
        (
            'sign_in:\n  providers: [oidc]\n  oidc_label: "Acme\\u061cSSO"\n',
            "stack.yml:sign_in.oidc_label",
        ),
        (
            'sign_in:\n  providers: [oidc]\n  oidc_label: "Ac\\u00adme"\n',
            "stack.yml:sign_in.oidc_label",
        ),
        (
            'sign_in:\n  providers: [oidc]\n  oidc_label: "Acme\\n"\n',
            "stack.yml:sign_in.oidc_label",
        ),
        (
            'sign_in:\n  providers: [oidc]\n  oidc_label: " Acme"\n',
            "stack.yml:sign_in.oidc_label",
        ),
        (
            f"sign_in:\n  providers: [oidc]\n  oidc_label: {'a' * 41}\n",
            "stack.yml:sign_in.oidc_label",
        ),
        (
            "sign_in:\n  providers: [google]\n  oidc_label: Acme SSO\n",
            "stack.yml:sign_in.oidc_label",
        ),
    ],
)
def test_mb_refuses_what_the_api_refuses(block: str, field: str) -> None:
    with pytest.raises(ProjectError) as refused:
        parse_stack(BASE + block)
    assert refused.value.field == field
    assert refused.value.suggestion


def test_the_declaration_reads_in_order_with_its_label() -> None:
    stack = parse_stack(
        BASE + "sign_in:\n  providers: [oidc, google]\n  oidc_label: Acme SSO\n"
    )
    assert stack.sign_in_providers == ("oidc", "google")
    assert stack.sign_in_oidc_label == "Acme SSO"
    assert parse_stack(BASE).sign_in_providers is None


def test_password_reads_in_order_and_needs_no_client(project: Path) -> None:
    stack = parse_stack(BASE + "sign_in:\n  providers: [password, google]\n")
    assert stack.sign_in_providers == ("password", "google")
    declare(project, "sign_in:\n  providers: [password]\n")
    assert active(project) == {}
    assert refusals(project) == []
