import io
import tarfile
from pathlib import Path
from types import ModuleType
from uuid import uuid4

import pytest
from cli_support import resource_prefix

REPOSITORY = Path(__file__).resolve().parents[4]


@pytest.mark.parametrize("listed", [False, True])
def test_jobs_image_copies_only_the_reviewed_optional_list(
    subprocess: ModuleType, tmp_path: Path, listed: bool
) -> None:
    source = REPOSITORY / "stack/project/jobs.Dockerfile"
    (instruction,) = (
        line
        for line in source.read_text().splitlines()
        if line.startswith("COPY ") and "warehouse_drops" in line
    )
    (tmp_path / "Dockerfile").write_text("FROM scratch\n" + instruction + "\n")
    (tmp_path / "stack.yml").write_text("format: 1\n")
    if listed:
        (tmp_path / "warehouse_drops.yml").write_text("version: 1\ndrops: []\n")
    ignore = (REPOSITORY / "stack/project/jobs.Dockerfile.dockerignore").read_text()
    (tmp_path / ".dockerignore").write_text(ignore)
    assert "!warehouse_drops.yml" in ignore.splitlines()
    assert "--chmod=u=rwX,go=rX" in instruction
    assert "--chown" not in instruction
    image = resource_prefix() + "-drop-format-" + uuid4().hex
    built = subprocess.run(
        ["docker", "build", "--quiet", "--tag", image, str(tmp_path)],
        capture_output=True,
        text=True,
        check=False,
    )
    container = image + "-container"
    created = False
    try:
        assert built.returncode == 0, built.stderr
        creation = subprocess.run(
            ["docker", "create", "--name", container, image, "/unused"],
            capture_output=True,
            text=True,
            check=False,
        )
        assert creation.returncode == 0, creation.stderr
        created = True
        exported = subprocess.run(
            ["docker", "export", container], capture_output=True, check=False
        )
        assert exported.returncode == 0, exported.stderr
        with tarfile.open(fileobj=io.BytesIO(exported.stdout)) as archive:
            members = {member.name: member for member in archive.getmembers()}
            target = "project/warehouse_drops.yml"
            assert (target in members) == listed
            if listed:
                member = members[target]
                assert member.uid == 0
                assert member.mode == 0o644
                stream = archive.extractfile(member)
                assert stream is not None
                assert stream.read() == b"version: 1\ndrops: []\n"
    finally:
        if created:
            cleanup = subprocess.run(
                ["docker", "rm", "--force", "--volumes", container],
                capture_output=True,
                text=True,
                check=False,
            )
            assert cleanup.returncode == 0, cleanup.stderr
        if built.returncode == 0:
            removed = subprocess.run(
                ["docker", "image", "rm", image],
                capture_output=True,
                text=True,
                check=False,
            )
            assert removed.returncode == 0, removed.stderr
