import shutil
from pathlib import Path


def test_secrets_snapshot_copies_have_private_keys_and_encrypted_files(
    secret_project_snapshot: Path, keys_dir: Path, project: Path, tmp_path: Path
) -> None:
    other = tmp_path / "other"
    shutil.copytree(secret_project_snapshot, other)
    key = keys_dir / "operator.key"
    source = secret_project_snapshot / "keys/operator.key"
    second = other / "keys/operator.key"
    assert key.stat().st_ino != source.stat().st_ino != second.stat().st_ino
    assert key.stat().st_mode & 0o777 == second.stat().st_mode & 0o777 == 0o400
    key.unlink()
    (project / "secrets/jobs.enc.yaml").unlink()
    assert source.is_file() and second.is_file()
    assert (other / "project/secrets/jobs.enc.yaml").is_file()
