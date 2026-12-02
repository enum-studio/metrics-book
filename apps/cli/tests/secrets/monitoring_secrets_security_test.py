"""Native monitors receive only the names their manifest container owns."""

import json
import re
from pathlib import Path

import pytest
import yaml
from infisical_security_test import Fake
from infisical_security_test import infisical as infisical
from secrets_support import SOPS_METADATA, Mb

from metrics_book.monitoring_config import render_monitoring
from metrics_book.monitoring_paths import RUNTIME
from metrics_book.output.refusal import RefusalError
from metrics_book.project import WarehouseConfig, load_project
from metrics_book.secrets import load_manifest
from metrics_book.secrets.providers import (
    EnvProvider,
    InfisicalProvider,
    SopsProvider,
    exec_internal_argv,
)
from metrics_book_runner.warehouses import child_environment

MONITOR_NAMES = {
    "victoriametrics": {
        "MONITORING_API_KEY",
        "VICTORIAMETRICS_PASSWORD",
        "VICTORIAMETRICS_ADMIN_KEY",
    },
    "vmalert": {"VICTORIAMETRICS_PASSWORD"},
    "gatus": {"GATUS_TOKEN"},
    "postgres_exporter": {"DATA_SOURCE_NAME"},
    "alertmanager": {
        "ALERT_SMTP_PASSWORD",
        "ALERT_SLACK_WEBHOOK_URL",
        "ALERT_WEBHOOK_URL",
    },
}


