import itertools
import json
import os
import subprocess
import sys
from pathlib import Path
from subprocess import CompletedProcess
from types import ModuleType

import pytest
import testkit
from jobs_packages_security_test import docker, successful
from testkit.full_check import check_without_dbt
from testkit.projects import GIT_ENVIRONMENT, IDENTITY

from metrics_book.checks.access import PROJECT_FILES
from metrics_book.dataset_catalog import catalog_json
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import load_project
from metrics_book.report_catalog import report_catalog_json
from metrics_book.secret_catalog import secret_catalog_json

REPOSITORY = Path(__file__).resolve().parents[2]
PREFIX = f"mb-{REPOSITORY.name}-api-files"
MB = Path(sys.executable).with_name("mb")
API_FILES = tuple(
    name for name in PROJECT_FILES if name == "stack.yml" or name.startswith("access/")
)
# A database-access project has no assignments file; the image copies one only
# when a retired project still carries it.
COPIED_FILES = tuple(name for name in API_FILES if name != "access/assignments.yml")
SHAPES = ("directory", "nested directory", "directory link", "outside link")
# An internal link is no input type refusal, but these files are still refused,
# each by its own check: Phase 8 retired the assignments file, and the admin
# guard proves nothing through a link (checks/access.py, check_admin_guard).
LINK_REFUSALS = {
    "access/assignments.yml": "assignments_retired",
    "access/service_accounts.yml": "access_admin_guard",
}
PROJECT_CASES = (
    *((name, "internal link") for name in LINK_REFUSALS),
    *itertools.product(API_FILES, SHAPES),
)


@pytest.fixture(scope="module")
def base(docker_engine: None) -> str:
    return testkit.core_image("jobs")


@pytest.fixture(scope="module")
def api_base(docker_engine: None) -> str:
    return testkit.core_image("api")


def planted_project(tmp_path: Path, name: str | None, shape: str) -> Path:
    root = testkit.project(
        tmp_path / "project",
        "file_probe",
        code_owner="@test-operator",
        own_repository=True,
    )
    # access/apps.yml is a project file the api image copies when the project
    # has one (#252). Declaring no app still gives the image the file, so every
    # case proves it lands root-owned and 0644 like the other access files.
    (root / "access/apps.yml").write_text("apps: []\n")
    # Named contexts come from fixed folders, written before any input is
    # planted, so no malformed input is read before COPY sees it.
    (root / ".metrics_book/state/empty-blocks").mkdir(parents=True)
    catalog = root / ".metrics_book/state/dataset-catalog"
    catalog.mkdir()
    (catalog / "datasets.json").write_text(catalog_json(root))
    (catalog / "pages.json").write_text(page_catalog_json(root))
    (catalog / "reports.json").write_text(report_catalog_json(root))
    (catalog / "secrets.json").write_text(secret_catalog_json(load_project(root)))
    if name:
        path = root / name
        original = path.read_text() if path.exists() else "version: 1\n"
        path.unlink(missing_ok=True)
        if shape == "outside link":
            outside = tmp_path / "outside.yml"
            outside.write_text(original)
            path.symlink_to(outside)
        elif shape == "internal link":
            (root / "terms/original.yml").write_text(original)
            path.symlink_to("../terms/original.yml")
        else:
            target = root / "terms/planted" if shape == "directory link" else path
            nested = "access/anonymous.yml" if name == "stack.yml" else "anonymous.yml"
            if shape == "nested directory":
                nested = f"nested/{nested}"
            planted = target / nested
            planted.parent.mkdir(parents=True)
            planted.write_text("version: 1\nroles: [viewer]\n")
            if shape == "directory link":
                path.symlink_to(os.path.relpath(target, path.parent))
    for arguments in (
        ["rm", "-r", "--cached", "."],
        ["commit", "-qm", "Ignore fixture files"],
    ):
        subprocess.run(
            ["git", *arguments],
            cwd=root,
            env={**os.environ, **GIT_ENVIRONMENT, **IDENTITY},
            check=True,
            capture_output=True,
        )
    # Required checks must catch ignored inputs with an empty change list.
    (root / ".gitignore").write_text("*\n")
    return root


def project_case_id(case: tuple[str, str]) -> str:
    name, shape = case
    return f"{name}:{shape}"


@pytest.fixture(params=PROJECT_CASES, ids=project_case_id)
def project(
    tmp_path: Path, request: pytest.FixtureRequest
) -> tuple[Path, str | None, str]:
    name, shape = request.param
    return planted_project(tmp_path, name, shape), name, shape


def run_mb(
    process: ModuleType, root: Path, command: list[str]
) -> CompletedProcess[str]:
    result: CompletedProcess[str] = process.run(
        [str(MB), *command, "--json"],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
        # --all runs the security scanners, semgrep included.
        timeout=600,
    )
    assert "Traceback" not in result.stdout + result.stderr
    return result


