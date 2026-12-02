import json
import os
import subprocess
from pathlib import Path

import pytest
import yaml
from secrets_support import Mb, Start

from metrics_book.secrets import SopsProvider

NAME = "SOURCES__SHOPIFY__ACCESS_TOKEN"
CANARY = "synthetic_sops_canary\nALLOW_DEV_SIGN_IN=not_a_setting"


@pytest.mark.parametrize(
    "defect",
    [
        "ALLOW_DEV_SIGN_IN",
        "LOCALDOMAIN",
        "CERBOS_URL",
        "quoted",
        "unicode",
        "metadata",
        "names",
        "flow",
        "HTTP_PROXY HTTPS_PROXY",
    ],
)
def test_sops_refuses_unreviewed_names_before_starting(
    project: Path,
    keys_dir: Path,
    entrypoint: Start,
    defect: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("ALLOW_DEV_SIGN_IN", raising=False)
    provider = SopsProvider(project, keys_dir / "jobs.key")
    provider.set("jobs", NAME, CANARY)
    marker = project / "started"
    arguments = (
        "jobs",
        "--",
        "sh",
        "-c",
        f'touch "$1"; test "${NAME}" = "$EXPECTED" && '
        'test "${ALLOW_DEV_SIGN_IN-unset}" = unset',
        "sh",
        str(marker),
    )
    variables = dict(
        MB_SECRETS_PROVIDER="sops",
        PROJECT_ROOT=str(project),
        SOPS_AGE_KEY_FILE=str(keys_dir / "jobs.key"),
        EXPECTED=CANARY,
    )
    accepted = entrypoint(*arguments, **variables)
    assert accepted.returncode == 0, accepted.stderr
    assert marker.exists()
    marker.unlink()
    file = provider.file("jobs")
    if defect.isupper():
        provider.set("jobs", defect, CANARY)
    elif defect == "flow":
        provider.set("jobs", "ALLOW_DEV_SIGN_IN", CANARY)
        document = yaml.safe_load(file.read_text())
        metadata = document.pop("sops")
        file.write_text(
            " "
            + json.dumps(document)[:-1]
            + ",\nsops:\n "
            + json.dumps(metadata)
            + "}\n"
        )
        # sops itself still reads the name from the flow form; only the filter
        # stands between it and the container.
        unfiltered = subprocess.run(
            ["sops", "exec-env", str(file), 'test "$ALLOW_DEV_SIGN_IN" = "$EXPECTED"'],
            env={**os.environ, **variables},
            capture_output=True,
            check=False,
        )
        assert unfiltered.returncode == 0
    elif defect == "names":
        (project / "secret_names/jobs").unlink()
    else:
        text = file.read_text()
        file.write_text(
            {
                "quoted": text.replace(f"{NAME}:", f'"{NAME}":'),
                "unicode": text.replace(f"{NAME}:", f"{NAME}\u0085:"),
                "metadata": text.split("sops:\n")[0],
            }[defect]
        )
    refused = entrypoint(*arguments, **variables)
    assert refused.returncode == 1
    assert not marker.exists()
    assert refused.stdout == ""
    assert CANARY not in refused.stderr
    if defect in ("ALLOW_DEV_SIGN_IN", "LOCALDOMAIN", "CERBOS_URL"):
        assert defect in refused.stderr
    assert (
        "bytes sops does not write" if defect == "unicode" else "manifest"
    ) in refused.stderr


@pytest.mark.parametrize(
    ("container", "name"),
    [
        ("jobs", "ALLOW_DEV_SIGN_IN"),
        ("jobs", "GEMINI_API_KEY"),
        ("jobs", "INFISICAL_UNIVERSAL_AUTH_CLIENT_ID"),
        ("anfra", "PGPASSWORD"),
    ],
)
def test_sops_check_reports_unknown_names_without_a_decryption_key(
    project: Path,
    keys_dir: Path,
    mb: Mb,
    monkeypatch: pytest.MonkeyPatch,
    container: str,
    name: str,
) -> None:
    provider = SopsProvider(project, keys_dir / "operator.key")
    provider.set("jobs", "DATABASE_URL", CANARY)
    provider.set(container, name, CANARY)
    monkeypatch.setenv("SOPS_AGE_KEY_FILE", str(project / "missing.key"))
    result = mb("check", "--json")
    assert result.exit_code == 1
    document = json.loads(result.stdout)
    assert document["unknown"] == [{"container": container, "name": name}]
    assert document["shared_checked"] is False
    refusal = next(r for r in document["refusals"] if r["field"] == "unknown")
    assert refusal["code"] == "secrets.check"
    assert "declared" in refusal["rule"]
    assert "Remove" in refusal["suggestion"]
    assert "ask a person to run mb secrets remove <name>" in refusal["suggestion"]
    assert CANARY not in result.output


@pytest.mark.parametrize(
    "metadata_key", ["hc_vault", "kms", "gcp_kms", "azure_kv", "pgp", "unknown"]
)
def test_sops_refuses_other_key_services_before_decryption(
    project: Path, keys_dir: Path, entrypoint: Start, metadata_key: str
) -> None:
    provider = SopsProvider(project, keys_dir / "jobs.key")
    provider.set("jobs", NAME, CANARY)
    file = provider.file("jobs")
    file.write_text(
        file.read_text().replace("sops:\n", f"sops:\n    {metadata_key}: []\n")
    )
    marker = project / "started"
    result = entrypoint(
        "jobs",
        "--",
        "touch",
        str(marker),
        MB_SECRETS_PROVIDER="sops",
        PROJECT_ROOT=str(project),
        SOPS_AGE_KEY_FILE=str(keys_dir / "jobs.key"),
    )
    assert result.returncode == 1
    assert "unsupported sops metadata" in result.stderr
    assert not marker.exists()
    assert CANARY not in result.stdout + result.stderr


@pytest.mark.parametrize(
    ("key", "named"),
    [("STALE_TOKEN", True), ("stale_token", True), ("9_TOKEN", False)],
)
def test_startup_refusal_names_a_plain_key_and_never_its_value(
    project: Path, keys_dir: Path, entrypoint: Start, key: str, named: bool
) -> None:
    provider = SopsProvider(project, keys_dir / "jobs.key")
    provider.set("jobs", key, CANARY)
    marker = project / "started"
    result = entrypoint(
        "jobs",
        "--",
        "touch",
        str(marker),
        MB_SECRETS_PROVIDER="sops",
        PROJECT_ROOT=str(project),
        SOPS_AGE_KEY_FILE=str(keys_dir / "jobs.key"),
    )
    assert result.returncode == 1
    assert not marker.exists()
    assert "outside container manifest" in result.stderr
    assert (f"mb secrets remove {key} --container jobs" in result.stderr) is named
    assert (
        f"ask a person to run mb secrets remove {key} --container jobs" in result.stderr
    ) is named
    # A wrong names file in the image is the other cause; removing would lose a
    # live secret, so the hint names the rebuild too.
    assert (
        f"or, if {key} is a secret this container needs, rebuild the image"
        in result.stderr
    ) is named
    assert (key in result.stderr) is named
    assert CANARY not in result.stdout + result.stderr
