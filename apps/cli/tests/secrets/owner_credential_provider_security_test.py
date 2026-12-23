import hashlib
import os
import subprocess
import sys
from pathlib import Path
from secrets import token_hex

import pytest
from infisical_security_test import Fake

from metrics_book.project import load_project
from metrics_book.secrets import provider_for

NAMES = ("WAREHOUSE_BIGQUERY_CREDENTIALS_JSON", "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY")


@pytest.mark.parametrize("name", NAMES)
@pytest.mark.parametrize("provider", ["sops", "infisical", "env"])
def test_the_owner_credential_reaches_the_jobs_process_and_no_output(
    keys_dir: Path, project: Path, repo_root: Path, name: str, provider: str
) -> None:
    value = token_hex(32)
    variables = {
        "PATH": os.environ["PATH"],
        "HOME": str(project.parent / "home"),
        "PROJECT_ROOT": str(project),
        "MB_SECRETS_PROVIDER": provider,
    }
    if provider == "sops":
        # A jobs image built for the warehouse that reads the name lists it.
        assert name not in (project / "secret_names/jobs").read_text().split()
        with (project / "secret_names/jobs").open("a") as names:
            names.write(f"{name}\n")
        provider_for(load_project(project)).set("jobs", name, value)
        variables["SOPS_AGE_KEY_FILE"] = str(keys_dir / "jobs.key")
    elif provider == "infisical":
        # The jobs entrypoint signs in itself and reads its own folder.
        fake = Fake(project.parent)
        (fake.image / "secret_names/jobs").write_text(f"{name}\n")
        fake.hold("/jobs", **{name: value})
        variables |= {
            **fake.entry,
            "PATH": f"{fake.bin}{os.pathsep}{os.environ['PATH']}",
            "FAKE_INFISICAL_LOG": str(fake.log),
            "FAKE_INFISICAL_STORE": str(fake.store_file),
        }
    else:
        # The host must inject into the container, not only into Compose's host.
        variables[name] = value
    result = subprocess.run(
        [
            str(repo_root / "stack/secrets/with_secrets.sh"),
            "jobs",
            "--",
            sys.executable,
            "-c",
            "import hashlib,os,sys; "
            "actual=hashlib.sha256(os.environ[sys.argv[1]].encode()).hexdigest(); "
            "assert actual==sys.argv[2]",
            name,
            hashlib.sha256(value.encode()).hexdigest(),
        ],
        env=variables,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert value not in result.stdout + result.stderr


@pytest.mark.parametrize("name", [*NAMES, "PGPASSWORD"])
def test_a_warehouse_credential_stored_for_anfra_stops_its_start(
    keys_dir: Path, project: Path, repo_root: Path, name: str
) -> None:
    """anfra reads files, so its image names no secret: a value left in its file by
    an earlier version is refused at start, never handed to it."""
    value = token_hex(32)
    marker = project / "started"
    assert (project / "secret_names/anfra").read_text().split() == []
    provider_for(load_project(project)).set("anfra", name, value)
    result = subprocess.run(
        [
            str(repo_root / "stack/secrets/with_secrets.sh"),
            "anfra",
            "--",
            "touch",
            str(marker),
        ],
        env={
            "PATH": os.environ["PATH"],
            "HOME": str(project.parent / "home"),
            "PROJECT_ROOT": str(project),
            "MB_SECRETS_PROVIDER": "sops",
            "SOPS_AGE_KEY_FILE": str(keys_dir / "anfra.key"),
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
    assert name in result.stderr
    assert not marker.exists()
    assert value not in result.stdout + result.stderr
