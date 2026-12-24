"""Offline export eligibility uses real Git, YAML, AML and manifest files."""

import json
import os
import pkgutil
import shutil
import subprocess
import sysconfig
import venv
from collections.abc import Callable
from copy import deepcopy
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import psycopg
import pytest
import testkit
import yaml
from sync_adapter_test_support import (
    TEST_ADAPTER,
    adapter_prelude,
    write_adapter_registry,
)
from testkit.dbt import run_dbt
from typer.testing import CliRunner

from metrics_book.assets import ASSETS
from metrics_book.checks.project_files import main
from metrics_book.checks.registry import checks_for, invocations
from metrics_book.checks.syncs import (
    DBT_MANIFEST,
    check_build_root,
    check_root,
    declared_fields,
    field_resolver,
    publish_materialization,
    resolve_fields,
)
from metrics_book.cli import app
from metrics_book.dbt_packages import pinned_lock
from metrics_book.definition_digest import definition_digest
from metrics_book.output.refusal import RefusalError
from metrics_book.project import ProjectError, load_project, parse_yaml, sync_adapters
from metrics_book.project.codeowners import REVIEW_PATHS
from metrics_book.project.column_tags import Lineage, trace_lineage
from metrics_book.project.policy_tags import load_policy_tags
from metrics_book.project.sync_adapters import AdapterDescriptor
from metrics_book.project.syncs import parse_syncs, public_origin
from metrics_book.sync_catalog import sync_catalog
from metrics_book_runner import warehouses
from metrics_book_runner.cli import Run, run_when_free

ADAPTER = AdapterDescriptor(
    name="test_contacts",
    revision="a" * 40,
    method="PUT",
    path="/contacts/{key}",
    auth_header="Authorization",
    scalar_encodings=(
        ("text", "utf8"),
        ("integer", "decimal_string"),
        ("decimal", "decimal_string"),
        ("boolean", "json_boolean"),
        ("date", "iso_date"),
        ("timestamp", "rfc3339_offset"),
    ),
    replay="idempotent",
    acknowledgement="all_rows_or_raise",
)

PACKAGES = {"packages": [{"package": "dbt-labs/dbt_utils", "version": "1.4.1"}]}
# dbt 1.12.6 hashes the declarations with their original metadata.
PIN = {
    "name": "dbt_utils",
    "git": "https://github.com/dbt-labs/dbt-utils.git",
    "revision": "49b932cb1f6fd0f7dfbf9048512db6415f570b20",
}
LOCK_DATA = {"packages": [PIN], "sha1_hash": "8b27037b26f3f630c6661194d2470e720c49f6ee"}


@pytest.mark.parametrize("check", [check_root, check_build_root])
@pytest.mark.parametrize(
    "entry",
    [
        {"package": "dbt-labs/dbt_utils", "version": "1.4.1"},
        {"tarball": "https://example.com/package.tar.gz", "name": "utils"},
        {"local": "utils"},
        {"git": "https://example.com/utils.git"},
        *[
            {"git": "https://example.com/utils.git", "revision": revision}
            for revision in ("main", "1.4.1", "a" * 7, "g" * 40, "A" * 40, "a" * 40)
        ],
    ],
)
def test_lock_pins_every_package_content(
    project: Path, check: Callable[..., object], entry: dict[str, str]
) -> None:
    pinned = PIN
    write(project, "transform/packages.yml", PACKAGES)
    write(
        project,
        "transform/package-lock.yml",
        {**LOCK_DATA, "packages": [pinned, {"name": "extra", **entry}]},
    )
    git(project, "add", "transform/package-lock.yml")
    git(project, "commit", "-m", "Review package contents")
    result = check(project, adapters=(ADAPTER,))
    assert result[0]["code"] == "sync.package_contents_unpinned"
    assert result[0]["field"] == "transform/package-lock.yml"
    assert result[0]["value"] == "invalid"
    assert "git ls-remote" in result[0]["suggestion"]


@pytest.mark.parametrize("check", [check_root, check_build_root])
def test_packages_require_a_tracked_lock(
    project: Path, check: Callable[..., object]
) -> None:
    write(project, "transform/packages.yml", PACKAGES)
    for present in (False, True):
        if present:
            write(project, "transform/package-lock.yml", LOCK_DATA)
        result = check(project, adapters=(ADAPTER,))
        assert isinstance(result, list)
        assert result[0]["code"] == "sync.package_lock_untracked"
        assert result[0]["field"] == "transform/package-lock.yml"
        assert "restore its reviewed Git pins" in result[0]["suggestion"]
        assert "dbt deps" not in result[0]["suggestion"]
        assert "commit transform/package-lock.yml" in result[0]["suggestion"]
    git(project, "add", "transform/package-lock.yml")
    git(project, "commit", "-m", "Pin packages")
    assert check(project, adapters=(ADAPTER,)) == [], check(
        project, adapters=(ADAPTER,)
    )


def test_fresh_sync_keeps_pins_after_template_install_and_remove(
    project: Path, tmp_path_factory: pytest.TempPathFactory
) -> None:
    root = tmp_path_factory.mktemp("fresh_sync") / "project"
    testkit.project(root, "test", code_owner="@your-github-handle")
    for folder in ("access", "semantic", "transform/target"):
        shutil.copytree(project / folder, root / folder, dirs_exist_ok=True)
    for name in ("syncs.yml", "secrets.yml"):
        (root / name).write_bytes((project / name).read_bytes())
    # The template declares pii, which would mask a pii key (sync.key_masked);
    # this case is about pins, so its key is no pii.
    path = root / DBT_MANIFEST
    manifest = json.loads(path.read_text())
    manifest["nodes"]["model.test.dim_contacts"]["columns"]["contact_id"]["meta"] = {
        "pii": False
    }
    path.write_text(json.dumps(manifest))
    copy_codeowners(project, root)
    git(root, "add", ".github/CODEOWNERS")
    git(root, "commit", "-m", "Set protected owner")
    git(root, "checkout", "-b", "feature")
    git(root, "remote", "add", "origin", root.as_uri())
    git(root, "update-ref", "refs/remotes/origin/main", "main")
    for operation in (None, "install", "remove"):
        if operation:
            result = CliRunner().invoke(
                app, ["templates", operation, "ecommerce", "--project", str(root)]
            )
            assert result.exit_code == 0, result.output
        git(root, "add", "--all")
        git(root, "commit", "--allow-empty", "-m", "Review sync project")
        assert check_root(root, adapters=(ADAPTER,), protected_base="main") == []


@pytest.mark.parametrize("stale", [False, True])
def test_catalog_refuses_mutable_package_contents(project: Path, stale: bool) -> None:
    write(project, "transform/packages.yml", PACKAGES)
    write(
        project,
        "transform/package-lock.yml",
        {
            **LOCK_DATA,
            "sha1_hash": "stale" if stale else LOCK_DATA["sha1_hash"],
            "packages": [PIN]
            if stale
            else [{**PIN, "git": "https://{{ env_var('PACKAGE_HOST') }}/utils.git"}],
        },
    )
    with pytest.raises(RefusalError) as error:
        sync_catalog(project, "a" * 40)
    assert error.value.refusals[0].code == (
        "sync.package_lock_untracked" if stale else "sync.package_contents_unpinned"
    )


@pytest.mark.parametrize("filename", ["packages.yml", "dependencies.yml"])
@pytest.mark.parametrize("check", [check_root, check_build_root])
@pytest.mark.parametrize(
    ("state", "value"),
    [
        ("symlink", "symlink"),
        (".gitignore", "ignored"),
        ("transform/.gitignore", "ignored"),
        (".git/info/exclude", "ignored"),
        ("stale", "stale"),
        ("removed", "unused"),
        ("valid", None),
        ("executable", None),
    ],
)
def test_lock_must_be_regular_visible_and_current(
    project: Path,
    filename: str,
    check: Callable[..., object],
    state: str,
    value: str | None,
) -> None:
    write(project, f"transform/{filename}", PACKAGES)
    if filename == "dependencies.yml":
        write(
            project,
            f"transform/{filename}",
            {**PACKAGES, "projects": [{"name": "analytics"}]},
        )
    lock = project / "transform/package-lock.yml"
    write(project, "transform/package-lock.yml", LOCK_DATA)
    if state == "symlink":
        lock.unlink()
        lock.symlink_to(filename)
    if state == "executable":
        lock.chmod(0o755)
    git(project, "add", f"transform/{filename}", "transform/package-lock.yml")
    git(project, "commit", "-m", "Pin packages")
    if value == "ignored":
        (project / state).write_text("package-lock.yml\n")
    if state == "stale":
        write(
            project,
            f"transform/{filename}",
            {"packages": [{"package": "dbt-labs/dbt_utils", "version": "1.4.0"}]},
        )
    if state == "removed":
        write(project, f"transform/{filename}", {"packages": []})
    if state in ("stale", "removed"):
        git(project, "add", f"transform/{filename}")
        git(project, "commit", "-m", "Change declared packages")
    result = check(project, adapters=(ADAPTER,))
    assert isinstance(result, list)
    if state in ("valid", "executable"):
        assert result == [], result
        return
    assert result[0]["code"] == "sync.package_lock_untracked"
    assert result[0]["value"] == value
    if value == "ignored":
        assert "Remove" in result[0]["suggestion"]
    if state == "removed":
        assert "git rm transform/package-lock.yml" in result[0]["suggestion"]
        git(project, "rm", "transform/package-lock.yml")
    elif state == "symlink":
        assert "regular" in result[0]["suggestion"]
        lock.unlink()
        write(project, "transform/package-lock.yml", LOCK_DATA)
        git(project, "add", "transform/package-lock.yml")
    else:
        return
    git(project, "commit", "-m", "Follow lock recovery")
    if check is check_build_root:
        git(project, "checkout", "main")
        git(project, "merge", "--no-ff", "feature", "-m", "Review lock recovery")
    assert check(project, adapters=(ADAPTER,)) == []


@pytest.mark.parametrize("state", ["staged", "modified", "deleted"])
def test_build_refuses_uncommitted_lock(project: Path, state: str) -> None:
    write(project, "transform/packages.yml", {"packages": [{"local": "utils"}]})
    write(project, "transform/package-lock.yml", {"packages": []})
    lock = project / "transform/package-lock.yml"
    if state != "staged":
        git(project, "add", str(lock))
        git(project, "commit", "-m", "Pin lock")
        if state == "deleted":
            lock.unlink()
        else:
            lock.write_text("packages: []\n# Changed.\n")
    else:
        git(project, "add", str(lock))
    result = check_build_root(project, adapters=(ADAPTER,))
    assert result[0]["code"] == "sync.package_lock_untracked"
    assert result[0]["value"] == "uncommitted"


