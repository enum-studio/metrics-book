import subprocess
import sys
import uuid
from pathlib import Path
from types import ModuleType

from google.cloud.bigquery import Client
from warehouses.bigquery_support import emulator as emulator


def test_docker_wait_has_a_deadline_and_names_the_command(emulator: Client) -> None:
    name = emulator.container
    script = (
        "import sys; sys.path.insert(0, 'stack/testkit/src'); "
        "import testkit.postgres as postgres; postgres.DOCKER_TIMEOUT_SECONDS = 0.05; "
        f"postgres.docker('wait', {name!r})"
    )
    result = subprocess.run(
        [sys.executable, "-c", script],
        capture_output=True,
        text=True,
        timeout=5,
        check=False,
    )
    assert result.returncode == 1
    assert "docker wait timed out after 0.05s" in result.stderr


def test_docker_build_uses_its_own_deadline(
    subprocess: ModuleType, tmp_path: Path
) -> None:
    from testkit.postgres import docker

    dockerfile = tmp_path / "Dockerfile"
    dockerfile.write_text(f"FROM scratch\nLABEL deadline_test={uuid.uuid4()}\n")
    script = (
        "import sys; sys.path.insert(0, 'stack/testkit/src'); "
        "import testkit.postgres as postgres; "
        "postgres.DOCKER_TIMEOUT_SECONDS = 0.000001; "
        f"print(postgres.docker('build', '--quiet', {str(tmp_path)!r}))"
    )
    result = subprocess.run(
        [sys.executable, "-c", script],
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    image = result.stdout.strip()
    assert image.startswith("sha256:")
    docker("image", "rm", image)


def test_docker_build_timeout_names_the_command(tmp_path: Path) -> None:
    (tmp_path / "Dockerfile").write_text("FROM scratch\nLABEL deadline_test=true\n")
    script = (
        "import sys; sys.path.insert(0, 'stack/testkit/src'); "
        "import testkit.postgres as postgres; "
        "postgres.DOCKER_BUILD_TIMEOUT_SECONDS = 0.000001; "
        f"postgres.docker('build', '--quiet', {str(tmp_path)!r})"
    )
    result = subprocess.run(
        [sys.executable, "-c", script],
        capture_output=True,
        text=True,
        timeout=5,
        check=False,
    )
    assert result.returncode == 1
    assert "docker build timed out after 1e-06s" in result.stderr
