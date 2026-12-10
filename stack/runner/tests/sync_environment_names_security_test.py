"""A sync step receives only names of the sync destination form, never another's."""

from dataclasses import replace
from pathlib import Path
from typing import cast

import pytest
import yaml
from runner_support import GIT_SHA, write_project

from metrics_book.project import load_project
from metrics_book_runner import records
from metrics_book_runner.context import (
    SYNC_ACCESS_NAMES,
    JobContext,
    SyncEnvironmentPolicy,
)
from metrics_book_runner.identity import SYNC_PUBLIC_NAMES, sync_credentials

DESTINATION = "DESTINATION__CONTACTS__API_KEY"
WAREHOUSE_PASSWORD = "DESTINATION__POSTGRES__CREDENTIALS__PASSWORD"
pytestmark = pytest.mark.usefixtures("registered_sync_adapter")


def sync_context(root: Path) -> JobContext:
    entries = yaml.safe_load((root / "secrets.yml").read_text())
    entries.extend(
        {
            "name": name,
            "used_by": ["jobs"],
            "description": "Synthetic",
            "required": True,
            "rotate_days": 90,
        }
        for name in (DESTINATION, WAREHOUSE_PASSWORD)
    )
    (root / "secrets.yml").write_text(yaml.safe_dump(entries))
    sync = {
        "name": "contacts",
        "owner": "@example/data",
        "principal": "sync_contacts",
        "model": "model.runner_test.dim_contacts",
        "columns": {"contact_id": "external_id"},
        "primary_key": ["contact_id"],
        "trigger": "after_publish",
        "destination": {
            "adapter": "test_contacts",
            "origin": "https://recipient.example.com",
            "secret_names": [DESTINATION],
        },
    }
    (root / "syncs.yml").write_text(yaml.safe_dump({"version": 1, "syncs": [sync]}))
    return JobContext(
        # The environment builder decides before any record is written.
        connection=cast(records.Connection, None),
        run_id="run",
        project=load_project(root),
        git_sha=GIT_SHA,
        args={},
        secret_values=(),
        sync_environment=SyncEnvironmentPolicy(SYNC_ACCESS_NAMES, frozenset()),
    )


@pytest.mark.parametrize(
    "name", [WAREHOUSE_PASSWORD, "GATUS_TOKEN", "SOURCES__SHOP__API_KEY"]
)
def test_sync_cannot_receive_a_name_outside_the_destination_form(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    context = sync_context(write_project(tmp_path / "project"))
    monkeypatch.setenv(name, "synthetic-value")
    (sync,) = context.project.syncs
    wrong = replace(sync.destination, secret_names=(name,))
    context.project = replace(
        context.project, syncs=(replace(sync, destination=wrong),)
    )
    with pytest.raises(ValueError, match=r"^sync_destination_names$"):
        context._step_environment("contacts", "sync", None)


def test_sync_receives_its_declared_destination_name(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    context = sync_context(write_project(tmp_path / "project"))
    for name in (DESTINATION, WAREHOUSE_PASSWORD, *SYNC_ACCESS_NAMES):
        monkeypatch.setenv(name, "synthetic-value")
    environment = context._step_environment("contacts", "sync", None)
    assert DESTINATION in environment
    assert WAREHOUSE_PASSWORD not in environment


@pytest.mark.parametrize(
    "name",
    [
        WAREHOUSE_PASSWORD,
        "DESTINATION__POSTGRES__TOKEN",
        "DESTINATION__CREDENTIALS__TOKEN",
        "DESTINATION__CONTACTS__PASSWORD",
        "DESTINATION__",
    ],
)
def test_sync_pipe_refuses_a_name_outside_the_destination_form(name: str) -> None:
    with pytest.raises(ValueError, match=r"^sync_credential_names$"):
        sync_credentials({name: "synthetic-value"})


def test_sync_pipe_carries_the_destination_and_access_names() -> None:
    credentials = {
        DESTINATION: "synthetic-value",
        **dict.fromkeys(SYNC_ACCESS_NAMES, "synthetic-value"),
    }
    assert sync_credentials({**credentials, "PATH": "/usr/bin"}) == credentials


def test_the_image_step_names_reach_the_sync_child_as_public(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The jobs image sets DUCKDB_JE_MALLOC_CONF for every process, the sync
    # worker included. A step name the pipe counts as a credential refuses
    # every sync before its child starts (sync_credential_names).
    from metrics_book_runner.context import BASE_STEP_ENVIRONMENT

    context = sync_context(write_project(tmp_path / "project"))
    for name in (*BASE_STEP_ENVIRONMENT, DESTINATION, *SYNC_ACCESS_NAMES):
        monkeypatch.setenv(name, "synthetic-value")
    environment = context._step_environment("contacts", "sync", None)
    assert "DUCKDB_JE_MALLOC_CONF" in environment
    assert sync_credentials(environment) == {
        name: "synthetic-value" for name in (DESTINATION, *SYNC_ACCESS_NAMES)
    }
    # A new public name reaches the uid-1003 child outside the credential pipe
    # and passes its bootstrap check, so it needs a reviewed edit here.
    assert {
        "PATH",
        "LANG",
        "TZ",
        "DLT_DATA_DIR",
        "RUNTIME__DLTHUB_TELEMETRY",
        "DUCKDB_JE_MALLOC_CONF",
    } == SYNC_PUBLIC_NAMES
    # Action and notification children take the same names from the image.
    base = dict.fromkeys(set(BASE_STEP_ENVIRONMENT) - {"HOME"}, "synthetic-value")
    assert sync_credentials(base, action=True) == {}
    assert sync_credentials(base, notification=True) == {}


def test_only_the_sync_step_receives_the_masking_key(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book_runner.context import SYNC_MASKING_NAMES

    context = sync_context(write_project(tmp_path / "project"))
    context.sync_environment = SyncEnvironmentPolicy(
        SYNC_ACCESS_NAMES, frozenset(), SYNC_MASKING_NAMES
    )
    for name in (DESTINATION, *SYNC_ACCESS_NAMES, *SYNC_MASKING_NAMES):
        monkeypatch.setenv(name, "synthetic-value")
    assert "SYNC_MASKING_KEY" in context._step_environment("contacts", "sync", None)
    for kind in ("dlt_pipeline", "dbt_build"):
        environment = context._step_environment("shop", kind, None)
        assert "SYNC_MASKING_KEY" not in environment
    with pytest.raises(ValueError, match=r"^sync_environment_access_names$"):
        SyncEnvironmentPolicy(
            SYNC_ACCESS_NAMES, frozenset(), frozenset({"AUTH_SECRET"})
        )
    assert sync_credentials({"SYNC_MASKING_KEY": "synthetic-value"}) == {
        "SYNC_MASKING_KEY": "synthetic-value"
    }
