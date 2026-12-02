from pathlib import Path

import pytest

from metrics_book.secrets import SecretsError, load_manifest
from metrics_book.secrets.manifest import WAREHOUSE_DBT_SECRETS

ENTRY = (
    "- name: {name}\n  used_by: [{consumer}]\n"
    "  description: Token\n  required: true\n  rotate_days: 90\n"
)


@pytest.mark.parametrize(
    "name",
    [
        "PUBLIC_BASE_URL",
        "NODE_ENV",
        "ALLOW_DEV_SIGN_IN",
        "TRUSTED_PROXIES",
        "CERBOS_URL",
        "ANFRA_URL",
        "PROJECT_ROOT",
        "MB_SECRETS_PROVIDER",
        "LOCALDOMAIN",
        "RES_OPTIONS",
        "HOSTALIASES",
        "GCONV_PATH",
        "GLIBC_TUNABLES",
        "OPENSSL_CONF",
        "NODE_DEBUG",
        "SOURCES__SAMPLE_ECOMMERCE__TOKEN",
        "SOURCES__SAMPLE_ECOMMERCE__SCALE",
        "DBT_ENV_SECRET_WAREHOUSE_PASSWORD",
        "DBT_ENV_SECRET_SNOWFLAKE_PRIVATE_KEY",
        "DBT_ENV_SECRET_BIGQUERY_PRIVATE_KEY",
        "DBT_ENV_SECRET_BIGQUERY_PRIVATE_KEY_ID",
        "DBT_ENV_SECRET_BIGQUERY_CLIENT_EMAIL",
        "SOURCES__",
        "DESTINATION__",
        "DBT_ENV_SECRET_",
        "DESTINATION__CONTACTS__API_KEY",
        "DESTINATION__UNKNOWN__CREDENTIALS__PASSWORD",
        "DESTINATION__POSTGRES__PASSWORD",
        "DESTINATION__DUCKDB__CREDENTIALS__",
    ],
)
def test_project_settings_are_refused(tmp_path: Path, name: str) -> None:
    (tmp_path / "secrets.yml").write_text(ENTRY.format(name=name, consumer="jobs"))
    with pytest.raises(SecretsError) as caught:
        load_manifest(tmp_path)
    refusal = caught.value.refusal
    assert refusal.code == "secrets.refused"
    assert refusal.field == "secrets.yml[0].name"
    assert refusal.value == name
    assert refusal.rule
    if name in WAREHOUSE_DBT_SECRETS:
        assert refusal.rule == "a warehouse supplies this dbt profile credential"
    if name == "DESTINATION__CONTACTS__API_KEY":
        assert refusal.suggestion == (
            "Add a sync to syncs.yml whose destination.secret_names lists this name."
        )
        return
    assert "operator's service environment in a Compose override" in refusal.suggestion
    assert "never project secrets.yml" in refusal.suggestion
    assert "outside the project" in refusal.suggestion


@pytest.mark.parametrize(
    "name",
    [
        "SOURCES__SHOPIFY__ACCESS_TOKEN",
        "DESTINATION__DUCKDB__CREDENTIALS__TOKEN",
        "DESTINATION__POSTGRES__CREDENTIALS__PASSWORD",
        "DBT_ENV_SECRET_X",
    ],
)
@pytest.mark.parametrize("consumer", ["api", "api, jobs", "serve_init", "anfra"])
def test_pipeline_credentials_belong_only_to_jobs(
    tmp_path: Path, name: str, consumer: str
) -> None:
    path = tmp_path / "secrets.yml"
    path.write_text(ENTRY.format(name=name, consumer="jobs"))
    assert load_manifest(tmp_path).get(name).used_by == ("jobs",)
    path.write_text(ENTRY.format(name=name, consumer=consumer))
    with pytest.raises(SecretsError) as caught:
        load_manifest(tmp_path)
    refusal = caught.value.refusal
    assert refusal.code == "secrets.refused"
    assert refusal.field == "secrets.yml[0].used_by"
    assert refusal.value == name
    assert "used_by: [jobs] exactly" in refusal.rule
    assert "used_by: [jobs]" in refusal.suggestion