@pytest.mark.parametrize(
    "path",
    [
        "transform/logs/x",
        "pipelines/__pycache__/x.pyc",
        os.fsdecode(b"transform/logs/\xff"),
    ],
)
def test_tracked_generated_definition_refuses(project: Path, path: str) -> None:
    if "\udcff" in path:
        blob = git(project, "hash-object", "-w", "syncs.yml")
        git(project, "update-index", "--add", "--cacheinfo", "100644", blob, path)
    else:
        target = project / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("generated")
        git(project, "add", "-f", path)
    git(project, "commit", "-m", "Track generated definition")
    for check in (check_root, check_build_root):
        result = check(project, adapters=(ADAPTER,))
        assert result[0]["code"] == "sync.review_unverified"
        assert result[0]["value"] == path
    git(project, "rm", "-q", "--cached", path)
    result = check_build_root(project, adapters=(ADAPTER,))
    assert result[0]["code"] == "sync.review_unverified"
    assert result[0]["value"] == path


@pytest.mark.usefixtures("review_owner")
def test_build_json_keeps_lock_value(
    project: Path, repo_root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write(project, "transform/packages.yml", {"packages": [{"local": "utils"}]})
    (project / "compose.yml").write_bytes(
        (repo_root / "stack/compose.yml").read_bytes()
    )
    (project / "access/policies/admin.yaml").write_bytes(
        (repo_root / "examples/ecommerce/access/policies/admin.yaml").read_bytes()
    )
    monkeypatch.chdir(project)
    result = CliRunner().invoke(app, ["build", "--core", str(repo_root), "--json"])
    assert result.exit_code == 1, result.output
    item = json.loads(result.stdout)["refusals"][0]
    assert item["code"] == "sync.package_lock_untracked", result.output
    assert item["value"] == "untracked"
    assert "restore its reviewed Git pins" in item["suggestion"]
    assert str(Path.home()) not in result.stdout


def test_package_hash_uses_dbt_rendering(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("MB_TEST_PACKAGE_VERSION", "1.4.1")
    write(
        project,
        "transform/packages.yml",
        {
            "packages": [
                {
                    "package": "dbt-labs/dbt_utils",
                    "version": "{{ env_var('MB_TEST_PACKAGE_VERSION') }}",
                }
            ]
        },
    )
    write(
        project,
        "transform/package-lock.yml",
        {"packages": [PIN], "sha1_hash": "1229081aa76d3c2c5d35615eeddef9b08b8a1041"},
    )
    git(project, "add", "transform/package-lock.yml")
    git(project, "commit", "-m", "Pin rendered packages")
    assert check_root(project, adapters=(ADAPTER,)) == []


@pytest.mark.parametrize("packages", [["dbt-labs/dbt_utils"], [1], {"a": 1}, "both"])
@pytest.mark.parametrize("check", [check_root, check_build_root])
def test_malformed_packages_refuse(
    project: Path, packages: object, check: Callable[..., object]
) -> None:
    write(
        project,
        "transform/packages.yml",
        PACKAGES if packages == "both" else {"packages": packages},
    )
    if packages == "both":
        write(project, "transform/dependencies.yml", PACKAGES)
    write(project, "transform/package-lock.yml", LOCK_DATA)
    git(project, "add", "transform/package-lock.yml")
    git(project, "commit", "-m", "Pin packages")
    result = check(project, adapters=(ADAPTER,))
    assert isinstance(result, list)
    assert result[0]["code"] == "project.unusable"
    assert result[0]["field"] == (
        "transform/dependencies.yml" if packages == "both" else "transform/packages.yml"
    )


def git(root: Path, *args: str) -> str:
    return subprocess.run(
        ["git", *args], cwd=root, check=True, capture_output=True, text=True
    ).stdout.strip()


def write(root: Path, name: str, value: object) -> None:
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(yaml.safe_dump(value))


@pytest.fixture
def review_owner(project: Path) -> None:
    copy_codeowners(project, project)
    git(project, "add", ".github/CODEOWNERS")
    git(project, "commit", "-m", "Configure review owner")


def copy_codeowners(source: Path, root: Path) -> None:
    (root / ".github").mkdir(exist_ok=True)
    (root / ".github/CODEOWNERS").write_bytes((source / "CODEOWNERS").read_bytes())


@pytest.fixture(scope="module")
def prepared_project(tmp_path_factory: pytest.TempPathFactory) -> Path:
    root = tmp_path_factory.mktemp("sync_definitions")
    git(root, "init", "-b", "main")
    git(root, "config", "user.email", "test@example.com")
    git(root, "config", "user.name", "Test")
    files = yaml.safe_load("""
stack.yml:
  {format: 4, name: test, core: 0.1.0, warehouse: {type: duckdb, settings: {}},
   secrets: {provider: env}, schedules: [], checks: {'off': []},
   search: {provider: openai, model: text-embedding-3-large}}
access/service_accounts.yml:
  [{name: sync_contacts, owner: data@example.com, roles: [contacts_exporter],
    attributes: {}, credential_kinds: [key_pair], max_key_age_days: 90}]
secrets.yml:
  [{name: DESTINATION__CONTACTS__API_KEY, used_by: [jobs],
    description: Synthetic destination, required: true, rotate_days: 90}]
access/policies/sync.yaml:
  resourcePolicy:
    resource: sync
    version: default
    rules: [{actions: [send], effect: EFFECT_ALLOW, roles: [contacts_exporter]}]
syncs.yml:
  version: 1
  syncs:
    - {name: contacts, owner: '@example/data', principal: sync_contacts,
       model: model.test.dim_contacts, columns: {contact_id: external_id},
       primary_key: [contact_id], trigger: after_publish,
       limits: {max_rows: 8},
       destination: {adapter: test_contacts, origin: https://recipient.example.com,
                     secret_names: [DESTINATION__CONTACTS__API_KEY]}}
""")
    for name, document in files.items():
        write(root, name, document)
    (root / ".gitignore").write_text("transform/target/\n")
    (root / "CODEOWNERS").write_text("* @example/data\n")
    git(root, "add", "stack.yml", "CODEOWNERS")
    git(root, "commit", "-m", "Establish review gate")
    git(root, "checkout", "-b", "feature")
    git(root, "remote", "add", "origin", root.as_uri())
    git(root, "update-ref", "refs/remotes/origin/main", "main")
    git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    git(root, "update-ref", "refs/remotes/origin/feature", "HEAD")
    git(root, "branch", "--set-upstream-to=origin/feature")
    node = dict(
        resource_type="model",
        package_name="test",
        name="dim_contacts",
        alias="dim_contacts",
        schema="marts",
        fqn=["test", "marts", "dim_contacts"],
        config=dict(materialized="table", contract=dict(enforced=True)),
        meta={"pii": False},
        columns={"contact_id": dict(data_type="text", meta={"pii": True})},
    )
    tests = {
        f"test.test.{kind}": dict(
            resource_type="test",
            test_metadata=dict(name=kind, kwargs={"column_name": "contact_id"}),
            depends_on=dict(nodes=["model.test.dim_contacts"]),
        )
        for kind in ("unique", "not_null")
    }
    macro = root / "transform/macros/generate_schema_name.sql"
    macro.parent.mkdir(parents=True)
    macro.write_bytes((ASSETS / "project/generate_schema_name.sql").read_bytes())
    (macro.parent / "json_values.sql").write_bytes(
        (ASSETS / "project/json_values.sql").read_bytes()
    )
    path = root / "transform/target/manifest.json"
    path.parent.mkdir(parents=True)
    manifest = dict(
        metadata=dict(project_name="test"),
        macros={
            name: dict(
                name=name,
                package_name="test",
                original_file_path="macros/generate_schema_name.sql",
            )
            for name in (
                "generate_schema_name",
                "default__marts_schema_name",
                "duckdb__marts_schema_name",
                "generate_database_name",
                "default__marts_database_name",
                "duckdb__marts_database_name",
            )
        },
        nodes={"model.test.dim_contacts": node, **tests},
    )
    path.write_text(json.dumps(manifest))
    path = root / "semantic/contacts.aml"
    path.parent.mkdir()
    path.write_text("""Model dim_contacts {
      data_source_name: 'serve'
      table_name: '"marts"."dim_contacts"'
      dimension contact_id { type: 'text' definition: @sql {{ #SOURCE.contact_id }};; }
    }
    @tag('domain:crm')
    Dataset contacts { models: [dim_contacts] }
    """)
    # crm is a restricted domain, so every field of contacts is restricted.
    (root / "access/domains.yml").write_text(
        "domains:\n  crm:\n    owner: crm@example.com\n    restricted: true\n"
        "  partners:\n    owner: partners@example.com\n"
    )
    return root


@pytest.fixture
def project(
    tmp_path: Path, prepared_project: Path, registered_sync_adapter: None
) -> Path:
    shutil.copytree(prepared_project, tmp_path, dirs_exist_ok=True, symlinks=True)
    git(tmp_path, "remote", "set-url", "origin", tmp_path.as_uri())
    return tmp_path


def findings(root: Path) -> list[dict[str, object]]:
    return check_root(root, adapters=(ADAPTER,))


@pytest.fixture
def manifest_parses(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    parsed: list[str] = []

    def read(relative: str, text: str) -> object:
        if relative == DBT_MANIFEST:
            parsed.append(text)
        return parse_yaml(relative, text)

    monkeypatch.setattr("metrics_book.checks.syncs.parse_yaml", read)
    return parsed


def test_sync_check_and_catalog_each_parse_one_manifest(
    project: Path, manifest_parses: list[str]
) -> None:
    syncs = yaml.safe_load((project / "syncs.yml").read_text())
    accounts = yaml.safe_load((project / "access/service_accounts.yml").read_text())
    secrets = yaml.safe_load((project / "secrets.yml").read_text())
    sync, account, secret = deepcopy((syncs["syncs"][0], accounts[0], secrets[0]))
    sync["name"] = "contact_ids"
    sync["principal"] = account["name"] = "contact_id_exporter"
    sync["destination"]["secret_names"] = ["DESTINATION__CONTACT_IDS__API_KEY"]
    secret["name"] = sync["destination"]["secret_names"][0]
    syncs["syncs"].append(sync)
    write(project, "syncs.yml", syncs)
    write(project, "access/service_accounts.yml", [*accounts, account])
    write(project, "secrets.yml", [*secrets, secret])

    assert findings(project) == []
    assert len(manifest_parses) == 1
    catalog = sync_catalog(project, "a" * 40)
    assert isinstance(catalog["syncs"], list)
    assert [entry["name"] for entry in catalog["syncs"]] == ["contacts", "contact_ids"]
    assert manifest_parses == [manifest_parses[0]] * 2


def test_resolver_reparses_changed_manifest_even_after_a_refusal(
    project: Path, manifest_parses: list[str]
) -> None:
    declared = load_project(project)
    resolve = field_resolver(declared)
    sync = declared.syncs[0]
    path = project / DBT_MANIFEST
    original = path.read_text() + "\n"
    path.write_text(original)
    expected = resolve(sync)
    assert resolve(sync) == expected
    assert manifest_parses == [original]

    path.write_bytes(original.replace("\n", "\r\n").encode())
    assert resolve(sync) == expected
    assert manifest_parses == [original, original]
    path.write_text("{")
    with pytest.raises(ProjectError, match=r"manifest\.json"):
        resolve(sync)
    path.write_text(original)
    assert resolve(sync) == expected
    assert manifest_parses == [original, original, "{", original]


def test_valid_definition_and_manifest_classification(project: Path) -> None:
    assert findings(project) == []
    fields = resolve_fields(load_project(project), load_project(project).syncs[0])
    assert [(f.dataset, f.column, f.field, f.restricted) for f in fields] == [
        ("contacts", "contact_id", "dim_contacts.contact_id", True)
    ]
    incompatible = replace(ADAPTER, scalar_encodings=(("integer", "decimal_string"),))
    refusal = check_root(project, adapters=(incompatible,))
    assert refusal[0]["code"] == "sync.non_idempotent"
    assert "recipient.example.com" not in json.dumps(refusal)


def test_unregistered_sync_adapter_names_its_cause(project: Path) -> None:
    refusal = check_root(project)[0]
    assert (refusal["code"], refusal["field"], refusal["value"]) == (
        "sync.adapter_unregistered",
        "destination.adapter",
        "test_contacts",
    )
    assert "recipient.example.com" not in json.dumps(refusal)


@pytest.mark.parametrize(
    "name",
    [
        "DESTINATION__DUCKDB__CREDENTIALS__TOKEN",
        "DESTINATION__POSTGRES__CREDENTIALS__PASSWORD",
    ],
)
def test_sync_cannot_send_a_warehouse_credential(project: Path, name: str) -> None:
    entries = yaml.safe_load((project / "secrets.yml").read_text())
    entries[0]["name"] = name
    write(project, "secrets.yml", entries)
    document = yaml.safe_load((project / "syncs.yml").read_text())
    document["syncs"][0]["destination"]["secret_names"] = [name]
    write(project, "syncs.yml", document)
    finding = findings(project)[0]
    assert (finding["code"], finding["field"], finding["value"]) == (
        "project.unusable",
        "destination.secret_names",
        name,
    )
    assert "API_KEY" in str(finding["suggestion"])


def test_every_warehouse_declares_its_publish_materialization() -> None:
    requirements = json.loads((ASSETS / "publish_materialization.json").read_text())
    registered = {
        module.name for module in pkgutil.iter_modules(warehouses.__path__)
    } - warehouses.SUPPORT_MODULES
    assert registered <= requirements.keys()


UNSUPPORTED = sorted(
    name
    for name, value in json.loads(
        (ASSETS / "publish_materialization.json").read_text()
    ).items()
    if value == "unsupported"
)


def test_some_warehouse_declares_no_sync() -> None:
    assert UNSUPPORTED


@pytest.mark.parametrize("warehouse_type", ["duckdb", "postgres"])
@pytest.mark.parametrize("value", ["view", False, 1, [], {}])
def test_invalid_publish_materialization_is_a_refusal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, warehouse_type: str, value: object
) -> None:
    monkeypatch.setattr("metrics_book.checks.syncs.ASSETS", tmp_path)
    (tmp_path / "publish_materialization.json").write_text(
        json.dumps({warehouse_type: value})
    )
    with pytest.raises(RefusalError) as caught:
        publish_materialization(warehouse_type)
    refusal = caught.value.refusals[0]
    assert refusal.code == "project.unusable"
    assert refusal.field == f"publish_materialization.json.{warehouse_type}"
    assert refusal.value == json.dumps(value)
    assert refusal.rule and refusal.suggestion


@pytest.mark.parametrize(
    "content",
    ["{", "null", "[]", '"table"', pytest.param("[" * 10000 + "]" * 10000, id="deep")],
)
def test_malformed_publish_contract_is_a_refusal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, content: str
) -> None:
    monkeypatch.setattr("metrics_book.checks.syncs.ASSETS", tmp_path)
    (tmp_path / "publish_materialization.json").write_text(content)
    with pytest.raises(RefusalError) as caught:
        publish_materialization("duckdb")
    refusal = caught.value.refusals[0]
    assert refusal.code == "project.unusable"
    assert refusal.field == "publish_materialization.json"
    assert refusal.value and refusal.rule and refusal.suggestion


def test_missing_publish_contract_is_a_refusal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("metrics_book.checks.syncs.ASSETS", tmp_path)
    with pytest.raises(RefusalError) as caught:
        publish_materialization("duckdb")
    refusal = caught.value.refusals[0]
    assert refusal.code == "project.unusable"
    assert refusal.field == "publish_materialization.json"
    assert refusal.value == "FileNotFoundError"
    assert refusal.rule and refusal.suggestion


@pytest.mark.parametrize("warehouse_type", [*UNSUPPORTED, "no_such_warehouse"])
def test_sync_refuses_a_warehouse_that_declares_no_sync(warehouse_type: str) -> None:
    with pytest.raises(RefusalError) as caught:
        publish_materialization(warehouse_type)
    refusal = caught.value.refusals[0]
    assert refusal.code == "sync_warehouse_unsupported"
    assert refusal.field == "warehouse.type"
    assert refusal.value == warehouse_type
    assert refusal.suggestion == "Remove the sync from syncs.yml."


@pytest.mark.parametrize("warehouse_type", ["duckdb", "postgres"])
def test_sync_keeps_the_materialization_a_supporting_warehouse_declares(
    warehouse_type: str,
) -> None:
    # Both serve a mart built as a table: duckdb's in its lake, postgres's in a
    # run's own schema.
    assert publish_materialization(warehouse_type) is None


@pytest.mark.parametrize("warehouse_type", UNSUPPORTED)
def test_eligibility_refuses_a_warehouse_that_declares_no_sync(
    project: Path, warehouse_type: str
) -> None:
    loaded = load_project(project)
    warehouse = replace(loaded.stack.warehouse, type=warehouse_type)
    loaded = replace(loaded, stack=replace(loaded.stack, warehouse=warehouse))
    with pytest.raises(RefusalError) as caught:
        resolve_fields(loaded, loaded.syncs[0])
    refusal = caught.value.refusals[0]
    assert refusal.code == "sync_warehouse_unsupported"
    assert refusal.value == warehouse_type
    (project / "transform/target/manifest.json").unlink()
    with pytest.raises(RefusalError) as missing_manifest:
        resolve_fields(loaded, loaded.syncs[0])
    assert missing_manifest.value.refusals[0].code == refusal.code


@pytest.mark.parametrize("materialized", ["external", "incremental", "view"])
def test_sync_refuses_a_mart_the_warehouse_cannot_publish(
    project: Path, materialized: str
) -> None:
    path = project / "transform/target/manifest.json"
    manifest = json.loads(path.read_text())
    manifest["nodes"]["model.test.dim_contacts"]["config"]["materialized"] = (
        materialized
    )
    path.write_text(json.dumps(manifest))
    refusals = findings(project)
    assert len(refusals) == 1
    refusal = refusals[0]
    assert refusal["code"] == "project.unusable"
    assert refusal["field"] == "model"
    assert refusal["value"] == "model.test.dim_contacts"
    assert "table" in refusal["suggestion"]
    why = "whole into every generation" if materialized == "incremental" else "only"
    assert f"not {materialized!r}" in str(refusal), refusal
    assert why in str(refusal), refusal
    manifest["nodes"]["model.test.dim_contacts"]["config"]["materialized"] = "table"
    path.write_text(json.dumps(manifest))
    assert findings(project) == []


@pytest.fixture(params=["duckdb", "postgres"])
def parsed_project(
    project: Path, request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch
) -> Path:
    stack = yaml.safe_load((project / "stack.yml").read_text())
    stack["warehouse"]["type"] = request.param
    write(project, "stack.yml", stack)
    transform = project / "transform"
    write(
        transform, "dbt_project.yml", dict(name="test", version="1.0.0", profile="test")
    )
    target = dict(type=request.param, schema="marts", threads=1)
    if request.param == "postgres":
        target.update(
            host="localhost", user="test", password="", port=5432, dbname="db"
        )
    else:
        target["path"] = ":memory:"
    write(
        transform,
        "profiles.yml",
        dict(test=dict(target="prod", outputs={"prod": target})),
    )
    macro = (
        Path(__file__).resolve().parents[4]
        / "examples/ecommerce/transform/macros/generate_schema_name.sql"
    )
    (transform / "macros").mkdir(exist_ok=True)
    (transform / "macros/generate_schema_name.sql").write_text(macro.read_text())
    (transform / "macros/json_values.sql").write_text(
        (macro.parent / "json_values.sql").read_text()
    )
    model = transform / "models/marts/dim_contacts.sql"
    model.parent.mkdir(parents=True)
    model.write_text("select cast('contact' as text) as contact_id")
    (model.parent / "marts.yml").write_text("""version: 2
models:
  - name: dim_contacts
    config:
      materialized: table
      contract: {enforced: true}
      meta: {pii: false}
    columns: [{name: contact_id, data_type: text, meta: {pii: true},
               data_tests: [unique, not_null]}]
""")
    shadow = transform / "models/staging/shadow.sql"
    shadow.parent.mkdir()
    shadow.write_text(model.read_text())
    (shadow.parent / "staging.yml").write_text(
        (model.parent / "marts.yml")
        .read_text()
        .replace("name: dim_contacts", "name: shadow")
        .replace(
            "      contract:",
            "      alias: dim_contacts\n      schema: marts\n      contract:",
        )
        .replace("pii: true", "pii: false")
    )
    monkeypatch.setenv("DBT_SEND_ANONYMOUS_USAGE_STATS", "false")
    monkeypatch.setenv("MB_RUN_ID", "00000000-0000-0000-0000-000000000000")
    run_dbt("parse", "--profiles-dir", ".", cwd=transform)
    return project


@pytest.mark.parametrize(
    "parsed_project,bypass",
    [
        ("postgres", "paths"),
        ("postgres", "dispatch"),
        ("duckdb", "paths"),
        ("duckdb", "project_name"),
        ("postgres", "env_var"),
        ("duckdb", "package"),
    ],
    indirect=["parsed_project"],
)
def test_raw_macro_bypass_refuses(parsed_project: Path, bypass: str) -> None:
    transform = parsed_project / "transform"
    folder = transform / ("custom_macros" if bypass == "paths" else "macros")
    if bypass == "package":
        folder = transform / "dbt_packages/project_name/macros"
        write(
            folder.parent, "dbt_project.yml", dict(name="project_name", version="1.0.0")
        )
        declaration = dict(
            git="https://example.com/project_name.git", revision="a" * 40
        )
        packages = dict(packages=[declaration])
        write(transform, "packages.yml", packages)
        reviewed = dict(packages=[dict(name="project_name", **declaration)])
        locked = yaml.safe_load(pinned_lock(packages, yaml.safe_dump(reviewed)))
        write(transform, "package-lock.yml", locked)
        git(parsed_project, "add", "transform/package-lock.yml")
        git(parsed_project, "commit", "-m", "Pin shadowing package")
    folder.mkdir(parents=True, exist_ok=True)
    text = (
        (ASSETS / "project/generate_schema_name.sql")
        .read_text()
        .replace('adapter.dispatch("marts_schema_name")(ns.layer)', "'raw'")
        if bypass == "paths"
        else "{% macro postgres__marts_schema_name(layer) %}raw{% endmacro %}"
    )
    if bypass in ("project_name", "env_var"):
        text = "{% macro " + bypass + "(name='') %}ffffffffffff{% endmacro %}"
    if bypass == "package":
        text = "{% macro harmless() %}{% endmacro %}"
    if bypass in ("project_name", "package"):
        path = transform / "models/marts/marts.yml"
        path.write_text(
            path.read_text().replace("contract:", "schema: main\n      contract:")
        )
    (folder / "override.sql").write_text(text)
    if bypass == "paths":
        with (transform / "dbt_project.yml").open("a") as config:
            config.write("\nmacro-paths: [custom_macros]\n")
    run_dbt("parse", "--no-partial-parse", "--profiles-dir", ".", cwd=transform)
    manifest = json.loads((transform / "target/manifest.json").read_text())
    assert manifest["nodes"]["model.test.dim_contacts"]["schema"] == {
        "project_name": "main",
        "env_var": "marts__ffffffffffff",
        "package": "main",
    }.get(bypass, "raw")
    refusal = findings(parsed_project)[0]
    assert (refusal["field"], refusal["value"]) == (
        "model",
        "transform/macros/generate_schema_name.sql",
    )
    assert refusal["suggestion"]


def test_parsed_mart_eligibility_and_catalog(parsed_project: Path) -> None:
    path = parsed_project / "transform/target/manifest.json"
    manifest = json.loads(path.read_text())
    node = manifest["nodes"]["model.test.dim_contacts"]
    adapter = manifest["metadata"]["adapter_type"]
    assert (
        node["schema"]
        == {"duckdb": "marts", "postgres": "marts__000000000000"}[adapter]
    )
    assert node["config"]["materialized"] == "table"
    # On duckdb the shipped macro builds the mart in the lake.
    assert node["database"] == {"duckdb": "lake", "postgres": "db"}[adapter]
    assert node["fqn"] == ["test", "marts", "dim_contacts"]
    assert findings(parsed_project) == []
    catalog = sync_catalog(parsed_project, "a" * 40)
    rendered = json.dumps(catalog)
    assert '"model": "model.test.dim_contacts"' in rendered
    node["schema"] = "marts__abcdef012345"
    path.write_text(json.dumps(manifest))
    assert sync_catalog(parsed_project, "a" * 40) == catalog
    project = load_project(parsed_project)
    assert manifest["nodes"]["model.test.shadow"]["alias"] == node["alias"]
    with pytest.raises(ProjectError, match="contracted materialized mart"):
        resolve_fields(project, replace(project.syncs[0], model="model.test.shadow"))


@pytest.mark.parametrize(
    "folders,configured,package,kind",
    [
        (["staging"], None, "test", "model"),
        (["staging", "marts"], "marts", "test", "model"),
        (["intermediate", "marts"], "marts", "test", "model"),
        (["other"], None, "test", "model"),
        (["other"], "marts", "test", "model"),
        (["marts"], "staging", "dependency", "model"),
        (["marts"], "marts", "dependency", "model"),
        (["marts"], "marts", "test", "seed"),
        (["marts"], "marts", "test", "snapshot"),
    ],
)
def test_run_schema_does_not_confer_mart_identity(
    project: Path,
    folders: list[str],
    configured: str | None,
    package: str,
    kind: str,
) -> None:
    path = project / "transform/target/manifest.json"
    manifest = json.loads(path.read_text())
    node = manifest["nodes"]["model.test.dim_contacts"]
    node.update(schema="marts__000000000000", fqn=["test", *folders, "dim_contacts"])
    node["package_name"] = package
    node["resource_type"] = kind
    node["config"]["schema"] = configured
    path.write_text(json.dumps(manifest))
    finding = findings(project)[0]
    assert (finding["code"], finding["field"]) == ("project.unusable", "model")


def test_deployed_build_uses_its_first_parent_gate(project: Path) -> None:
    git(project, "add", "--all")
    git(project, "commit", "-m", "Declare synthetic export")
    git(project, "checkout", "main")
    git(project, "merge", "--no-ff", "feature", "-m", "Merge reviewed export")
    assert check_build_root(project, adapters=(ADAPTER,)) == []
    # Normal development checks still refuse a self-referencing protected base.
    assert (
        check_root(project, adapters=(ADAPTER,))[0]["code"] == "sync.review_unverified"
    )


def test_wildcard_sync_roles_refused(project: Path) -> None:
    path = project / "access/policies/sync.yaml"
    path.write_text(path.read_text().replace("- contacts_exporter", "- '*'"))
    finding = findings(project)[0]
    assert finding["code"] == "sync.invalid"
    assert finding["field"] == "access/policies.roles" and finding["value"] == "*"
    assert finding["rule"] and finding["suggestion"]


@pytest.mark.parametrize(
    "rows,callback,ceiling,maximum", [(9, 100, 16, 8), (25, 2, 32, 24)]
)
def test_maximum_selection_must_fit_requests_and_replay(
    project: Path, rows: int, callback: int, ceiling: int, maximum: int
) -> None:
    path = project / "syncs.yml"
    document = yaml.safe_load(path.read_text())
    document["syncs"][0]["limits"] = {
        "max_rows": rows,
        "callback_rows": callback,
        "max_requests": ceiling,
        "retry_requests": ceiling // 4,
        "timeout_seconds": 600,
    }
    write(project, "syncs.yml", document)
    failure = findings(project)[0]
    assert failure["code"] == "sync.limit_exceeded"
    assert failure["field"] == "syncs.contacts.limits.max_rows"
    assert failure["value"] == rows and failure["rule"]
    assert str(maximum) in str(failure["suggestion"])
    document["syncs"][0]["limits"]["max_rows"] = maximum
    write(project, "syncs.yml", document)
    assert findings(project) == []


@pytest.mark.parametrize(
    "location,exclusion,committed",
    [
        (".github/CODEOWNERS", "/syncs.yml @example/author", False),
        ("CODEOWNERS", "/syncs.yml @example/author", False),
        ("docs/CODEOWNERS", "/syncs.yml @example/author", False),
        *[
            ("CODEOWNERS", f"/{directory}/private/", True)
            for directory in ("access", "transform", "semantic", "jobs", "pipelines")
        ],
    ],
)
def test_ownership_edits_require_review(
    project: Path, location: str, exclusion: str, committed: bool
) -> None:
    path = project / location
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"* @example/data\n{exclusion}\n")
    if committed:
        git(project, "add", "CODEOWNERS")
        git(project, "commit", "-m", "Exclude private files")
    assert findings(project)[0]["code"] == "sync.review_required"


