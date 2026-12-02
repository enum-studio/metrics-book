import hashlib
import os
import subprocess
import sys
from pathlib import Path
from secrets import token_hex

import pytest

from metrics_book.project import load_project
from metrics_book.secrets import provider_for

NAMES = (
    "PGPASSWORD",
    "WAREHOUSE_BIGQUERY_READER_CREDENTIALS_JSON",
    "WAREHOUSE_SNOWFLAKE_READER_PRIVATE_KEY",
)


@pytest.mark.parametrize("name", NAMES)
@pytest.mark.parametrize("provider", ["sops", "infisical", "env"])
def test_reader_uses_the_same_container_injection_as_pgpassword(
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
        # An anfra image built for the warehouse that reads the name lists it.
        assert name not in (project / "secret_names/anfra").read_text().split()
        with (project / "secret_names/anfra").open("a") as names:
            names.write(f"{name}\n")
        provider_for(load_project(project)).set("anfra", name, value)
        variables["SOPS_AGE_KEY_FILE"] = str(keys_dir / "anfra.key")
    else:
        # The host must inject into the container, not only into Compose's host.
        variables[name] = value
    result = subprocess.run(
        [
            str(repo_root / "stack/secrets/with_secrets.sh"),
            "anfra",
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
