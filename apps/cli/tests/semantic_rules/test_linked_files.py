"""A symlinked AML file refuses in `mb check`, not first in the image build."""

import json
from pathlib import Path

import pytest

from metrics_book.semantic_rules.__main__ import main
from metrics_book.semantic_source import read_semantic_source

MODEL = "Model partners {\n  dimension city { type: 'text' }\n}\n"


def findings(root: Path, capsys: pytest.CaptureFixture[str]) -> list[dict[str, object]]:
    main([str(root)])
    found = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    return [each for each in found if each["code"] == "semantic.file_linked"]


@pytest.fixture
def root(tmp_path: Path) -> Path:
    (tmp_path / "stack.yml").write_text("")
    root = tmp_path / "semantic"
    (root / "models").mkdir(parents=True)
    return root


@pytest.mark.parametrize("suffix", [".aml", ".AML"])
def test_refuses_the_linked_file_the_image_build_fails_on(
    root: Path, capsys: pytest.CaptureFixture[str], suffix: str
) -> None:
    shared = root.parent / "shared.aml"
    shared.write_text(MODEL)
    link = root / f"models/partners{suffix}"
    link.symlink_to("../../shared.aml")
    with pytest.raises(OSError):
        read_semantic_source(root)
    [found] = findings(root, capsys)
    assert found["file"] == str(link)
    assert (found["field"], found["value"]) == ("file", "../../shared.aml")
    assert "regular file" in str(found["suggestion"])
    assert "severity" not in found

    # What the suggestion says passes both.
    link.unlink()
    link.write_text(shared.read_text())
    assert findings(root, capsys) == []
    read_semantic_source(root)


@pytest.mark.parametrize("target", [None, b"Model partners {", b"\xff"])
def test_a_link_no_rule_can_read_is_named_instead_of_the_failed_read(
    root: Path, capsys: pytest.CaptureFixture[str], target: bytes | None
) -> None:
    if target is not None:
        (root.parent / "shared.aml").write_bytes(target)
    (root / "models/partners.aml").symlink_to("../../shared.aml")
    [found] = findings(root, capsys)
    assert ("which is not there" in str(found["what"])) == (target is None)


def test_passes_a_link_the_image_does_not_read(
    root: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (root / "models/partners.aml").write_text(MODEL)
    (root / ".draft.aml").symlink_to("models/partners.aml")
    assert findings(root, capsys) == []