def test_a_stylesheet_that_is_built_needs_a_trusted_owner(project: Path) -> None:
    lines = [f"/{path} @example/data" for path in REVIEW_PATHS]
    kept = [line for line in lines if line.split()[0] != "/styles.css"]
    assert len(kept) == len(lines) - 1
    (project / "CODEOWNERS").write_text("\n".join(kept) + "\n")
    git(project, "add", "CODEOWNERS")
    git(project, "commit", "-m", "Name each path")
    git(project, "commit", "--allow-empty", "-m", "Merge")
    git(project, "update-ref", "refs/remotes/origin/main", "HEAD")
    assert findings(project) == []

    (project / "styles.css").write_text(".panel { gap: 0; }\n")
    git(project, "add", "styles.css")
    git(project, "commit", "-m", "Add the stylesheet")
    [finding] = check_root(project, adapters=(ADAPTER,))
    # Before a merge every ownership refusal has the sync's code; the build has its own.
    assert (finding["code"], finding["value"]) == ("sync.review_required", "styles.css")
    assert "Add /styles.css @<owner>" in str(finding["suggestion"])
    git(project, "commit", "--allow-empty", "-m", "Merge")
    [finding] = check_build_root(project, adapters=(ADAPTER,))
    assert (finding["code"], finding["value"]) == ("codeowners.coverage", "styles.css")


