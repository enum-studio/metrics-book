import hashlib
import json
import os
import shutil
import stat
import sys
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest
import testkit
from testkit.full_check import check_without_dbt

from metrics_book.project.inputs import project_file_findings

MB = Path(sys.executable).with_name("mb")


def project_fingerprint(subprocess: ModuleType, root: Path) -> str:
    """Identify a repaired project by its Git state and every file under it.

    Two projects with the same fingerprint get the same answer from `mb check
    --all`, so the six shapes can share one run of it. Nothing outside root is
    read, and links are hashed by target, never followed.
    """

    def git(*args: str) -> bytes:
        output: bytes = subprocess.run(
            ["git", *args], cwd=root, check=True, capture_output=True
        ).stdout
        return output

    digest = hashlib.sha256()
    # The check reads history (gitleaks, change diffs), so commits and refs count.
    digest.update(git("rev-parse", "HEAD", "HEAD^{tree}"))
    digest.update(git("for-each-ref", "--format=%(refname) %(objectname)"))
    digest.update(
        git("status", "--porcelain=v2", "--untracked-files=all", "--ignored", "-z")
    )
    for current, directories, names in os.walk(root):
        directories[:] = sorted(d for d in directories if d != ".git")
        for name in sorted(directories + names):
            path = Path(current) / name
            mode = path.lstat().st_mode
            relative = path.relative_to(root).as_posix()
            if stat.S_ISLNK(mode):
                detail = os.readlink(path)
            elif stat.S_ISREG(mode):
                detail = hashlib.sha256(path.read_bytes()).hexdigest()
            else:
                detail = ""
            digest.update(
                f"{relative}\0{stat.S_IFMT(mode)}\0{mode}\0{detail}\0".encode()
            )
    return digest.hexdigest()


@pytest.fixture(scope="module")
def repaired_check_results() -> dict[str, Any]:
    """The `mb check --all` result per repaired-project fingerprint."""
    return {}


@pytest.mark.parametrize(
    "shape",
    [
        # Each committed shape has distinct history. xdist combines these marks
        # with the shared fixture's module group to schedule each separately.
        pytest.param(
            "committed plant",
            marks=pytest.mark.xdist_group("committed_assignments"),
        ),
        pytest.param(
            "committed service accounts plant",
            marks=pytest.mark.xdist_group("committed_service_accounts"),
        ),
        "untracked plant",
        # The first parent shape runs the shared check, so the one that leaves a
        # moved link pointing outside the project goes first.
        "parent outside",
        "parent file",
        "parent loop",
    ],
)
def test_suggested_repair_passes_real_check(
    subprocess: ModuleType,
    tmp_path: Path,
    shape: str,
    repaired_check_results: dict[str, Any],
) -> None:
    root = testkit.project(tmp_path / "project", "input_recovery", own_repository=True)
    made = subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=root,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    backup = tmp_path / "access_backup"
    shutil.copytree(root / "access", backup)
    outside = tmp_path / "outside"
    shutil.copytree(backup, outside)
    canary = outside / "canary"
    canary.write_text("invented_outside_canary\n")
    if shape.startswith("parent"):
        path = root / "access"
        shutil.rmtree(path)
        if shape == "parent file":
            path.write_text("blocking parent\n")
        else:
            path.symlink_to("access" if shape == "parent loop" else outside)
    else:
        planted = {
            "committed plant": "access/assignments.yml",
            "committed service accounts plant": "access/service_accounts.yml",
        }
        path = root / planted.get(shape, "warehouse_drops.yml")
        path.unlink(missing_ok=True)
        path.mkdir()
        (path / "anonymous.yml").write_text("version: 1\nroles: [viewer]\n")
        if shape in planted:
            subprocess.run(
                ["git", "add", "-A"], cwd=root, check=True, capture_output=True
            )
            subprocess.run(
                ["git", "commit", "-qm", "Plant fixture directory"],
                cwd=root,
                check=True,
                capture_output=True,
            )
    findings = project_file_findings(root)
    assert len(findings) == 1
    finding = findings[0]
    assert finding["field"] == path.relative_to(root).as_posix()
    assert finding["file"] == str(path)
    if shape == "committed plant":
        assert finding["suggestion"] == (
            "Move access/assignments.yml itself aside without following links. "
            "Do not recreate it. Use mb access for people's access."
        )
    if shape.startswith("parent"):
        assert finding["suggestion"] == (
            "Move access itself aside without following links, then restore access "
            "as a directory with regular project files."
        )
    # Rename the named object itself, so an outside link never moves its target.
    path.rename(tmp_path / "moved_input")
    if shape.startswith("parent"):
        shutil.copytree(backup, path)
    elif shape == "committed plant":
        # access/assignments.yml is retired: mb check --all refuses a project
        # that carries it, so the repair leaves it absent.
        assert not path.exists()
    elif shape == "committed service accounts plant":
        shutil.copyfile(backup / "service_accounts.yml", path)
    else:
        path.write_text("version: 1\ndrops: []\n")
    # The parent shapes repair to the project mb init made and run what a user would
    # run. The others differ from it outside transform/ only, which git confirms, so
    # they run every check of --all but those that run dbt on that same transform/.
    if shape.startswith("parent"):
        command = ["check", "--all"]
    else:
        subprocess.run(
            ["git", "diff", "--quiet", made, "--", "transform", "stack.yml"],
            cwd=root,
            check=True,
        )
        command = check_without_dbt(MB, root)
    # The check's output names no path these assertions read, so a project with
    # the same fingerprint as an earlier shape reuses that shape's result. Every
    # assertion below still runs on it for this shape.
    fingerprint = project_fingerprint(subprocess, root)
    if fingerprint not in repaired_check_results:
        repaired_check_results[fingerprint] = subprocess.run(
            [str(MB), *command, "--json"],
            cwd=root,
            capture_output=True,
            text=True,
            check=False,
            timeout=600,  # it runs the security scanners
        )
    result = repaired_check_results[fingerprint]
    assert result.returncode == 0, result.stdout + result.stderr
    assert json.loads(result.stdout)["ok"] is True
    assert canary.read_text() == "invented_outside_canary\n"
    assert "invented_outside_canary" not in result.stdout + result.stderr
