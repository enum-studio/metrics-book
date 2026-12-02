from pathlib import Path

import pytest
import testkit

from metrics_book.output.refusal import RefusalError
from metrics_book.project.writes import WRITE_FOLDERS, read_writes


@pytest.mark.parametrize("folder", WRITE_FOLDERS)
def test_write_reader_selects_only_deployed_definitions(
    tmp_path: Path, folder: str
) -> None:
    root = testkit.project(tmp_path / "project")
    for name in (
        "note.yml",
        "nested/note.yml",
        "__pycache__/unchecked.yml",
        "note.yaml",
    ):
        path = root / folder / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("label: Note\n")
    definitions = tuple(read_writes(root, folder))
    assert [definition.path for definition in definitions] == [
        root / folder / "note.yml"
    ]
    assert definitions[0].document == {"label": "Note"}


@pytest.mark.parametrize(
    "relative", ["actions/x.yml", "records/nested/x.yml", "connections", "alerts/x.yml"]
)
def test_write_reader_refuses_links_with_the_input_code(
    tmp_path: Path, relative: str
) -> None:
    root = testkit.project(tmp_path / "project")
    path = root / relative
    if path.is_dir():
        (path / ".gitkeep").unlink()
        path.rmdir()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.symlink_to("missing")
    with pytest.raises(RefusalError) as refused:
        tuple(read_writes(root, Path(relative).parts[0]))
    assert refused.value.refusals[0].code == "project.input_type"
    assert refused.value.refusals[0].field == relative


@pytest.mark.parametrize("prefix", ["personal", "team"])
def test_write_reader_reserves_generated_alert_stems(
    tmp_path: Path, prefix: str
) -> None:
    from metrics_book.project import ProjectError

    root = testkit.project(tmp_path / "project")
    path = root / "alerts" / f"{prefix}_{'a' * 32}.yml"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("label: Note\n")
    with pytest.raises(ProjectError, match="different name"):
        tuple(read_writes(root, "alerts"))