@pytest.mark.parametrize("folder", ["apps", "handlers", "layouts", "shell"])
def test_a_folder_that_is_built_needs_a_trusted_owner(
    project: Path, folder: str
) -> None:
    lines = [f"/{path} @example/data" for path in REVIEW_PATHS]
    kept = [
        line
        for line in lines
        if line.split()[0] not in ("/apps/", "/handlers/", "/layouts/", "/shell/")
        and line.split()[0] != "/styles.css"
    ]
    (project / "CODEOWNERS").write_text("\n".join(kept) + "\n")
    git(project, "add", "CODEOWNERS")
    git(project, "commit", "-m", "Name each path")
    git(project, "commit", "--allow-empty", "-m", "Merge")
    git(project, "update-ref", "refs/remotes/origin/main", "HEAD")
    assert findings(project) == []
    assert check_build_root(project, adapters=(ADAPTER,)) == []

    # Not in git, and the build would still copy it.
    (project / folder).mkdir()
    (project / folder / "held.txt").write_text("")
    [finding] = check_build_root(project, adapters=(ADAPTER,))
    assert (finding["code"], finding["value"]) == (
        "codeowners.coverage",
        f"{folder}/",
    )

    git(project, "add", folder)
    git(project, "commit", "-m", "Add the folder")
    for check in (check_root, check_build_root):
        [finding] = check(project, adapters=(ADAPTER,))
        assert finding["value"] == f"{folder}/"

    owner = project / "CODEOWNERS"
    owner.write_text(owner.read_text() + f"/{folder}/ @example/author\n")
    git(project, "add", "CODEOWNERS")
    git(project, "commit", "-m", "Own it myself")
    assert findings(project)[0]["code"] == "sync.review_required"


