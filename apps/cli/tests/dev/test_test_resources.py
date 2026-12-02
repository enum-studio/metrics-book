import os
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

from metrics_book.dev import test_resources
from metrics_book.dev.test_resources import (
    CHECK_RUN,
    CHECKOUT,
    OWNER,
    RUN,
    cleanup_ownership_files,
    compose_ownership,
    owned_arguments,
    resource_labels,
)


@pytest.mark.parametrize("relative", [False, True])
def test_check_marker_refuses_unresolved_checkout(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, relative: bool
) -> None:
    checkout = tmp_path / "link"
    checkout.symlink_to(tmp_path, target_is_directory=True)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("MB_TEST_DOCKER_CHECKOUT", "." if relative else str(checkout))
    monkeypatch.setenv("MB_CHECK_DOCKER_RUN_ID", "a" * 32)
    with pytest.raises(ValueError, match=r"MB_TEST_DOCKER_CHECKOUT.*resolved"):
        resource_labels()
    assert not (tmp_path / ".metrics_book").exists()


@pytest.mark.parametrize(
    "run_id",
    ["", "../escape", "/absolute", "a" * 31, "A" * 32, "g" * 32, "a" * 32 + "\n"],
)
def test_check_marker_refuses_invalid_run_id(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, run_id: str
) -> None:
    if run_id == "/absolute":
        run_id = str(tmp_path / "absolute")
    monkeypatch.setenv("MB_TEST_DOCKER_CHECKOUT", str(tmp_path))
    monkeypatch.setenv("MB_TEST_DOCKER_RUN_ID", "proof")
    monkeypatch.setenv("MB_TEST_DOCKER_OWNER", str(os.getpid()))
    monkeypatch.setenv("MB_CHECK_DOCKER_RUN_ID", run_id)
    with pytest.raises(ValueError, match="MB_CHECK_DOCKER_RUN_ID"):
        resource_labels()
    assert not (tmp_path / ".metrics_book").exists()


def test_check_marker_uses_valid_run_id(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    run_id = "0123456789abcdef" * 2
    monkeypatch.setenv("MB_TEST_DOCKER_CHECKOUT", str(tmp_path))
    monkeypatch.setenv("MB_TEST_DOCKER_RUN_ID", "proof")
    monkeypatch.setenv("MB_TEST_DOCKER_OWNER", str(os.getpid()))
    monkeypatch.setenv("MB_CHECK_DOCKER_RUN_ID", run_id)
    assert resource_labels()[CHECK_RUN] == run_id
    assert (tmp_path / ".metrics_book/state/check-docker" / run_id).is_file()


def test_cleanup_needs_no_docker_executable(tmp_path: Path) -> None:
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            "from pathlib import Path; "
            "from metrics_book.dev.test_resources import cleanup_resources; "
            "cleanup_resources(Path('.')); cleanup_resources(Path('.'), 'proof')",
        ],
        env={**os.environ, "PATH": str(tmp_path)},
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=True,
    )
    assert result.stderr == ""
    assert not (tmp_path / ".metrics_book/state").exists()


def test_final_inventory_failure_prints_kept_objects(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("PATH", str(tmp_path))
    kept = test_resources._remove_resources(tmp_path, None, "a" * 32)
    errors = capsys.readouterr().err
    for kind in ("container", "network", "volume"):
        assert f"{kind}: final listing failed" in kept
        assert f"Kept {kind} objects: final listing failed" in errors


def test_override_cleanup_preserves_another_checkout_and_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "compose.yml"
    source.write_text("services:\n  proof: {}\n")
    paths = []
    for run in ("first", "second"):
        monkeypatch.setenv("MB_TEST_DOCKER_CHECKOUT", str(tmp_path / run))
        monkeypatch.setenv("MB_TEST_DOCKER_RUN_ID", run)
        monkeypatch.setenv("MB_TEST_DOCKER_OWNER", str(os.getpid()))
        paths.append(Path(compose_ownership(tmp_path, ("--file", str(source)))[1]))
    cleanup_ownership_files(tmp_path / "first", "first")
    assert not paths[0].exists()
    assert paths[1].exists()
    cleanup_ownership_files(tmp_path / "second", "second")
    assert not paths[1].exists()


def test_external_default_network_is_never_labelled_by_a_later_override(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("MB_TEST_DOCKER_CHECKOUT", str(tmp_path))
    monkeypatch.setenv("MB_TEST_DOCKER_RUN_ID", "external")
    monkeypatch.setenv("MB_TEST_DOCKER_OWNER", str(os.getpid()))
    source, extra = tmp_path / "compose.yml", tmp_path / "extra.yml"
    source.write_text(
        "services:\n  proof: {}\nnetworks:\n  default:\n    external: true\n"
    )
    extra.write_text("services: null\n")
    override = compose_ownership(
        tmp_path, ("--file", str(source), "--file", str(extra))
    )
    document = yaml.safe_load(Path(override[1]).read_text())
    assert "default" not in document.get("networks", {})
    cleanup_ownership_files(tmp_path, "external")


@pytest.mark.parametrize("command", ["build", "run", "create", "network", "volume"])
def test_build_ownership_cannot_be_inherited_as_run_ownership(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, command: str
) -> None:
    monkeypatch.setenv("MB_TEST_DOCKER_CHECKOUT", str(tmp_path))
    monkeypatch.setenv("MB_TEST_DOCKER_RUN_ID", "proof")
    monkeypatch.setenv("MB_TEST_DOCKER_OWNER", str(os.getpid()))
    arguments = (command, "create") if command in {"network", "volume"} else (command,)
    result = owned_arguments(arguments)
    assert f"--label={CHECKOUT}={tmp_path}" in result
    assert (f"--label={RUN}=proof" in result) is (command != "build")
    assert (f"--label={OWNER}={os.getpid()}" in result) is (command != "build")


@pytest.mark.parametrize("services", ["services: null\n", "services:\n  proof: {}\n"])
def test_compose_labels_implicit_default_and_removes_override_on_exit(
    tmp_path: Path, services: str
) -> None:
    source = tmp_path / "compose.yml"
    source.write_text(services)
    script = """
import os
from pathlib import Path
from metrics_book.dev.test_resources import compose_ownership
root = Path(os.environ['PROOF_ROOT'])
override = compose_ownership(root, ('--file', str(root / 'compose.yml')))
print(Path(override[1]).read_text())
"""
    result = subprocess.run(
        [sys.executable, "-c", script],
        env={
            **os.environ,
            "PROOF_ROOT": str(tmp_path),
            "MB_TEST_DOCKER_CHECKOUT": str(tmp_path),
            "MB_TEST_DOCKER_RUN_ID": "proof",
            "MB_TEST_DOCKER_OWNER": str(os.getpid()),
        },
        capture_output=True,
        text=True,
        check=True,
    )
    override = yaml.safe_load(result.stdout)
    if "proof" in services:
        assert override["networks"]["default"]["labels"][RUN] == "proof"
        assert override["services"]["proof"]["labels"][CHECKOUT] == str(tmp_path)
    assert not list(
        (tmp_path / ".metrics_book/state").glob("test-ownership-proof*.yml")
    )
