import json
from pathlib import Path

import pytest
import yaml

from metrics_book.secrets import SecretsError, SecretSpec, load_manifest
from metrics_book.secrets.manifest import (
    CONTAINERS,
    CORE_MANIFEST,
    WAREHOUSE_DBT_SECRETS,
    ManifestNameError,
    read_entries,
)

ENTRY = """\
- name: {name}
  used_by: [{used_by}]
  description: A token
  required: true
  rotate_days: 90
"""


def write(root: Path, text: str) -> Path:
    (root / "secrets.yml").write_text(text)
    return root


def test_the_manifest_lists_each_secret_under_every_container_that_uses_it(
    tmp_path: Path,
) -> None:
    manifest = load_manifest(
        write(
            tmp_path,
            ENTRY.format(name="SOURCES__EXAMPLE__API_KEY", used_by="jobs"),
        )
    )

    expected = SecretSpec("SOURCES__EXAMPLE__API_KEY", ("jobs",), "A token", True, 90)
    assert manifest.for_container("jobs")[-1] == expected
    assert expected not in manifest.for_container("serve_init")
    assert manifest.get("SOURCES__EXAMPLE__API_KEY") == expected


def test_an_empty_manifest_adds_nothing_to_the_cores_secrets(tmp_path: Path) -> None:
    core = yaml.safe_load(CORE_MANIFEST.read_text())

    manifest = load_manifest(write(tmp_path, ""))

    assert [secret.name for secret in manifest.secrets] == [e["name"] for e in core]


def test_a_project_secret_the_core_declares_is_refused(tmp_path: Path) -> None:
    with pytest.raises(
        SecretsError, match=r"secrets\.yml: the core declares DATABASE_URL"
    ):
        load_manifest(
            write(tmp_path, ENTRY.format(name="DATABASE_URL", used_by="jobs"))
        )


@pytest.mark.parametrize("name", WAREHOUSE_DBT_SECRETS)
def test_core_dbt_names_have_a_warehouse_refusal(tmp_path: Path, name: str) -> None:
    write(tmp_path, ENTRY.format(name=name, used_by="jobs"))
    for reader, path in (
        (read_entries, tmp_path / "secrets.yml"),
        (load_manifest, tmp_path),
    ):
        with pytest.raises(ManifestNameError) as caught:
            reader(path)
        assert caught.value.refusal.rule == (
            "a warehouse supplies this dbt profile credential"
        )


@pytest.mark.parametrize(
    "name",
    [
        "ANONYMOUS_DISK_PATH",
        "PUBLIC_BASE_URL",
        "NODE_ENV",
        "ALLOW_DEV_SIGN_IN",
        "TRUSTED_PROXIES",
        "APP_ORIGINS",
        "CONNECTION_ORIGINS",
        "DATABASE_ALLOWED_HOSTS",
        "CERBOS_URL",
        "ANFRA_URL",
        "ANFRA_QUERY_CACHE_ENABLED",
        "ANFRA_AML_ENGINE",
        "ANFRA_NODE_ENV_ANFRA_AML_ENGINE",
        "ANFRA_NODE_ENV_ANFRA_WORKERS",
        "ANFRA_NODE_ENV_TMPDIR",
        "PROJECT_ROOT",
        "MB_SECRETS_PROVIDER",
        "MB_EXTERNAL_CHECK_URL",
        "PGHOST",
    ],
)
def test_a_project_cannot_override_core_settings(tmp_path: Path, name: str) -> None:
    pattern = r"PG\*" if name == "PGHOST" else name
    with pytest.raises(SecretsError, match=f"reserved pattern {pattern}"):
        load_manifest(write(tmp_path, ENTRY.format(name=name, used_by="api")))


@pytest.mark.parametrize("name", ["SSLKEYLOGFILE", "https_proxy"])
def test_a_reserved_transport_name_is_refused_in_a_project_manifest(
    tmp_path: Path, name: str
) -> None:
    with pytest.raises(
        SecretsError,
        match=r"item 1, field name: reserved pattern .* changes how a program loads"
        r" or runs",
    ):
        load_manifest(write(tmp_path, ENTRY.format(name=name, used_by="jobs")))


@pytest.mark.parametrize(
    ("field", "line"),
    [
        ("only_when", "only_when: {warehouse.type: [postgres]}"),
        ("per_container", "per_container: true"),
    ],
)
def test_a_core_only_field_is_refused_in_a_projects_manifest(
    tmp_path: Path, field: str, line: str
) -> None:
    text = ENTRY.format(name="SOURCES__TEST__TOKEN", used_by="jobs") + f"  {line}\n"

    with pytest.raises(SecretsError, match=rf"secrets\.yml: item 1: {field} is"):
        load_manifest(write(tmp_path, text))