@pytest.mark.xdist_group(Path(__file__).stem)
def test_api_copy_files(
    project: tuple[Path, str | None, str], api_base: str, base: str
) -> None:
    root, name, shape = project
    image = f"{PREFIX}:project"
    try:
        # Malformed access inputs must reach COPY before deployment validation.
        result = docker(
            "build",
            "--memory=512m",
            "--progress=plain",
            f"--file={REPOSITORY / 'stack/project/api.Dockerfile'}",
            f"--build-arg=BASE_IMAGE={api_base}",
            f"--build-arg=JOBS_IMAGE={base}",
            f"--build-context=brand={root / 'terms'}",
            f"--build-context=blocks={root / '.metrics_book/state/empty-blocks'}",
            "--build-context=dataset_catalog="
            f"{root / '.metrics_book/state/dataset-catalog'}",
            f"--tag={image}",
            str(root),
        )
        print(f"{name or 'project'} {shape}: build_exit={result.returncode}")
        # BuildKit follows a link inside the context, so a directory link builds
        # and must still leave nothing at /project/access/anonymous.yml; a link
        # out of the context is refused for that file.
        if shape == "outside link":
            assert result.returncode != 0, result.stdout + result.stderr
            assert f'"/{name}": not found' in result.stdout + result.stderr
            return
        assert result.returncode == 0, result.stdout + result.stderr
        successful(
            "run",
            "--rm",
            f"--name={PREFIX}",
            "--memory=512m",
            "--network=none",
            "--entrypoint=sh",
            image,
            "-c",
            "test ! -e /project/access/anonymous.yml "
            "&& test ! -L /project/access/anonymous.yml",
        )
        if shape == "nested directory":
            nested = "access/anonymous.yml" if name == "stack.yml" else "anonymous.yml"
            expected = f"/project/{name}/nested/{nested}"
            found = successful(
                "run",
                "--rm",
                f"--name={PREFIX}",
                "--memory=512m",
                "--network=none",
                "--entrypoint=find",
                image,
                "/project",
                "-name",
                "anonymous.yml",
            )
            assert found.splitlines() == [expected]
        if shape in ("clean", "internal link"):
            assert result.returncode == 0, result.stdout + result.stderr
            # model_domains.json decides every dataset and model: root's, 0644.
            copied = (
                *COPIED_FILES,
                "catalog/datasets.json",
                "catalog/model_domains.json",
                "catalog/pages.json",
                "catalog/reports.json",
                "catalog/secrets.json",
            ) + (
                ("access/assignments.yml",) if name == "access/assignments.yml" else ()
            )
            actual = successful(
                "run",
                "--rm",
                f"--name={PREFIX}",
                "--memory=512m",
                "--network=none",
                "--entrypoint=stat",
                image,
                "-c",
                "%a %u:%g %F",
                *(f"/project/{file}" for file in copied),
            )
            assert actual.splitlines() == ["644 0:0 regular file"] * len(copied)
    finally:
        if docker("image", "inspect", image).returncode == 0:
            successful("image", "rm", image)


# Internal links reach the checks and the scanners: every check of --all but those
# that run dbt, which test_clean_project_passes_every_check runs on the same
# transform/. The other shapes are refused at input validation, before a Docker
# subprocess would start.
@pytest.mark.parametrize(
    ("project", "process_fixture"),
    [
        pytest.param(
            case,
            "subprocess" if case[1] == "internal link" else None,
            id=project_case_id(case),
        )
        for case in PROJECT_CASES
    ],
    indirect=("project",),
)
def test_cli_refuses_planted_inputs(
    project: tuple[Path, str | None, str],
    process_fixture: str | None,
    request: pytest.FixtureRequest,
) -> None:
    root, name, shape = project
    process: ModuleType = (
        request.getfixturevalue(process_fixture) if process_fixture else subprocess
    )
    commands = (
        [["check", "--all"], ["build"]]
        if shape in SHAPES
        else [check_without_dbt(MB, root)]
    )
    for command in commands:
        result = run_mb(process, root, command)
        document = json.loads(result.stdout)
        if shape in SHAPES:
            assert result.returncode == 1, result.stdout + result.stderr
            assert document["refusals"][0]["code"] == "project.input_type"
        else:
            assert name is not None
            assert result.returncode == 1, result.stdout + result.stderr
            assert all(r["code"] != "project.input_type" for r in document["refusals"])
            checks = document["checks"]
            failed = {entry["name"] for entry in checks if not entry["passed"]}
            assert LINK_REFUSALS[name] in failed


def test_clean_project_passes_every_check(
    subprocess: ModuleType, tmp_path: Path
) -> None:
    root = planted_project(tmp_path, None, "clean")
    result = run_mb(subprocess, root, ["check", "--all"])
    json.loads(result.stdout)
    assert result.returncode == 0, result.stdout + result.stderr
