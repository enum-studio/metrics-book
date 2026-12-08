"""A sync destination's secret names pass the allow list only while declared."""

from pathlib import Path

import pytest
import yaml

from metrics_book.output.refusal import RefusalError
from metrics_book.project import FORMAT, ProjectError, sync_adapters
from metrics_book.project.syncs import SyncDefinition, load_syncs
from metrics_book.secrets import SecretsError, load_manifest
from metrics_book.secrets import manifest as manifest_module
from metrics_book.secrets.manifest import SYNC_DESTINATION_NAME, ManifestNameError

pytestmark = pytest.mark.usefixtures("registered_sync_adapter")

STACK = (
    f"{{format: {FORMAT}, name: test, core: 0.1.0,"
    " warehouse: {type: duckdb, settings: {}},"
    " secrets: {provider: env}, schedules: [], checks: {'off': []},"
    " search: {provider: openai, model: text-embedding-3-large}}\n"
)


def project(root: Path, secret: str, declared: tuple[str, ...]) -> Path:
    (root / "stack.yml").write_text(STACK)
    entry = {
        "name": secret,
        "used_by": ["jobs"],
        "description": "Synthetic destination",
        "required": True,
        "rotate_days": 90,
    }
    (root / "secrets.yml").write_text(yaml.safe_dump([entry]))
    if declared:
        sync = {
            "name": "contacts",
            "owner": "@example/data",
            "principal": "sync_contacts",
            "model": "model.test.dim_contacts",
            "columns": {"contact_id": "external_id"},
            "primary_key": ["contact_id"],
            "trigger": "after_publish",
            "destination": {
                "adapter": "test_contacts",
                "origin": "https://recipient.example.com",
                "secret_names": list(declared),
            },
        }
        document = {"version": 1, "syncs": [sync]}
        (root / "syncs.yml").write_text(yaml.safe_dump(document))
    return root


def refused(root: Path) -> ManifestNameError:
    with pytest.raises(ManifestNameError) as caught:
        load_manifest(root)
    return caught.value


@pytest.mark.parametrize(
    "name", ["DESTINATION__CONTACTS__API_KEY", "DESTINATION__CRM_EU__TOKEN"]
)
def test_declared_destination_names_are_admitted(tmp_path: Path, name: str) -> None:
    manifest = load_manifest(project(tmp_path, name, (name,)))
    secret = manifest.get(name)
    assert secret is not None and secret.used_by == ("jobs",) and not secret.core


@pytest.mark.parametrize(
    "declared", [(), ("DESTINATION__OTHER__API_KEY",)], ids=["no_sync", "other"]
)
def test_undeclared_destination_is_refused_naming_the_sync_file(
    tmp_path: Path, declared: tuple[str, ...]
) -> None:
    name = "DESTINATION__CONTACTS__API_KEY"
    refusal = refused(project(tmp_path, name, declared)).refusal
    assert (refusal.code, refusal.field, refusal.value) == (
        "secrets.refused",
        "secrets.yml[0].name",
        name,
    )
    assert "destination.secret_names" in refusal.rule
    assert refusal.suggestion is not None and "syncs.yml" in refusal.suggestion


def test_removing_the_sync_definition_refuses_the_name_again(tmp_path: Path) -> None:
    name = "DESTINATION__CONTACTS__TOKEN"
    root = project(tmp_path, name, (name,))
    assert load_manifest(root).get(name) is not None
    (root / "syncs.yml").unlink()
    suggestion = refused(root).refusal.suggestion
    assert suggestion is not None and "syncs.yml" in suggestion


@pytest.mark.parametrize("registry", ["empty", "other_adapter"])
def test_unregistered_adapter_cannot_admit_destination_names(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, registry: str
) -> None:
    name = "DESTINATION__CONTACTS__TOKEN"
    root = project(tmp_path, name, (name,))
    if registry == "empty":
        monkeypatch.setattr(sync_adapters, "ADAPTERS", ())
    else:
        path = root / "syncs.yml"
        path.write_text(path.read_text().replace("test_contacts", "unregistered"))
    with pytest.raises(RefusalError) as caught:
        load_manifest(root)
    (refusal,) = caught.value.refusals
    assert (refusal.code, refusal.field, refusal.value) == (
        "sync.adapter_unregistered",
        "destination.adapter",
        "test_contacts" if registry == "empty" else "unregistered",
    )
    assert str(refusal.value) in refusal.rule
    assert refusal.suggestion is not None
    assert "registered" in refusal.suggestion and "remove" in refusal.suggestion
    if registry == "empty":
        (root / "syncs.yml").unlink()
        (root / "secrets.yml").write_text("[]\n")
    else:
        path.write_text(path.read_text().replace("unregistered", "test_contacts"))
    load_manifest(root)