def test_every_secret_spec_can_be_hashed(tmp_path: Path) -> None:
    secrets = load_manifest(write(tmp_path, "")).secrets

    assert len(set(secrets)) == len(secrets)


@pytest.mark.parametrize("text", ["{}\n", "false\n", "0\n", "''\n", "null: 1\n"])
def test_a_manifest_that_is_not_a_list_is_not_an_empty_one(
    tmp_path: Path, text: str
) -> None:
    with pytest.raises(SecretsError, match=r"secrets\.yml: the file must be a list"):
        load_manifest(write(tmp_path, text))


@pytest.mark.parametrize(
    ("text", "message"),
    [
        (ENTRY.format(name="lower_case", used_by="api"), "item 1, field name"),
        (
            ENTRY.format(name="SOURCES__TEST__TOKEN", used_by="postgres"),
            "field used_by",
        ),
        (
            ENTRY.format(name="SOURCES__TEST__TOKEN", used_by="api") * 2,
            "SOURCES__TEST__TOKEN more than once",
        ),
        ("- name: SOURCES__TEST__TOKEN\n  used_by: [api]\n", "missing one of"),
        ("name: SOURCES__TEST__TOKEN\n", "the file"),
        ("- name: [SOURCES__TEST__TOKEN\n", "secrets.yml: line 2:"),
    ],
)
def test_a_broken_manifest_is_refused_with_where_it_broke(
    tmp_path: Path, text: str, message: str
) -> None:
    with pytest.raises(SecretsError, match=message):
        load_manifest(write(tmp_path, text))


def test_a_missing_manifest_is_refused(tmp_path: Path) -> None:
    with pytest.raises(SecretsError, match=r"secrets\.yml is missing"):
        load_manifest(tmp_path)


@pytest.mark.parametrize(
    "containers",
    [
        CONTAINERS,
        json.loads(CORE_MANIFEST.with_name("schema.json").read_text())["items"][
            "properties"
        ]["used_by"]["items"]["enum"],
    ],
    ids=["manifest", "schema"],
)
def test_container_names_are_unique(containers: tuple[str, ...] | list[str]) -> None:
    assert len(containers) == len(set(containers))


@pytest.mark.parametrize(
    "name",
    [
        "LOCALDOMAIN",
        "RES_OPTIONS",
        "HOSTALIASES",
        "GCONV_PATH",
        "GLIBC_TUNABLES",
        "OPENSSL_CONF",
        "NODE_DEBUG",
        "MB_RUN_ID",
        "DLT_DATA_DIR",
        "PGP_PASSPHRASE",
        "OIDC_ISSUER",
        "MICROSOFT_TENANT_ID",
        "LOG_LEVEL",
        "SOURCES__SAMPLE_ECOMMERCE__TOKEN",
    ],
)
def test_project_names_are_pipeline_credentials_only(tmp_path: Path, name: str) -> None:
    with pytest.raises(SecretsError) as caught:
        load_manifest(write(tmp_path, ENTRY.format(name=name, used_by="jobs")))
    assert isinstance(caught.value, ManifestNameError)
    refusal = caught.value.refusal
    assert refusal.code == "secrets.refused"
    assert refusal.field == "secrets.yml[0].name"
    assert refusal.value == name
    assert refusal.rule
    assert refusal.suggestion is not None
    assert "operator" in refusal.suggestion
    assert "Compose override" in refusal.suggestion


@pytest.mark.parametrize(
    "name",
    [
        "SOURCES__SHOPIFY__ACCESS_TOKEN",
        "DESTINATION__DUCKDB__CREDENTIALS__TOKEN",
        "DBT_ENV_SECRET_X",
    ],
)
@pytest.mark.parametrize("consumer", ["api", "api, jobs", "jobs, api", "alertmanager"])
def test_project_credentials_belong_only_to_jobs(
    tmp_path: Path, name: str, consumer: str
) -> None:
    assert load_manifest(write(tmp_path, ENTRY.format(name=name, used_by="jobs"))).get(
        name
    )
    with pytest.raises(SecretsError) as caught:
        load_manifest(write(tmp_path, ENTRY.format(name=name, used_by=consumer)))
    assert isinstance(caught.value, ManifestNameError)
    assert caught.value.refusal.field == "secrets.yml[0].used_by"
    assert caught.value.refusal.value == name
    assert "[jobs]" in caught.value.refusal.rule
    assert caught.value.refusal.suggestion is not None
    assert "used_by: [jobs]" in caught.value.refusal.suggestion
