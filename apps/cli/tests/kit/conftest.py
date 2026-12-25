"""The jobs container's kit-preview volume, as a folder beside the project.

A stand-in job writes there, and mb reads from it as `docker compose cp
<path> -` sends it: a tar stream, in which a link arrives as a link, never
followed.
"""

import io
import tarfile
from collections.abc import Callable
from pathlib import Path

import pytest

from metrics_book.dev import DevError
from metrics_book.dev.stack import ARCHIVE_OVERHEAD


@pytest.fixture(autouse=True)
def jobs_volume(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    volume = tmp_path / "jobs-volume"
    volume.mkdir()

    def copier(workspace: object, executor: object) -> Callable[[str, int], bytes]:
        def copy(source: str, most: int) -> bytes:
            held = volume / Path(source).relative_to("/data/kit-preview")
            sent = io.BytesIO()
            try:
                with tarfile.open(fileobj=sent, mode="w") as archive:
                    archive.add(held, arcname=held.name)
            except OSError as error:
                raise DevError("The local command exited with 1") from error
            if sent.tell() > most + ARCHIVE_OVERHEAD:
                raise DevError("The local command wrote too much")
            return sent.getvalue()

        return copy

    monkeypatch.setattr("metrics_book.dev.stack.jobs_copier", copier)
    return volume
