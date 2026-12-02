"""Delivery provisioning is explicit, scoped and keeps values out of output."""

import json
import re
from pathlib import Path

import pytest
import yaml
from secrets_support import Mb, names_held, stack_yml
from sync_adapter_test_support import register_sync_adapter

from metrics_book.project import load_project
from metrics_book.secrets import load_manifest
from metrics_book.secrets.provision import DELIVERY_ROLE_URLS, delivery_logins

SYNTHETIC = "a" * 48


def declare_delivery(project: Path, feature: str) -> None:
    if feature == "notification":
        stack = project / "stack.yml"
        stack.write_text(
            stack.read_text()
            + "\nnotifications: {email: true, email_from: sender@example.com}\n"
        )
        return
    if feature == "action":
        (project / "actions").mkdir(exist_ok=True)
        (project / "actions/send.yml").write_text(
            "label: Send\nentity: partners.partner\nfields: []\n"
            "target: {connection: crm, operation: send}\nroles: [admin]\n"
        )
        return
    (project / "syncs.yml").write_text("""version: 1
syncs:
  - name: contacts
    owner: '@operator'
    principal: sync_contacts
    model: model.shop.dim_contacts
    columns: {contact_id: id}
    primary_key: [contact_id]
    trigger: manual
    limits: {max_rows: 8}
    destination:
      adapter: fixture
      origin: https://recipient.example.com
      secret_names: [DESTINATION__CONTACTS__TOKEN]
""")


@pytest.mark.parametrize(
    "feature,warehouse,count",
    [
        ("action", "postgres", 1),
        ("notification", "duckdb", 1),
        ("sync", "duckdb", 2),
        ("sync", "postgres", 3),
    ],
)
def test_opt_in_selects_only_the_deployed_features_roles(
    project: Path,
    tree: Path,
    mb: Mb,
    monkeypatch: pytest.MonkeyPatch,
    feature: str,
    warehouse: str,
    count: int,
) -> None:
    register_sync_adapter(monkeypatch, "fixture")
    monkeypatch.setattr(
        "metrics_book.secrets.provision.make_value", lambda count: "a" * (count * 2)
    )
    (project / "stack.yml").write_text(stack_yml("env", warehouse))
    declare_delivery(project, feature)
    host, override = tree / "delivery.env", tree / "delivery.override.yml"
    result = mb(
        "provision",
        "--host-env",
        str(host),
        "--compose-override",
        str(override),
        "--enable-delivery",
        "--dry-run",
        "--json",
    )
    assert result.exit_code == 0, result.stdout
    document = json.loads(result.stdout)
    selected = DELIVERY_ROLE_URLS[:count]
    assert document["delivery_roles"] == [entry.role for entry in selected]
    assert SYNTHETIC not in result.stdout
    assert not host.exists() and not override.exists()
    assert document["changed"] == []
    assert document["activation_command"].endswith(
        "postgres bash /docker-entrypoint-initdb.d/activate_sender"
    )
    generated = set(document["generated"])
    for entry in DELIVERY_ROLE_URLS:
        assert (entry.password in generated) == (entry in selected)
        assert (f"JOBS_{entry.name}" in generated) == (entry in selected)
    loaded = load_project(project)
    assert delivery_logins(loaded) == selected
    manifest = load_manifest(project).applying_to(loaded.stack)
    for entry in DELIVERY_ROLE_URLS:
        secret = manifest.get(entry.name)
        assert bool(secret and secret.required) == (entry in selected)


@pytest.mark.parametrize("provider", ["env", "sops"])
def test_opt_in_writes_scoped_mappings_without_activating_a_database(
    project: Path,
    tree: Path,
    keys_dir: Path,
    mb: Mb,
    monkeypatch: pytest.MonkeyPatch,
    provider: str,
) -> None:
    monkeypatch.setattr(
        "metrics_book.secrets.provision.make_value", lambda count: "a" * (count * 2)
    )
    (project / "stack.yml").write_text(stack_yml(provider))
    declare_delivery(project, "action")
    host, override = tree / "delivery.env", tree / "delivery.override.yml"
    arguments = (
        "provision",
        "--host-env",
        str(host),
        "--compose-override",
        str(override),
        "--enable-delivery",
        "--json",
    )
    result = mb(*arguments)
    assert result.exit_code == 0, result.stdout
    assert SYNTHETIC not in result.stdout
    mappings = yaml.safe_load(override.read_text())["services"]
    assert set(mappings["postgres"]["environment"]) == {
        "MB_DELIVERY_ROLES",
        "SYNC_GRANT_CONSUMER_PASSWORD",
    }
    assert "sync_result_writer" not in override.read_text()
    assert "warehouse_export_reader" not in override.read_text()
    assert "MB_DELIVERY_ROLES=consumer\n" in host.read_text()
    assert "SYNC_RESULT_WRITER_PASSWORD=" not in host.read_text()
    if provider == "env":
        assert "SYNC_GRANT_DATABASE_URL" in mappings["jobs"]["environment"]
        assert "SYNC_GRANT_DATABASE_URL" not in mappings["api"]["environment"]
    else:
        assert set(mappings) == {"postgres"}
        assert "SYNC_GRANT_DATABASE_URL" in names_held(project, "jobs")
        assert "SYNC_GRANT_DATABASE_URL" not in names_held(project, "api")
    before = host.read_bytes()
    repeated = mb(*arguments)
    assert repeated.exit_code == 0, repeated.stdout
    assert host.read_bytes() == before
    assert SYNTHETIC not in repeated.stdout
    omitted = mb(
        "provision",
        "--host-env",
        str(host),
        "--compose-override",
        str(override),
        "--json",
    )
    assert omitted.exit_code == 2
    assert host.read_bytes() == before


