"""What each secrets provider gives a container's entrypoint, with made-up values."""

import json
import subprocess
from collections.abc import Mapping
from pathlib import Path

import yaml

# The two calls with_secrets.sh makes; the folder is the container's own.
STAND_IN_CLI = (
    "#!/bin/sh\n"
    'case "$1" in login) echo token ;; export) cat /run/secrets/folder.json ;; esac\n'
)


def sops_file(values: Mapping[str, str], identity: Path) -> str:
    """values in the form sops wrote them, for a new age key written to identity."""
    generated = subprocess.run(
        ["age-keygen", "-o", str(identity)],
        capture_output=True,
        text=True,
        check=True,
    )
    recipient = generated.stderr.removeprefix("Public key: ").strip()
    return subprocess.run(
        [
            "sops",
            "--encrypt",
            "--age",
            recipient,
            "--input-type",
            "yaml",
            "--output-type",
            "yaml",
            "/dev/stdin",
        ],
        input=yaml.safe_dump(dict(values)),
        capture_output=True,
        text=True,
        check=True,
    ).stdout


def infisical_layer(
    values: Mapping[str, str], folder: Path, owner: str
) -> tuple[str, dict[str, str]]:
    """Writes a stand-in CLI, its answer and an identity to folder, a build context.

    Returns the image lines that install them, the files owner's alone, and the
    settings mb build bakes into an image for the provider."""
    (folder / "infisical").write_text(STAND_IN_CLI)
    (folder / "folder.json").write_text(
        json.dumps([{"key": name, "value": value} for name, value in values.items()])
    )
    (folder / "infisical_identity").write_text("made-up-client\nmade-up-secret\n")
    return (
        "COPY --chmod=0755 infisical /usr/local/bin/infisical\n"
        # COPY also gives this mode to the folder it makes, which needs x.
        f"COPY --chown={owner} --chmod=u=rX,go= "
        "folder.json infisical_identity /run/secrets/\n",
        {
            "MB_INFISICAL_PROJECT_ID": "made-up",
            "MB_INFISICAL_ENV": "prod",
            "MB_INFISICAL_DOMAIN": "https://infisical.example.com",
        },
    )
