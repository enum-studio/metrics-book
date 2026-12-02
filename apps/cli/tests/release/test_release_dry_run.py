import importlib.util
import json
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/release_dry_run.py"


@pytest.fixture
def release_dry_run(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.syspath_prepend(str(SCRIPT.parent))
    spec = importlib.util.spec_from_file_location("release_dry_run", SCRIPT)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize(
    "exit_code,output,successful",
    [
        (0, '{"ok": true}', True),
        (1, '{"ok": false}', False),
        (2, '{"ok": false}', False),
        (1, '{"ok": true}', False),
        (0, '{"ok": false}', False),
        (0, "{}", False),
        (0, '{"ok": 1}', False),
        (0, "[]", False),
        (0, "not-json", False),
    ],
)
def test_installed_project_check_must_succeed(
    tmp_path: Path, release_dry_run, exit_code: int, output: str, successful: bool
) -> None:
    executable = tmp_path / "mb"
    executable.write_text(
        f"#!{sys.executable}\n"
        "import sys\n"
        "assert sys.argv[1:] == ['check', '--json']\n"
        f"print({output!r})\n"
        "print('private diagnostic must not escape', file=sys.stderr)\n"
        f"sys.exit({exit_code})\n"
    )
    executable.chmod(0o700)
    if successful:
        assert release_dry_run.check_project(tmp_path, executable) == 0
    else:
        with pytest.raises(release_dry_run.DryRunError) as error:
            release_dry_run.check_project(tmp_path, executable)
        assert error.value.result["code"] == release_dry_run.CHECK_FAILED
        assert error.value.result["field"] == "mb_check"
        assert error.value.result["value"]["exit_code"] == exit_code
        assert "private diagnostic" not in json.dumps(error.value.result)