def test_opt_in_refuses_a_project_without_outbound_features(
    project: Path, tree: Path, mb: Mb
) -> None:
    (project / "stack.yml").write_text(stack_yml("env"))
    result = mb(
        "provision",
        "--host-env",
        str(tree / "host.env"),
        "--compose-override",
        str(tree / "override.yml"),
        "--enable-delivery",
        "--dry-run",
        "--json",
    )
    assert result.exit_code == 2
    assert not (tree / "host.env").exists()


def test_sender_hba_include_lives_in_the_data_directory(repo_root: Path) -> None:
    """Only postgres and root may create the included file.

    A world-writable directory such as /tmp lets another process in the
    container create the file first and have its rules included. The server
    refuses to start unless it owns PGDATA with mode 0700 or 0750, so the
    include names the pinned image's PGDATA and the script writes nowhere else.
    """
    root = repo_root / "stack/postgres/init"
    # pg_hba.conf has no single quotes: a quoted name is read relative to it.
    includes = re.findall(
        r"^include\S*\s+(.*)$", (root / "pg_hba.conf").read_text(), re.M
    )
    pgdata = "/var/lib/postgresql/18/docker"
    assert f"PGDATA under {pgdata}." in (repo_root / "stack/compose.yml").read_text()
    assert includes == [f"{pgdata}/metrics-book-sender-hba.conf"]
    replay = (root / "05_sender_hba.sh").read_text()
    code = [line for line in replay.splitlines() if not line.lstrip().startswith("#")]
    assert not [line for line in code if "/tmp" in line]
    assert f"included={pgdata}\n" in replay
    assert 'target="$included/metrics-book-sender-hba.conf"' in replay
    assert 'mktemp "$included/' in replay
    assert '[[ -L "$target" ]]' in replay
    assert "stat -c '%U %a' \"$included\"" in replay
    for copy in (
        repo_root / "apps/cli/src/metrics_book/assets/stack/postgres/init",
        repo_root / "examples/ecommerce/.metrics_book/stack/postgres/init",
    ):
        for name in ("pg_hba.conf", "05_sender_hba.sh"):
            assert (copy / name).read_bytes() == (root / name).read_bytes()


def test_sender_hba_is_opt_in_and_health_replay_cannot_enable_roles(
    repo_root: Path,
) -> None:
    root = repo_root / "stack/postgres/init"
    hba = (root / "pg_hba.conf").read_text()
    assert hba.index(
        "include_if_exists /var/lib/postgresql/18/docker/metrics-book-sender-hba.conf\n"
    ) < hba.index("host all all all reject")
    replay = (root / "05_sender_hba.sh").read_text()
    assert "alter role" not in replay.lower()
    assert "PASSWORD" not in replay
    assert "host metrics_book sync_grant_consumer all scram-sha-256" in replay
    assert "host warehouse warehouse_export_reader all scram-sha-256" in replay
    operator = root / "activate_sender"
    assert operator.suffix not in {".sh", ".sql", ".gz", ".xz", ".zst"}
    source = operator.read_text()
    assert "\\getenv consumer_password SYNC_GRANT_CONSUMER_PASSWORD" in source
    assert "pg_auth_members" in source and "pg_shdepend" in source
    assert "rolsuper or rolcreatedb or rolcreaterole" in source
    assert "\\if :activate_result" in source and "\\if :activate_export" in source
    assert "set local password_encryption='scram-sha-256'" in source

    assert source.index("set track_activities=off;") < source.index("begin;")
    assert source.index("set track_activities=off;") < source.index(
        "\\getenv consumer_password"
    )
    bundled = (
        repo_root
        / "apps/cli/src/metrics_book/assets/stack/postgres/init/activate_sender"
    )
    assert bundled.read_bytes() == operator.read_bytes()