@pytest.mark.parametrize("provider_name", ["env", "sops", "infisical"])
@pytest.mark.parametrize(
    ("container", "selected"),
    [(container, names) for container, names in MONITOR_NAMES.items()]
    + [("alertmanager", {name}) for name in MONITOR_NAMES["alertmanager"]],
)
def test_native_monitor_launch_is_scoped_to_its_manifest_container(
    project: Path,
    infisical: Fake,
    provider_name: str,
    container: str,
    selected: set[str],
    repo_root: Path,
    mb: Mb,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manifest = load_manifest(project)
    expected = MONITOR_NAMES[container]
    assert {s.name for s in manifest.for_container(container)} == expected
    service = yaml.safe_load((repo_root / "stack/compose.yml").read_text())["services"][
        container
    ]
    assert "env_file" not in service
    mapped = {
        source
        for name, value in service["environment"].items()
        if name not in {"GATUS_CONFIG_PATH", "ALERT_RECEIVER"}
        for source in (re.findall(r"\$\{([A-Z][A-Z0-9_]*)", value) if value else [name])
    }
    assert mapped == expected
    values = dict.fromkeys(selected, "synthetic-monitor-value")
    infisical.hold("/jobs", DATABASE_URL="synthetic-jobs-only")
    infisical.hold(f"/{container}", **values)
    encrypted = project / "secrets" / f"{container}.enc.yaml"
    encrypted.parent.mkdir(exist_ok=True)
    encrypted.write_text(yaml.safe_dump({**values, "sops": SOPS_METADATA}))
    render_monitoring(project, project / RUNTIME)
    if provider_name == "env":
        provider = EnvProvider({**values, "DATABASE_URL": "synthetic-host-only"})
        folder = values
    elif provider_name == "sops":
        provider = SopsProvider(project, project / "unused-age-identity")
        folder = dict.fromkeys(provider.names(container), "synthetic-monitor-value")
    else:
        provider = InfisicalProvider(
            "synthetic-project", "test", "https://secrets.example.com"
        )
        monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID", "synthetic-host")
        monkeypatch.setenv(
            "INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET", "synthetic-identity"
        )
        folder = provider.launch_folder(container)
        login, export = infisical.calls()
        assert login["argv"][0] == "login"
        assert export["argv"] == [
            "export",
            *provider.scope(container),
            "--format=json",
            "--telemetry=false",
            "-l",
            "info",
        ]
        assert export["argv"][export["argv"].index("--path") + 1] == f"/{container}"
    assert set(folder) == selected
    model = project / "model.yml"
    argv = exec_internal_argv(manifest, load_project(project), container, folder, model)
    assert argv[0:2] == ["docker", "compose"]
    assert "sops" not in argv and "infisical" not in argv
    assert "unused-age-identity" not in " ".join(argv)
    launch = yaml.safe_load(model.read_text())
    assert set(launch["services"]) == {container}
    assert launch["services"][container]["environment"] == service["environment"]
    if provider_name != "env":
        for stray in (
            "DATABASE_URL",
            "NODE_OPTIONS",
            "INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET",
        ):
            infisical.hold(f"/{container}", **values, **{stray: "synthetic-stray"})
            encrypted.write_text(
                yaml.safe_dump(
                    {**values, stray: "synthetic-stray", "sops": SOPS_METADATA}
                )
            )
            widened = (
                provider.launch_folder(container)
                if isinstance(provider, InfisicalProvider)
                else dict.fromkeys(provider.names(container), "synthetic")
            )
            with pytest.raises(RefusalError, match=r"outside .* manifest"):
                exec_internal_argv(
                    manifest, load_project(project), container, widened, model
                )
    calls = len(infisical.calls())
    refused = mb("start", "--container", "../jobs", "--json")
    assert refused.exit_code == 2
    assert "Invalid value" in refused.output
    assert len(infisical.calls()) == calls


def test_monitoring_api_key_is_not_given_to_gatus_or_job_children(
    project: Path, repo_root: Path
) -> None:
    manifest = load_manifest(project)
    credential = manifest.get("MONITORING_API_KEY")
    assert credential is not None
    assert credential.used_by == ("victoriametrics",)
    assert manifest.get("GATUS_TOKEN").used_by == ("jobs", "gatus")
    assert manifest.get("VICTORIAMETRICS_PASSWORD").used_by == (
        "api",
        "jobs",
        "victoriametrics",
        "vmalert",
    )
    assert manifest.get("VICTORIAMETRICS_ADMIN_KEY").used_by == ("victoriametrics",)
    monitored = set().union(*MONITOR_NAMES.values()) | {
        "BACKUP_DATABASE_URL",
        "WAREHOUSE_DIAGNOSTICS_DATABASE_URL",
        "BENCHMARK_WAREHOUSE_DATABASE_URL",
    }
    declared = {s.name for s in manifest.for_container("jobs")}
    for warehouse in ("duckdb", "postgres"):
        for kind in ("dlt_pipeline", "dbt_build"):
            policy = child_environment(WarehouseConfig(warehouse, {}), kind, declared)
            assert not monitored & (policy.inherited | policy.supplied)
    services = yaml.safe_load((repo_root / "stack/compose.yml").read_text())["services"]
    for container in ("gatus", "jobs"):
        assert "MONITORING_API_KEY" not in services[container]["environment"]
    assert (
        "MONITORING_API_KEY"
        not in (repo_root / "stack/monitoring/gatus.yml").read_text()
    )


def test_backup_age_identity_requires_the_named_isolated_container(
    project: Path,
) -> None:
    manifest = load_manifest(project)
    identities = [
        s for s in manifest.secrets if re.fullmatch("BACKUP_AGE_IDENTITY", s.name)
    ]
    assert not any(s in manifest.for_container("jobs") for s in identities)
    # The host wrapper injects the identity into the isolated restore worker only.
    isolated_restore_containers: tuple[str, ...] = ("restore",)
    assert all(s.used_by == isolated_restore_containers for s in identities)


def test_monitoring_account_is_declared_once_with_only_monitoring_role(
    repo_root: Path,
) -> None:
    paths = (
        "apps/cli/src/metrics_book/assets/project/service_accounts.yml",
        "examples/ecommerce/access/service_accounts.yml",
    )
    declarations = [yaml.safe_load((repo_root / path).read_text()) for path in paths]
    assert declarations[1] == [
        *declarations[0],
        {
            "name": "report_preview",
            "owner": "data@example.com",
            "roles": ["viewer"],
            "attributes": {},
            "credential_kinds": ["key_pair"],
            "max_key_age_days": 90,
        },
    ]
    assert declarations[0] == [
        {
            "name": "monitoring",
            "owner": "data@example.com",
            "roles": ["monitoring"],
            "attributes": {},
            "credential_kinds": ["api_key"],
            "max_key_age_days": 90,
        }
    ]
    assert "agent_readonly" not in json.dumps(declarations)