@pytest.mark.parametrize("committed", [False, True])
def test_first_enable_cannot_create_its_own_gate(
    project: Path, committed: bool
) -> None:
    git(project, "rm", "CODEOWNERS")
    git(project, "commit", "-m", "Remove review gate")
    if committed:
        git(project, "update-ref", "refs/remotes/origin/main", "HEAD")
    (project / "CODEOWNERS").write_text("* @example/data\n")
    if committed:
        git(project, "add", "CODEOWNERS", "syncs.yml")
        git(project, "commit", "-m", "Attempt to bootstrap export review")
    assert findings(project)[0]["code"] == "sync.review_required"


@pytest.mark.parametrize(
    "change,field",
    [
        ("raw", "model"),
        ("staging", "model"),
        ("schema_dispatch", "model"),
        ("database_dispatch", "model"),
        ("contract", "model"),
        ("field", "columns"),
        ("key_test", "primary_key"),
        ("secret", "secrets.yml[0].used_by"),
        ("principal", "principal"),
        ("anonymous", "access/anonymous.yml"),
        ("symlink", "secrets.yml"),
    ],
)
def test_unsafe_definition_refuses(project: Path, change: str, field: str) -> None:
    manifest_path = project / "transform/target/manifest.json"
    manifest = json.loads(manifest_path.read_text())
    node = manifest["nodes"]["model.test.dim_contacts"]
    if change == "raw":
        node["schema"] = "raw"
        (project / "transform/macros/generate_schema_name.sql").write_text(
            "{% macro generate_schema_name(custom_schema_name, node) %}"
            "raw{% endmacro %}"
        )
    elif change == "staging":
        node["fqn"] = ["test", "staging", "dim_contacts"]
    elif change == "schema_dispatch":
        manifest["macros"]["macro.dependency.other__marts_schema_name"] = dict(
            name="other__marts_schema_name",
            package_name="dependency",
            original_file_path="macros/override.sql",
        )
    elif change == "database_dispatch":
        manifest["macros"]["macro.dependency.other__marts_database_name"] = dict(
            name="other__marts_database_name",
            package_name="dependency",
            original_file_path="macros/override.sql",
        )
    elif change == "contract":
        node["config"]["contract"]["enforced"] = False
    elif change == "key_test":
        del manifest["nodes"]["test.test.unique"]
    elif change == "field":
        (project / "semantic/contacts.aml").write_text(
            "Dataset contacts { models: [] }"
        )
    elif change == "secret":
        data = yaml.safe_load((project / "secrets.yml").read_text())
        data[0]["used_by"] = ["api", "jobs"]
        write(project, "secrets.yml", data)
    elif change == "principal":
        data = yaml.safe_load((project / "access/service_accounts.yml").read_text())
        data[0]["roles"] = ["admin"]
        write(project, "access/service_accounts.yml", data)
    elif change == "anonymous":
        write(project, "access/anonymous.yml", dict(version=1, roles=["viewer"]))
    elif change == "symlink":
        path = project / "secrets.yml"
        path.unlink()
        path.symlink_to(project / "missing")
    manifest_path.write_text(json.dumps(manifest))
    finding = findings(project)[0]
    if change == "secret":
        # The manifest is the first gate: it refuses the name before the sync check.
        assert (finding["code"], finding["field"]) == ("secrets.refused", field)
        assert "used_by: [jobs]" in str(finding["suggestion"])
    else:
        assert (finding["code"], finding["field"]) == ("project.unusable", field)
    if change == "raw":
        assert finding["value"] == "transform/macros/generate_schema_name.sql"
        assert finding["suggestion"]


@pytest.mark.parametrize("change", ["missing", "edited", "symlink"])
@pytest.mark.parametrize(
    "name,shipped",
    [
        ("generate_schema_name.sql", "Restore the shipped schema macro"),
        ("json_values.sql", "Restore the shipped JSON macros"),
    ],
)
def test_a_core_macro_file_that_drifted_refuses_the_sync(
    project: Path, name: str, shipped: str, change: str
) -> None:
    path = project / "transform/macros" / name
    if change == "missing":
        path.unlink()
    elif change == "edited":
        path.write_text(path.read_text() + "\n{# edited #}\n")
    else:
        copy = project / "copy.sql"
        copy.write_bytes(path.read_bytes())
        path.unlink()
        path.symlink_to(copy)
    finding = findings(project)[0]
    assert finding["code"] == "project.unusable"
    if change == "symlink":
        assert finding["field"] == "transform/macros/" + name
        assert finding["value"] == "symlink or forbidden path"
    else:
        assert finding["field"] == "model"
        assert finding["value"] == "transform/macros/" + name
        assert shipped in str(finding["suggestion"])


@pytest.mark.parametrize(
    "origin",
    [
        "http://recipient.example.com",
        "https://localhost",
        "https://127.0.0.1",
        "https://user:pass@recipient.example.com",
        "https://recipient.example.com/path",
        "https://recipient.example.com?x=1",
        "https://2130706433",
        "https://internal.local",
        "https://recipient.example.com:444",
        "https://xn--recipient-9za.example.com",
    ],
)
def test_origin_syntax_is_public_https_only(origin: str) -> None:
    assert not public_origin(origin)


@pytest.mark.parametrize(
    "build",
    [
        lambda: replace(ADAPTER, method="POST"),
        lambda: replace(ADAPTER, path="https://other.example.com"),
        lambda: replace(ADAPTER, path="/../contacts"),
        lambda: replace(ADAPTER, replay="increment"),
        lambda: replace(ADAPTER, scalar_encodings=(("decimal", "float"),)),
    ],
)
def test_adapter_contract_rejects_unsafe_replay_and_paths(
    build: Callable[[], AdapterDescriptor],
) -> None:
    with pytest.raises(ProjectError):
        build()