def test_manifest_reads_sync_declarations_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    names = ("DESTINATION__CONTACTS__API_KEY", "DESTINATION__CONTACTS__TOKEN")
    root = project(tmp_path, names[0], names)
    path = root / "secrets.yml"
    entry = yaml.safe_load(path.read_text())[0]
    path.write_text(yaml.safe_dump([dict(entry, name=name) for name in names]))
    calls = 0

    def counted_load_syncs(root: Path) -> tuple[SyncDefinition, ...]:
        nonlocal calls
        calls += 1
        return load_syncs(root)

    monkeypatch.setattr(manifest_module, "load_syncs", counted_load_syncs)
    load_manifest(root)
    assert calls == 1


@pytest.mark.parametrize(
    "name",
    [
        "DESTINATION__CONTACTS__PASSWORD",
        "DESTINATION__CONTACTS__API_KEY_2",
        "DESTINATION__CONTACTS__CREDENTIALS__TOKEN",
        "DESTINATION__CONTACTS",
    ],
)
def test_suffix_the_destination_kind_does_not_define_is_refused(
    tmp_path: Path, name: str
) -> None:
    assert refused(project(tmp_path, name, (name,))).refusal.value == name


@pytest.mark.parametrize(
    "name",
    [
        "DESTINATION__DUCKDB__TOKEN",
        "DESTINATION__POSTGRES__API_KEY",
        "DESTINATION__DUCKDB__CREDENTIALS__TOKEN",
        "DESTINATION__POSTGRES__CREDENTIALS__API_KEY",
        "DESTINATION__POSTGRES__CREDENTIALS__PASSWORD",
    ],
)
def test_sync_cannot_claim_a_warehouse_destination(tmp_path: Path, name: str) -> None:
    root = project(tmp_path, name, (name,))
    if "__CREDENTIALS__" in name:
        # The warehouse rule admits these with or without a sync; the sync check
        # refuses a sync that names one (sync_definitions_security_test).
        assert load_manifest(root).get(name) is not None
        (root / "syncs.yml").unlink()
        assert load_manifest(root).get(name) is not None
    else:
        assert refused(root).refusal.value == name


@pytest.mark.parametrize(
    "name",
    [
        "SOURCES__SHOP__TOKEN",
        "DBT_ENV_SECRET_TOKEN",
        "DESTINATION_CONTACTS__TOKEN",
        "GITHUB_REVIEW_TOKEN",
        "HOME",
    ],
)
def test_sync_declaration_admits_no_other_namespace(tmp_path: Path, name: str) -> None:
    root = project(tmp_path, name, ())
    if name.startswith(("SOURCES__", "DBT_ENV_SECRET_")):
        assert load_manifest(root).get(name) is not None
    else:
        with pytest.raises(SecretsError):
            load_manifest(root)
    project(root, "DESTINATION__CONTACTS__TOKEN", (name,))
    with pytest.raises(ProjectError, match=r"destination\.secret_names"):
        load_manifest(root)


@pytest.mark.parametrize("consumer", [["api"], ["jobs", "api"], ["anfra"]])
def test_declared_destination_names_belong_only_to_jobs(
    tmp_path: Path, consumer: list[str]
) -> None:
    name = "DESTINATION__CONTACTS__API_KEY"
    root = project(tmp_path, name, (name,))
    entries = yaml.safe_load((root / "secrets.yml").read_text())
    entries[0]["used_by"] = consumer
    (root / "secrets.yml").write_text(yaml.safe_dump(entries))
    refusal = refused(root).refusal
    assert refusal.field == "secrets.yml[0].used_by"
    assert "used_by: [jobs] exactly" in refusal.rule


@pytest.mark.parametrize(
    "name", ["DESTINATION__CREDENTIALS__TOKEN", "DESTINATION__CREDENTIALS__API_KEY"]
)
def test_sync_cannot_take_the_destination_credentials_section(
    tmp_path: Path, name: str
) -> None:
    assert not SYNC_DESTINATION_NAME.fullmatch(name)
    assert refused(project(tmp_path, name, (name,))).refusal.value == name
    assert SYNC_DESTINATION_NAME.fullmatch("DESTINATION__CREDENTIALS_EU__TOKEN")
