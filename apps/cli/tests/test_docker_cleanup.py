import json
import os
import sys
from collections.abc import Callable
from pathlib import Path
from types import ModuleType
from uuid import uuid4

import pytest
from cli_support import docker, remove_images, resource_prefix
from docker_test_support import assert_no_run_resources, record_resource

from metrics_book.dev.images import base_images


def test_session_audit_refuses_owned_images_containers_and_volumes(
    docker: Callable[..., str], repo_root: Path, tmp_path: Path
) -> None:
    run_id = uuid4().hex
    name = resource_prefix() + "-leak-proof-" + run_id
    image = name
    base = base_images(repo_root / "stack/compose.yml")["cerbos"]
    for kind, value in (("image", image), ("container", name), ("volume", name)):
        record_resource(kind, value)
    try:
        docker("tag", base, image)
        docker("volume", "create", name)
        docker(
            "create",
            "--name",
            name,
            "--network=none",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--user=1000:1000",
            "--mount",
            f"type=volume,source={name},target=/test",
            image,
        )
        (tmp_path / "owned.jsonl").write_text(json.dumps(["image", image]) + "\n")
        with pytest.raises(AssertionError, match=image):
            assert_no_run_resources(uuid4().hex, tmp_path)
        with pytest.raises(AssertionError) as failure:
            assert_no_run_resources(run_id, tmp_path)
        for kind, value in (("image", image), ("container", name), ("volume", name)):
            assert f"{kind}: {value}" in str(failure.value)
    finally:
        if docker("ps", "--all", "--quiet", "--filter", f"name=^{name}$").strip():
            docker("rm", "--force", "--volumes", name)
        if docker("volume", "ls", "--quiet", "--filter", f"name=^{name}$").strip():
            docker("volume", "rm", name)
        remove_images(image)
    assert_no_run_resources(run_id, tmp_path)


def test_eval_image_uses_the_session_tag(eval_image: str) -> None:
    assert os.environ["MB_CLI_RUN_ID"] in eval_image
    assert os.environ.get("PYTEST_XDIST_WORKER", "main") in eval_image
    assert docker("image", "inspect", "--format={{.Id}}", eval_image).strip()


def test_failed_grader_preparation_removes_its_container(
    tmp_path: Path, eval_image: str
) -> None:
    from metrics_book.agent_evals.docker import UnsafeWorktreeError, run_grader

    tree, seed, task = (tmp_path / name for name in ("tree", "seed", "task"))
    for directory in (tree, seed, task):
        directory.mkdir()
    (tree / "linked").symlink_to(seed, target_is_directory=True)
    run_id = resource_prefix() + "-failed-prepare"
    name = os.environ["MB_TEST_DOCKER_RUN_ID"] + "-" + run_id + "-grade"
    with pytest.raises(UnsafeWorktreeError, match="unsafe grading tree"):
        run_grader(eval_image, tree, task, tmp_path / "output", run_id, seed)
    assert not docker("ps", "--all", "--quiet", "--filter", f"name=^{name}$").strip()


def test_cli_identity_is_the_audited_run() -> None:
    assert os.environ["MB_CLI_RUN_ID"] == os.environ["MB_TEST_DOCKER_RUN_ID"]


@pytest.mark.parametrize("leak", [True, False])
def test_a_session_without_a_manifest_fails_when_it_leaks_a_run_tag(
    subprocess: ModuleType,
    repo_root: Path,
    leak: bool,
) -> None:
    import tempfile

    base = base_images(repo_root / "stack/compose.yml")["cerbos"]
    state = repo_root / ".metrics_book/state"
    with tempfile.TemporaryDirectory(prefix="session-audit-", dir=state) as work:
        folder = Path(work)
        metadata = folder / "created.json"
        test = folder / "test_leak.py"
        test.write_text(
            "import json,os,subprocess\nfrom pathlib import Path\n"
            "def test_leak():\n"
            "    run_id = os.environ['MB_TEST_DOCKER_RUN_ID']\n"
            f"    name = {resource_prefix()!r} + '-session-leak-' + run_id\n"
            f"    Path({str(metadata)!r}).write_text(json.dumps(name))\n"
            + (
                f"    subprocess.run(['docker','tag',{base!r},name],check=True)\n"
                if leak
                else "    from docker_test_support import record_resource\n"
                "    record_resource('image', name)\n"
            )
            + f"    state = Path({str(repo_root)!r}) / '.metrics_book/state'\n"
            f"    assert (state / 'docker-runs' / run_id).exists() is {not leak!r}\n"
        )
        try:
            result = subprocess.run(
                [sys.executable, "-m", "pytest", "-q", str(test)],
                cwd=repo_root,
                capture_output=True,
                text=True,
                check=False,
            )
            name = json.loads(metadata.read_text())
            assert result.returncode == int(leak), result.stdout + result.stderr
            if leak:
                assert "Docker run leaked objects" in result.stdout
                assert name in result.stdout
                # Reported, then untagged: a stopped worker's tags do not outlive it.
                assert not docker("image", "ls", "--quiet", name).strip()
            else:
                run_id = name.rsplit("-", 1)[-1]
                assert not (state / "docker-runs" / run_id).exists()
        finally:
            if metadata.exists():
                remove_images(json.loads(metadata.read_text()))
