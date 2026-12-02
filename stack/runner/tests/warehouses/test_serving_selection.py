from pathlib import Path

import pytest
from anfra_serving_security_test import SERVING_INPUTS, serving_mode
from apps.cli.tests.cli_support import Repository


@pytest.mark.parametrize("input_path", SERVING_INPUTS)
@pytest.mark.parametrize("change", ["untracked", "working", "committed"])
def test_serving_mode_uses_every_changed_input(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    input_path: str,
    change: str,
    capsys: pytest.CaptureFixture[str],
) -> None:
    repository = Repository(tmp_path)
    path = input_path.replace("**", "fixture.aml")
    repository.write("anchor")
    if change != "untracked":
        repository.write(path)
    repository.commit()
    repository.git("switch", "--quiet", "-c", "task")
    monkeypatch.delenv("MB_TEST_ROTATION", raising=False)
    monkeypatch.delenv("MB_TEST_ROTATION_BASE", raising=False)
    assert serving_mode(root=tmp_path) == (2, 3)
    assert "reduced" in capsys.readouterr().out
    repository.write(path, "changed")
    if change == "committed":
        repository.commit()
    assert serving_mode(root=tmp_path) == (16, 4)
    assert "full" in capsys.readouterr().out
    if change != "committed":
        repository.commit()
    monkeypatch.setenv("MB_TEST_ROTATION_BASE", "HEAD")
    assert serving_mode(root=tmp_path) == (2, 3)
    monkeypatch.setenv("MB_TEST_ROTATION", "all")
    assert serving_mode(root=tmp_path) == (16, 4)
