import re
from types import ModuleType
from uuid import uuid4

import pytest
from runner_support import REPOSITORY
from testkit.postgres import container_name


@pytest.mark.parametrize("architecture", ["arm64", "amd64"])
def test_both_chromium_stages_pin_sha256(architecture: str) -> None:
    source = (REPOSITORY / "stack/runner/Dockerfile").read_text()
    stage = source.split(f"FROM scratch AS chromium_archive_{architecture}\n", 1)[
        1
    ].split("\nFROM ", 1)[0]
    assert re.search(r"ADD --checksum=sha256:[0-9a-f]{64}\s", stage), stage


@pytest.mark.parametrize("architecture", ["arm64", "amd64"])
def test_chromium_archive_checksum_is_enforced(
    subprocess: ModuleType, architecture: str
) -> None:
    source = (REPOSITORY / "stack/runner/Dockerfile").read_text()
    stage = source.split(f"FROM scratch AS chromium_archive_{architecture}\n", 1)[
        1
    ].split("\nFROM ", 1)[0]
    pin = re.search(r"--checksum=sha256:([0-9a-f]{64})", stage)
    original_hash = pin[1] if pin else "absent"
    corrupted = re.sub(
        r"--checksum=sha256:[0-9a-f]{64}", "--checksum=sha256:" + "0" * 64, stage
    )
    folder = (
        REPOSITORY
        / ".metrics_book/state/i-6diz/remediation/archive-tests"
        / container_name()
        / uuid4().hex
    )
    folder.mkdir(parents=True)
    (folder / "Dockerfile").write_text(source.replace(stage, corrupted))
    image = container_name() + ":chromium-checksum-" + uuid4().hex
    result = subprocess.run(
        [
            "docker",
            "build",
            "--target",
            f"chromium_archive_{architecture}",
            "--tag",
            image,
            str(folder),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    (folder / "build.log").write_text(result.stdout + result.stderr)
    try:
        assert result.returncode != 0
        expected = f"digest mismatch sha256:{original_hash}: sha256:{'0' * 64}"
        assert expected in result.stderr, result.stderr
    finally:
        if result.returncode == 0:
            subprocess.run(
                ["docker", "image", "rm", image],
                check=True,
                capture_output=True,
            )
