"""The jobs container's kit-preview volume, as a folder beside the project.

A stand-in job writes there, and mb copies from it as `docker compose cp`
does: a link arrives as a link, never followed.
"""

import shutil
from collections.abc import Callable
from pathlib import Path

import pytest

from metrics_book.dev import DevError


@pytest.fixture(autouse=True)
def jobs_volume(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    volume = tmp_path / "jobs-volume"
    volume.mkdir()

    def copier(workspace: object, executor: object) -> Callable[[str, Path], None]:
        def copy(source: str, destination: Path) -> None:
            held = volume / Path(source).relative_to("/data/kit-preview")
            try:
                shutil.copy(held, destination, follow_symlinks=False)
            except OSError as error:
                raise DevError("The local command exited with 1") from error

        return copy

    monkeypatch.setattr("metrics_book.dev.stack.jobs_copier", copier)
    return volume