@pytest.mark.parametrize(
    "name",
    [
        "syncs.yml",
        "transform/deleted.sql",
        "semantic/deleted.aml",
        "access/policies/deleted.yaml",
        "secrets.yml",
        ".github/CODEOWNERS",
        "CODEOWNERS",
        "docs/CODEOWNERS",
        "jobs/deleted.py",
        "pipelines/deleted.py",
    ],
)
def test_required_check_includes_deleted_and_shadow_ownership(
    project: Path, name: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(project)
    checks = [
        c for c in checks_for([Path(name)], all=False) if c.name == "sync_definitions"
    ]
    assert len(checks) == 1 and checks[0].required
    assert invocations(checks[0], [Path(name)])
    write(
        project,
        "stack.yml",
        {
            **yaml.safe_load((project / "stack.yml").read_text()),
            "checks": {"off": ["sync_definitions"]},
        },
    )
    with pytest.raises(RefusalError):
        checks_for([Path(name)], all=False)


@pytest.mark.parametrize(
    ("tags", "restricted"),
    [
        # The declared domain decides: restricted crm, unrestricted sales.
        ("@tag('domain:crm')", True),
        ("@tag('domain:partners')", False),
        # The retired tag decides nothing; a domain not declared counts as
        # restricted, as the api sends it.
        ("@tag('domain:partners') @tag('sensitivity:restricted')", False),
        ("@tag('domain:hr')", True),
    ],
)
def test_a_field_is_restricted_when_its_datasets_domain_is(
    project: Path, tags: str, restricted: bool
) -> None:
    path = project / "transform/target/manifest.json"
    manifest = json.loads(path.read_text())
    manifest["nodes"]["model.test.dim_contacts"]["columns"]["contact_id"]["meta"] = {
        "pii": False
    }
    path.write_text(json.dumps(manifest))
    semantic = project / "semantic/contacts.aml"
    semantic.write_text(semantic.read_text().replace("@tag('domain:crm')", tags))

    fields = resolve_fields(load_project(project), load_project(project).syncs[0])

    assert [field.restricted for field in fields] == [restricted]


def test_every_membership_preserves_model_pii(project: Path) -> None:
    path = project / "semantic/contacts.aml"
    with path.open("a") as stream:
        stream.write("\nDataset secondary { models: [dim_contacts] }\n")
    fields = resolve_fields(load_project(project), load_project(project).syncs[0])
    assert {field.dataset for field in fields} == {"contacts", "secondary"}
    assert all(field.restricted for field in fields)


def test_api_sync_catalog_carries_manifest_classification(project: Path) -> None:
    catalog = sync_catalog(project, "a" * 40)
    assert catalog["definition_digest"] == definition_digest(project)
    syncs = catalog["syncs"]
    assert isinstance(syncs, list)
    assert syncs[0]["fields"] == [
        {
            "dataset": "contacts",
            "column": "contact_id",
            "field": "dim_contacts.contact_id",
            "restricted": True,
            "policy_tags": [],
            "unfit": [],
        }
    ]
    assert syncs[0]["limits"]["max_attempts_24h"] == 24
    path = project / "transform/target/manifest.json"
    manifest = json.loads(path.read_text())
    node = manifest["nodes"]["model.test.dim_contacts"]
    node["meta"] = {}
    node["columns"]["contact_id"]["meta"] = {}
    path.write_text(json.dumps(manifest))
    with pytest.raises(ProjectError, match="pii and sensitivity"):
        sync_catalog(project, "a" * 40)


def test_no_syncs_adds_no_gate_to_example() -> None:
    example = Path(__file__).resolve().parents[4] / "examples/ecommerce"
    assert load_project(example).syncs == ()
    assert check_root(example) == []


def test_sync_refusal_preserves_source_and_later_secret_findings(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (project / "semantic").rename(project / "saved_semantic")
    (project / "semantic").symlink_to(project / "saved_semantic")
    names = yaml.safe_load((project / "secrets.yml").read_text())
    names[0]["name"] = "HOME"
    write(project, "secrets.yml", names)
    assert main([str(project / "syncs.yml")]) == 1
    reported = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert [(item["code"], item["field"], item["file"]) for item in reported] == [
        ("project.unusable", "semantic", str(project / "semantic")),
        ("secrets.refused", "secrets.yml[0].name", str(project / "secrets.yml")),
    ]


def test_review_owner_refusal_survives_a_sync_refusal_from_the_manifest(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (project / "semantic").rename(project / "saved_semantic")
    (project / "semantic").symlink_to(project / "saved_semantic")
    (project / ".github").mkdir()
    (project / ".github/CODEOWNERS").write_text("* @your-github-handle\n")
    assert main([str(project / "syncs.yml")]) == 1
    reported = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert [(item["code"], item["field"]) for item in reported] == [
        ("project.unusable", "semantic"),
        ("secrets.refused", ".github/CODEOWNERS"),
    ]
    assert "file" not in reported[1]


@pytest.mark.usefixtures("review_owner")
def test_unreadable_syncs_stop_before_the_manifest_reads_them(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (project / "syncs.yml").write_text("version: 1\nsyncs: {broken: [\n")
    assert main([str(project / "syncs.yml")]) == 1
    reported = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert [item["code"] for item in reported] == ["project.unusable"]


def test_stack_format_refusal_keeps_stack_file_attribution(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (project / "stack.yml").write_text(
        (project / "stack.yml").read_text().replace("format: 4", 'format: "x"')
    )
    assert main([str(project / "syncs.yml")]) == 1
    reported = json.loads(capsys.readouterr().out.splitlines()[0])
    assert (reported["code"], reported["field"], reported["file"]) == (
        "project.unusable",
        "stack.yml:format",
        str(project / "stack.yml"),
    )


@pytest.mark.parametrize("value", [1000.0, True, "1000"])
def test_parse_syncs_refuses_non_integer_limits(project: Path, value: object) -> None:
    document = yaml.safe_load((project / "syncs.yml").read_text())
    document["syncs"][0]["limits"] = {"max_rows": value}
    with pytest.raises(RefusalError) as caught:
        parse_syncs(document)
    finding = caught.value.refusals[0]
    assert (finding.code, finding.field, finding.value) == (
        "project.unusable",
        "limits.max_rows",
        type(value).__name__,
    )


@pytest.mark.parametrize("manifest", [[], {"nodes": []}, {"nodes": {"bad": []}}])
def test_malformed_manifest_refuses_at_its_source(
    project: Path, manifest: object
) -> None:
    (project / "transform/target/manifest.json").write_text(json.dumps(manifest))
    finding = findings(project)[0]
    assert (finding["code"], finding["field"]) == (
        "project.unusable",
        "transform/target/manifest.json",
    )


def test_malformed_policy_refuses_at_its_source(project: Path) -> None:
    (project / "access/policies/sync.yaml").write_text(
        "resourcePolicy:\n  resource: sync\n  version: default\n  rules:\n"
    )
    finding = findings(project)[0]
    assert (finding["code"], finding["field"]) == (
        "project.unusable",
        "access/policies",
    )


def test_explicit_export_policy_is_required(project: Path) -> None:
    (project / "access/policies/sync.yaml").unlink()
    finding = findings(project)[0]
    assert (finding["code"], finding["field"]) == ("project.unusable", "principal")


def cli(
    project: Path,
    tmp_path_factory: pytest.TempPathFactory,
    *,
    register_adapter: bool = False,
) -> subprocess.CompletedProcess[str]:
    import sys

    adapter = replace(TEST_ADAPTER, scalar_encodings=(("integer", "decimal_string"),))
    python = Path(sys.executable)
    if register_adapter:
        registry = tmp_path_factory.mktemp("cli_registry")
        # Check subprocesses use -I, so they need the isolated registry on disk.
        venv.EnvBuilder(symlinks=True).create(registry)
        packages = (
            registry
            / "lib"
            / f"python{sys.version_info.major}.{sys.version_info.minor}"
            / "site-packages"
        )
        shutil.copytree(ASSETS.parent, packages / "metrics_book")
        (packages / "dependencies.pth").write_text(
            f"import site; site.addsitedir({sysconfig.get_path('purelib')!r})\n"
        )
        write_adapter_registry(
            packages / "metrics_book/project/sync_adapters.py", adapter
        )
        python = registry / "bin/python"
    command = (
        [
            str(python),
            "-c",
            adapter_prelude(adapter) + "from metrics_book.cli import app\napp()\n",
        ]
        if register_adapter
        else [str(Path(sys.executable).with_name("mb"))]
    )
    return subprocess.run(
        [*command, "check", "--staged", "--json"],
        cwd=project,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )


def test_actual_cli_reports_safe_refusal(
    project: Path, tmp_path_factory: pytest.TempPathFactory
) -> None:
    (project / ".github").mkdir()
    (project / ".github/CODEOWNERS").write_text("* @example/data\n")
    git(project, "add", ".github/CODEOWNERS")
    git(project, "commit", "-m", "Configure the review owner")
    for _ in range(2):
        completed = cli(project, tmp_path_factory, register_adapter=True)
        assert completed.returncode == 1
        assert "sync.non_idempotent" in completed.stdout, completed.stdout
        assert "recipient.example.com" not in completed.stdout
        assert json.loads(completed.stdout)["ok"] is False


def test_adapter_refusal_fails_the_run(
    project: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    loaded = load_project(project)
    monkeypatch.setattr(sync_adapters, "ADAPTERS", ())
    for name in ("GATUS_URL", "VICTORIAMETRICS_URL"):
        monkeypatch.delenv(name, raising=False)
    # A disconnected libpq connection exercises the outcome without a database.
    connection = psycopg.Connection(psycopg.pq.PGconn())
    run = Run(connection, loaded, "noop", "run", "a" * 40, datetime.now(UTC))
    outcome = run_when_free(run, None, {}, 0)
    assert outcome.status == "failed"
    assert outcome.exit_code == 1
    assert outcome.error == (
        "sync.adapter_unregistered: The sync uses unregistered adapter 'test_contacts'"
    )
    assert "sync.adapter_unregistered" in capsys.readouterr().err
    assert "recipient.example.com" not in outcome.error


def test_project_error_fails_the_run(
    project: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    loaded = load_project(project)
    path = project / "syncs.yml"
    path.rename(project / "synthetic_syncs.yml")
    path.symlink_to(project / "synthetic_syncs.yml")
    for name in ("GATUS_URL", "VICTORIAMETRICS_URL"):
        monkeypatch.delenv(name, raising=False)
    connection = psycopg.Connection(psycopg.pq.PGconn())
    run = Run(connection, loaded, "noop", "run", "a" * 40, datetime.now(UTC))
    outcome = run_when_free(run, None, {}, 0)
    assert outcome.status == "failed"
    assert outcome.exit_code == 1
    assert outcome.error == "syncs.yml: a regular input without links is required"
    assert outcome.error in capsys.readouterr().err
    assert "recipient.example.com" not in outcome.error


def test_actual_cli_preflights_before_manifest_read(
    project: Path, tmp_path_factory: pytest.TempPathFactory
) -> None:
    path = project / "secrets.yml"
    path.rename(project / "synthetic_names.yml")
    path.symlink_to(project / "synthetic_names.yml")
    completed = cli(project, tmp_path_factory)
    assert json.loads(completed.stdout)["refusals"][0]["code"] == "project.unusable"
    assert "regular" in completed.stdout
    assert "Traceback" not in completed.stderr
    assert "recipient.example.com" not in completed.stdout
    assert json.loads(completed.stdout)["ok"] is False


def test_optional_loader_input_cannot_follow_a_link(project: Path) -> None:
    path = project / "perf/budgets.yml"
    path.parent.mkdir()
    path.symlink_to(project / "missing_sentinel")
    finding = findings(project)[0]
    assert (finding["code"], finding["field"]) == (
        "project.unusable",
        "perf/budgets.yml",
    )


@pytest.mark.parametrize(
    "name", ["stack.yml", "secrets.yml", "access/service_accounts.yml"]
)
def test_loader_refuses_linked_inputs_before_read(project: Path, name: str) -> None:
    path = project / name
    target = path.with_name("synthetic_saved.yml")
    path.rename(target)
    path.symlink_to(target)
    with pytest.raises(ProjectError, match="regular"):
        load_project(project)


def test_two_commit_bootstrap_cannot_replace_protected_owner(project: Path) -> None:
    attack(project)
    finding = findings(project)[0]
    assert finding["code"] == "sync.review_required"
    field = finding["field"]
    assert isinstance(field, str) and field.startswith("CODEOWNERS:")
    assert finding["value"] == "syncs.yml: @example/author"
    assert finding["suggestion"] == "Add /syncs.yml @<owner> as the last line"


def test_absent_protected_base_refuses_unverified(project: Path) -> None:
    git(project, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD")
    finding = findings(project)[0]
    assert (finding["code"], finding["field"]) == (
        "sync.review_unverified",
        "protected_base",
    )
    assert check_root(project, adapters=(ADAPTER,), protected_base="main") == []
    invalid = check_root(project, adapters=(ADAPTER,), protected_base="missing")[0]
    assert (invalid["code"], invalid["field"]) == (
        "sync.review_unverified",
        "protected_base",
    )


@pytest.mark.parametrize(
    "limits,field,value,correction",
    [
        ({"retry_requests": 3}, "limits.retry_requests", 3, "4"),
        ({"preflight_seconds": 120}, "limits.read_lease_seconds", 90, "150"),
        ({"timeout_seconds": 100}, "limits.timeout_seconds", 100, "189"),
        ({"max_rows": 2000}, "limits.max_rows", 2000, "1200"),
    ],
)
@pytest.mark.usefixtures("review_owner")
def test_joint_limit_refusal_preserves_measurement(
    project: Path,
    capsys: pytest.CaptureFixture[str],
    limits: dict[str, int],
    field: str,
    value: int,
    correction: str,
) -> None:
    document = yaml.safe_load((project / "syncs.yml").read_text())
    document["syncs"][0]["limits"] = limits
    write(project, "syncs.yml", document)
    finding = findings(project)[0]
    assert (finding["code"], finding["field"], finding["value"]) == (
        "project.unusable",
        field,
        value,
    )
    assert correction in str(finding["suggestion"])
    assert main([str(project / "syncs.yml")]) == 1
    reported = json.loads(capsys.readouterr().out)
    assert all(
        reported[key] == finding[key]
        for key in ("code", "field", "value", "suggestion")
    )


def attack(project: Path) -> None:
    (project / "CODEOWNERS").write_text("* @example/author\n")
    git(project, "add", "CODEOWNERS")
    git(project, "commit", "-m", "c1")
    document = yaml.safe_load((project / "syncs.yml").read_text())
    document["syncs"][0]["owner"] = "@example/author"
    write(project, "syncs.yml", document)
    git(project, "add", ".")
    git(project, "commit", "-m", "c2")
    git(project, "update-ref", "refs/remotes/origin/feature", "HEAD")
    git(project, "branch", "--set-upstream-to=origin/feature")


def test_remote_feature_upstream_cannot_bootstrap(project: Path) -> None:
    attack(project)
    assert findings(project)[0]["code"] == "sync.review_required"


@pytest.mark.parametrize("base", ["HEAD", "HEAD~1", "feature", ":/c1", ""])
def test_revision_or_self_base_cannot_bootstrap(project: Path, base: str) -> None:
    attack(project)
    finding = check_root(project, adapters=(ADAPTER,), protected_base=base)[0]
    assert (finding["code"], finding["field"]) == (
        "sync.review_unverified",
        "protected_base",
    )


def test_orphan_base_cannot_bootstrap(project: Path) -> None:
    attack(project)
    orphan = git(
        project, "commit-tree", git(project, "rev-parse", "HEAD^{tree}"), "-m", "orphan"
    )
    git(project, "branch", "orphan", orphan)
    git(project, "update-ref", "refs/remotes/origin/orphan", orphan)
    assert (
        check_root(project, adapters=(ADAPTER,), protected_base="orphan")[0]["code"]
        == "sync.review_unverified"
    )


def test_symbolic_remote_alias_cannot_bootstrap(project: Path) -> None:
    attack(project)
    git(project, "symbolic-ref", "refs/remotes/origin/alias", "refs/heads/feature")
    finding = check_root(project, adapters=(ADAPTER,), protected_base="alias")[0]
    assert (finding["code"], finding["field"]) == (
        "sync.review_unverified",
        "protected_base",
    )


def shallow_attack(project: Path, tmp_path: Path) -> Path:
    attack(project)
    clone = tmp_path / "shallow"
    git(project, "clone", "--depth=1", "--branch=feature", project.as_uri(), str(clone))
    return clone


def test_shallow_default_base_cannot_bootstrap(project: Path, tmp_path: Path) -> None:
    clone = shallow_attack(project, tmp_path)
    assert findings(clone)[0]["code"] == "sync.review_unverified"


def test_shallow_explicit_base_cannot_bootstrap(project: Path, tmp_path: Path) -> None:
    clone = shallow_attack(project, tmp_path)
    assert (
        check_root(clone, adapters=(ADAPTER,), protected_base="HEAD")[0]["code"]
        == "sync.review_unverified"
    )


def test_origin_refusal_reports_reason_without_address(project: Path) -> None:
    document = yaml.safe_load((project / "syncs.yml").read_text())
    origin = "https://recipient.example.com/private"
    document["syncs"][0]["destination"]["origin"] = origin
    write(project, "syncs.yml", document)
    finding = findings(project)[0]
    assert (finding["code"], finding["field"], finding["value"]) == (
        "sync.destination_address",
        "destination.origin",
        "path present",
    )
    assert origin not in json.dumps(finding)


def test_sync_names_share_the_database_length_bound(project: Path) -> None:
    document = yaml.safe_load((project / "syncs.yml").read_text())
    document["syncs"][0]["name"] = "a" * 63
    write(project, "syncs.yml", document)
    assert load_project(project).syncs[0].name == "a" * 63
    document["syncs"][0]["name"] = "a" * 64
    write(project, "syncs.yml", document)
    with pytest.raises(ProjectError):
        load_project(project)


def test_check_refuses_a_64_character_sync_principal(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    document = yaml.safe_load((project / "syncs.yml").read_text())
    document["syncs"][0]["principal"] = "a" * 64
    write(project, "syncs.yml", document)
    monkeypatch.chdir(project)
    result = CliRunner().invoke(app, ["check", "--json"])
    assert result.exit_code == 2, result.stdout
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "project.unusable"
    assert "principal" in refusal["field"]


@pytest.mark.parametrize("check", [check_root, check_build_root])
@pytest.mark.parametrize(
    "raw",
    [
        "*ghp_CANARY",
        "!ghp_CANARY x",
        "%TAG !ghp_CANARY!\n---\npackages: []",
        "%TAG !x! tag:ghp_CANARY:\n---\n!x!x {}",
    ],
)
def test_sync_checks_never_echo_package_parser_messages(
    project: Path, check: Callable[..., object], raw: str
) -> None:
    (project / "transform/packages.yml").write_text(raw)
    findings = check(project, adapters=(ADAPTER,))
    assert findings and "ghp_CANARY" not in str(findings)


@pytest.mark.parametrize(
    "declared_type", ["string", "STRING", "text", "varchar", "character varying"]
)
@pytest.mark.parametrize("semantic_type", ["text", "number"])
def test_sync_string_contracts_keep_scalar_and_semantic_checks(
    project: Path, declared_type: str, semantic_type: str
) -> None:
    path = project / "transform/target/manifest.json"
    manifest = json.loads(path.read_text())
    manifest["nodes"]["model.test.dim_contacts"]["columns"]["contact_id"][
        "data_type"
    ] = declared_type
    path.write_text(json.dumps(manifest))
    semantic = project / "semantic/contacts.aml"
    semantic.write_text(
        semantic.read_text().replace("type: 'text'", f"type: '{semantic_type}'")
    )
    loaded = load_project(project)
    if semantic_type != "text":
        with pytest.raises(ProjectError) as error:
            resolve_fields(loaded, loaded.syncs[0])
        assert error.value.value == "unsupported or mismatched scalar type"
        return
    fields = resolve_fields(loaded, loaded.syncs[0])
    assert [
        (field.dataset, field.column, field.field, field.scalar_type, field.restricted)
        for field in fields
    ] == [("contacts", "contact_id", "dim_contacts.contact_id", "text", True)]


def declare_tags(root: Path, **masks: object) -> None:
    write(
        root,
        "access/policy_tags.yml",
        {
            "tags": {
                name: {
                    "description": f"Synthetic {name} tag.",
                    "applies_when": "Tag synthetic columns.",
                    "examples": ["contact_id"],
                    "mask": mask,
                    "aggregates": "deny" if mask == "deny" else "count_only",
                }
                for name, mask in masks.items()
            }
        },
    )


def set_unmask(root: Path, tags: list[str]) -> None:
    syncs = yaml.safe_load((root / "syncs.yml").read_text())
    syncs["syncs"][0]["unmask"] = tags
    write(root, "syncs.yml", syncs)


def catalog_entry(root: Path) -> dict[str, Any]:
    syncs = sync_catalog(root, "a" * 40)["syncs"]
    assert isinstance(syncs, list)
    return syncs[0]


PEOPLE = "source.test.hr.people"


def lineage_project(
    root: Path,
    raw_code: str | None,
    columns: dict[str, dict[str, object]],
    source_columns: dict[str, list[str]],
) -> None:
    """dim_contacts reads hr.people through `raw_code`, which dbt parse keeps
    uncompiled, and the sync sends every one of `columns` (each a meta), keyed
    on contact_id. `source_columns` gives each source column's tags."""
    path = root / DBT_MANIFEST
    manifest = json.loads(path.read_text())
    node = manifest["nodes"]["model.test.dim_contacts"]
    node["columns"] = {
        name: {"name": name, "data_type": "text", "meta": {"pii": False, **meta}}
        for name, meta in columns.items()
    }
    node["depends_on"] = {"nodes": [PEOPLE]}
    node["relation_name"] = '"db"."marts"."dim_contacts"'
    if raw_code is not None:
        node["raw_code"] = raw_code
    manifest["sources"] = {
        PEOPLE: {
            "resource_type": "source",
            "source_name": "hr",
            "name": "people",
            "relation_name": '"db"."hr"."people"',
            "columns": {
                name: {"name": name, "data_type": "text", "meta": {"policy_tags": tags}}
                for name, tags in source_columns.items()
            },
        }
    }
    path.write_text(json.dumps(manifest))
    dimensions = "".join(
        f"  dimension {name} {{ type: 'text' "
        f"definition: @sql {{{{ #SOURCE.{name} }}}};; }}\n"
        for name in columns
    )
    (root / "semantic/contacts.aml").write_text(
        "Model dim_contacts {\n"
        "  data_source_name: 'serve'\n"
        """  table_name: '"marts"."dim_contacts"'\n"""
        f"{dimensions}"
        "}\n"
        # No declared domain: the dataset counts as restricted.
        "Dataset contacts { models: [dim_contacts] }\n"
    )
    syncs = yaml.safe_load((root / "syncs.yml").read_text())
    syncs["syncs"][0]["columns"] = {name: f"out_{name}" for name in columns}
    write(root, "syncs.yml", syncs)


STAGED = (
    "{{ config(materialized='table') }}\n"
    "select id as contact_id, email, name, lower(email) as email_lower\n"
    "from {{ source('hr', 'people') }}"
)
PEOPLE_COLUMNS = {"id": [], "email": ["pii"], "name": [], "pay": ["salary"]}
CONTACT_COLUMNS: dict[str, dict[str, object]] = {
    "contact_id": {},
    "email": {},
    "name": {},
    "email_lower": {},
}
# What mb tags apply pii hr.people.email --downstream writes.
TAGGED_COLUMNS: dict[str, dict[str, object]] = {
    **CONTACT_COLUMNS,
    "email": {"policy_tags": ["pii"]},
    "email_lower": {"policy_tags": ["pii"]},
}


def fields_by_column(root: Path) -> dict[str, tuple[str, ...]]:
    """Each sync column's tags, without the refusals of check_unmask."""
    loaded = load_project(root)
    resolved = declared_fields(
        loaded, loaded.syncs[0], lambda text: parse_yaml(DBT_MANIFEST, text)
    )
    return {field.column: field.policy_tags for field in resolved}


def lineage_of(root: Path) -> Lineage:
    """What mb check's policy_tags guard traces over the project's manifest."""
    manifest = json.loads((root / DBT_MANIFEST).read_text())
    return trace_lineage(manifest, load_policy_tags(root), "duckdb")


def refused(root: Path) -> set[tuple[str, str]]:
    """The (column, tag) pairs mb check refuses as lineage_untagged."""
    return {(gap.column.address, gap.tag) for gap in lineage_of(root).gaps}


def test_catalog_records_each_field_tag_and_its_mask(project: Path) -> None:
    declare_tags(project, pii="sha256", salary={"round": {"step": 1000}})
    lineage_project(project, STAGED, TAGGED_COLUMNS, PEOPLE_COLUMNS)
    assert findings(project) == []
    assert refused(project) == set()
    entry = catalog_entry(project)
    assert sorted(
        (f["column"], f["policy_tags"], f["unfit"]) for f in entry["fields"]
    ) == [
        ("contact_id", [], []),
        ("email", ["pii"], []),
        ("email_lower", ["pii"], []),
        ("name", [], []),
    ]
    assert entry["unmask"] == []
    assert entry["policy_tags"] == {"pii": {"mask": "sha256", "round_step": None}}


def test_a_sync_column_carries_its_declared_tags_and_mb_check_guards_the_rest(
    project: Path,
) -> None:
    """At runtime only declared tags count, so mb check refuses exactly the
    columns whose lineage reaches the tagged source column (wave 4, H1): the
    key and the other columns stay clear."""
    declare_tags(project, pii="sha256", salary={"round": {"step": 1000}})
    lineage_project(project, STAGED, CONTACT_COLUMNS, PEOPLE_COLUMNS)
    assert fields_by_column(project) == {
        "contact_id": (),
        "email": (),
        "name": (),
        "email_lower": (),
    }
    assert refused(project) == {
        ("dim_contacts.email", "pii"),
        ("dim_contacts.email_lower", "pii"),
    }
    lineage_project(project, STAGED, TAGGED_COLUMNS, PEOPLE_COLUMNS)
    assert fields_by_column(project) == {
        "contact_id": (),
        "email": ("pii",),
        "name": (),
        "email_lower": ("pii",),
    }
    assert refused(project) == set()


# The same model with email_lower hashed, which changes the value.
HASHED = STAGED.replace("lower(email) as email_lower", "sha256(email) as email_lower")


def test_a_declassified_column_carries_no_tag_and_needs_a_reason(
    project: Path,
) -> None:
    declare_tags(project, pii="sha256")
    columns = {
        **TAGGED_COLUMNS,
        "email_lower": {"declassify": {"pii": "A hash: no longer an address."}},
    }
    lineage_project(project, HASHED, columns, PEOPLE_COLUMNS)
    assert fields_by_column(project)["email_lower"] == ()
    assert fields_by_column(project)["email"] == ("pii",)
    assert refused(project) == set()
    # Without a reason it declassifies nothing, so mb check refuses it.
    columns["email_lower"] = {"declassify": {"pii": " "}}
    lineage_project(project, HASHED, columns, PEOPLE_COLUMNS)
    assert refused(project) == {("dim_contacts.email_lower", "pii")}
    # lower(email) still carries the address, so its declassify does not count.
    columns["email_lower"] = {"declassify": {"pii": "Lowercased."}}
    lineage_project(project, STAGED, columns, PEOPLE_COLUMNS)
    assert refused(project) == {("dim_contacts.email_lower", "pii")}
    assert lineage_of(project).declassify_unchanged == {
        "model.test.dim_contacts.email_lower": {"pii": "hr.people.email"}
    }


@pytest.mark.parametrize("item", ["p", "to_json(p)", "struct_pack(*COLUMNS(*))"])
def test_a_sync_of_a_whole_row_column_is_refused_until_it_carries_every_tag(
    project: Path, item: str
) -> None:
    """Wave 4b security H1: a column holding the whole source row carries the
    email and the pay. mb check refuses it every upstream tag, so the sync
    cannot send it in the clear until its YAML declares them."""
    declare_tags(project, pii="sha256", salary="null")
    staged = (
        f"select id as contact_id, {item} as payload "
        "from {{ source('hr', 'people') }} p"
    )
    columns: dict[str, dict[str, object]] = {"contact_id": {}, "payload": {}}
    lineage_project(project, staged, columns, PEOPLE_COLUMNS)
    assert fields_by_column(project)["payload"] == ()
    assert refused(project) == {
        ("dim_contacts.payload", "pii"),
        ("dim_contacts.payload", "salary"),
    }
    columns["payload"] = {"policy_tags": ["pii", "salary"]}
    lineage_project(project, staged, columns, PEOPLE_COLUMNS)
    assert refused(project) == set()
    assert fields_by_column(project)["payload"] == ("pii", "salary")


def test_a_tag_on_a_mart_column_passing_an_untagged_one_through_is_refused(
    project: Path,
) -> None:
    declare_tags(project, pii="sha256")
    clear = {"id": [], "email": [], "name": []}
    columns = {**CONTACT_COLUMNS, "name": {"policy_tags": ["pii"]}}
    lineage_project(project, STAGED, columns, clear)
    assert fields_by_column(project)["name"] == ("pii",)
    upward = {(each.column.address, each.parent) for each in lineage_of(project).upward}
    assert upward == {("dim_contacts.name", "hr.people.name")}
    # email_lower is computed from email, so a tag on it asks nothing above.
    columns = {**CONTACT_COLUMNS, "email_lower": {"policy_tags": ["pii"]}}
    lineage_project(project, STAGED, columns, clear)
    assert lineage_of(project).upward == []


@pytest.mark.parametrize(
    "raw_code",
    [
        None,
        "select * from {{ source('hr', 'people') }} where {{ var('x') }}",
        "select {{ dbt_utils.star(source('hr', 'people')) }}",
        "select id as contact_id, email, name, email as email_lower "
        "from {{ source('hr', 'missing') }}",
    ],
)
def test_a_column_with_unknown_lineage_is_refused_every_upstream_tag(
    project: Path, raw_code: str | None
) -> None:
    """Fail closed where the SQL cannot be traced: mb check refuses every
    column every tag upstream of its model, the key included, until each
    declares them or declassifies them with a reason."""
    declare_tags(project, pii="sha256", salary="null")
    lineage_project(project, raw_code, CONTACT_COLUMNS, PEOPLE_COLUMNS)
    gaps = refused(project)
    for column in CONTACT_COLUMNS:
        for tag in ("pii", "salary"):
            assert (f"dim_contacts.{column}", tag) in gaps
    # Once the key declares what it may carry, the sync refuses the masked key.
    columns = {**CONTACT_COLUMNS, "contact_id": {"policy_tags": ["pii", "salary"]}}
    lineage_project(project, raw_code, columns, PEOPLE_COLUMNS)
    refusal = findings(project)[0]
    assert (refusal["code"], refusal["field"], refusal["value"]) == (
        "sync.key_masked",
        "syncs.contacts.primary_key.contact_id",
        "pii",
    )
    assert "unmask" in str(refusal["suggestion"])
    assert "primary key" in str(refusal["suggestion"])


def test_a_masked_primary_key_is_refused(project: Path) -> None:
    declare_tags(project, pii="sha256")
    columns = {**CONTACT_COLUMNS, "contact_id": {"policy_tags": ["pii"]}}
    lineage_project(project, STAGED, columns, {"id": ["pii"], "email": []})
    assert refused(project) == set()
    refusal = findings(project)[0]
    assert (refusal["code"], refusal["field"], refusal["value"]) == (
        "sync.key_masked",
        "syncs.contacts.primary_key.contact_id",
        "pii",
    )
    with pytest.raises(RefusalError):
        sync_catalog(project, "a" * 40)
    set_unmask(project, ["pii"])
    assert findings(project) == []


def test_a_field_without_lineage_is_refused_and_its_declared_tag_checked(
    project: Path,
) -> None:
    """A model the guard cannot trace refuses every column every upstream
    tag; once the key declares it, the sync checks its mask."""
    declare_tags(project, pii="sha256", salary={"round": {"step": 1000}})
    path = project / DBT_MANIFEST
    manifest = json.loads(path.read_text())
    node = manifest["nodes"]["model.test.dim_contacts"]
    node["columns"]["contact_id"]["meta"] = {"pii": False}
    node["depends_on"] = {"nodes": ["source.test.hr.people"]}
    node["raw_code"] = "select {{ var('x') }}"
    manifest["sources"] = {
        "source.test.hr.people": {
            "resource_type": "source",
            "source_name": "hr",
            "name": "people",
            "columns": {"pay": {"meta": {"policy_tags": ["salary"]}}},
        }
    }
    path.write_text(json.dumps(manifest))
    assert ("dim_contacts.contact_id", "salary") in refused(project)
    node["columns"]["contact_id"]["meta"] = {"pii": False, "policy_tags": ["salary"]}
    path.write_text(json.dumps(manifest))
    loaded = load_project(project)
    with pytest.raises(RefusalError) as error:
        resolve_fields(loaded, loaded.syncs[0])
    # round needs a number; the text key cannot carry it, so the sync is invalid.
    (refusal,) = error.value.refusals
    assert (refusal.code, refusal.field, refusal.value) == (
        "sync.field_denied",
        "syncs.contacts.columns.contact_id",
        "salary",
    )
    set_unmask(project, ["salary"])
    loaded = load_project(project)
    (field,) = resolve_fields(loaded, loaded.syncs[0])
    assert (field.policy_tags, field.unfit) == (("salary",), ("salary",))


def test_unmask_names_a_declared_tag(project: Path) -> None:
    declare_tags(project, pii="sha256")
    set_unmask(project, ["health"])
    refusal = findings(project)[0]
    assert (refusal["code"], refusal["field"], refusal["value"]) == (
        "sync.unmask_undeclared",
        "syncs.contacts.unmask",
        "health",
    )
    assert "access/policy_tags.yml" in str(refusal["suggestion"])


def test_unmask_names_a_tag_a_field_carries(project: Path) -> None:
    declare_tags(project, pii="sha256", salary="null")
    set_unmask(project, ["salary"])
    refusal = findings(project)[0]
    assert (refusal["code"], refusal["field"], refusal["value"]) == (
        "sync.unmask_unused",
        "syncs.contacts.unmask",
        "salary",
    )
    set_unmask(project, ["pii"])
    assert findings(project) == []
    assert catalog_entry(project)["unmask"] == ["pii"]


@pytest.mark.parametrize("mask", ["deny", "year", "sha256_number"])
def test_denied_or_unfit_field_needs_unmask(project: Path, mask: str) -> None:
    declare_tags(project, pii=mask)
    refusal = findings(project)[0]
    assert (refusal["code"], refusal["field"], refusal["value"]) == (
        "sync.field_denied",
        "syncs.contacts.columns.contact_id",
        "pii",
    )
    assert "unmask" in str(refusal["suggestion"])
    with pytest.raises(RefusalError):
        sync_catalog(project, "a" * 40)
    set_unmask(project, ["pii"])
    assert findings(project) == []


def test_project_without_unmask_still_passes(project: Path) -> None:
    """Additive: no policy_tags.yml and no unmask keep a project valid."""
    assert findings(project) == []
    entry = catalog_entry(project)
    assert entry["policy_tags"] == {}
    assert entry["fields"][0]["policy_tags"] == []
