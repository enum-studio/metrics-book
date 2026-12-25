import json
import shutil
import subprocess
from pathlib import Path
from uuid import uuid4

import pytest
import testkit
from cli_support import resource_prefix

from metrics_book.definition_digest import definition_digest
from metrics_book.demo_app import add_demo_app
from metrics_book.dev.images import (
    CoreImages,
    project_build_commands,
)
from metrics_book.dev.test_resources import owned_arguments
from metrics_book.dev.workspace import locate


@pytest.fixture(scope="module")
def image_scope() -> str:
    return resource_prefix() + "-" + uuid4().hex


def run(argv: list[str], cwd: Path) -> str:
    if argv[0] == "docker":
        argv = ["docker", *owned_arguments(tuple(argv[1:]))]
    result = subprocess.run(argv, cwd=cwd, capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stdout + result.stderr
    return result.stdout


@pytest.fixture(scope="session")
def built_core(docker_engine: None) -> CoreImages:
    return CoreImages(testkit.core_image("api"), testkit.core_image("jobs"))


@pytest.fixture(scope="module")
def sample_project(
    tmp_path_factory: pytest.TempPathFactory, sample_project_snapshot: Path
) -> Path:
    return Path(
        shutil.copytree(
            sample_project_snapshot, tmp_path_factory.mktemp("images") / "demo"
        )
    )


@pytest.fixture(scope="module")
def images(
    sample_project: Path,
    repo_root: Path,
    image_scope: str,
    built_core: CoreImages,
    request: pytest.FixtureRequest,
) -> tuple[list[list[str]], str]:
    workspace = locate(sample_project, core=repo_root)
    core = built_core
    commands = project_build_commands(
        workspace,
        image_scope + "-" + uuid4().hex,
        core,
        {"anfra": "unused", "cerbos": "unused"},
    )
    # The access guard checks the complete project before this dbt-free build.
    (sample_project / "transform/dbt_project.yml").unlink()
    # The api image bakes the jobs image's catalog, so the jobs image is built first.
    jobs = service_command(commands, "jobs")
    run(jobs, sample_project)
    tags = [tag_of(jobs)]
    request.addfinalizer(lambda: run(["docker", "image", "rm", *tags], repo_root))
    return commands, core.api


def service_command(commands: list[list[str]], service: str) -> list[str]:
    """The build of one service's image, whatever order the commands come in."""
    (command,) = (
        command
        for command in commands
        if Path(command[command.index("--file") + 1]).stem == service
    )
    return command


def tag_of(command: list[str]) -> str:
    return command[command.index("--tag") + 1]


def run_image(root: Path, image: str, program: str, *arguments: str) -> str:
    return run(
        [
            "docker",
            "run",
            "--rm",
            "--init",
            "--pids-limit",
            "64",
            "--name",
            f"{resource_prefix()}-image-{uuid4().hex}",
            "--network",
            "none",
            "--memory",
            "256m",
            "--cpus",
            "1",
            "--read-only",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges:true",
            "--entrypoint",
            program,
            image,
            *arguments,
        ],
        root,
    )


def test_checked_file_is_baked_into_api(
    sample_project: Path,
    images: tuple[list[list[str]], str],
    request: pytest.FixtureRequest,
) -> None:
    commands, _ = images
    api = service_command(commands, "api")
    run(api, sample_project)
    image = tag_of(api)
    request.addfinalizer(lambda: run(["docker", "image", "rm", image], sample_project))
    script = (
        "const fs=require('node:fs'),assert=require('node:assert/strict'); "
        "assert.equal(fs.readFileSync('/project/access/anonymous.yml','utf8').trim(),"
        + json.dumps((sample_project / "access/anonymous.yml").read_text().strip())
        + ");"
    )
    run_image(sample_project, image, "node", "--input-type=commonjs", "-e", script)


def test_jobs_reads_the_checked_project_without_search(
    sample_project: Path, images: tuple[list[list[str]], str]
) -> None:
    commands, _ = images
    image = tag_of(service_command(commands, "jobs"))
    run_image(
        sample_project,
        image,
        "python",
        "-c",
        "from pathlib import Path; "
        "assert not Path('/project/transform/target/manifest.json').exists(); "
        "from metrics_book.project import load_project; "
        "assert load_project().stack.search_provider == ''",
    )


def test_closed_jobs_image_has_no_empty_access_file(
    sample_project: Path,
    images: tuple[list[list[str]], str],
    request: pytest.FixtureRequest,
) -> None:
    commands, _ = images
    command = [
        "ANONYMOUS_ACCESS=" if part.startswith("ANONYMOUS_ACCESS=") else part
        for part in service_command(commands, "jobs")
    ]
    image = tag_of(command) + "-closed"
    command[command.index("--tag") + 1] = image
    run(command, sample_project)
    request.addfinalizer(lambda: run(["docker", "image", "rm", image], sample_project))
    run_image(
        sample_project,
        image,
        "python",
        "-c",
        "from pathlib import Path; "
        "assert not Path('/project/access/anonymous.yml').exists()",
    )


def test_an_open_project_with_a_sending_app_builds_its_jobs_image(
    sample_project_snapshot: Path,
    tmp_path: Path,
    repo_root: Path,
    image_scope: str,
    built_core: CoreImages,
    request: pytest.FixtureRequest,
) -> None:
    """The sender's build compares every definition with the checkout's, byte for byte,
    and access/anonymous.yml is the one file the image does not copy from there."""
    project = Path(shutil.copytree(sample_project_snapshot, tmp_path / "demo"))
    add_demo_app(project)
    command = service_command(
        project_build_commands(
            locate(project, core=repo_root),
            image_scope + "-" + uuid4().hex,
            built_core,
            {"anfra": "unused", "cerbos": "unused"},
        ),
        "jobs",
    )
    # As above, without dbt, so what is expected is counted again without it.
    (project / "transform/dbt_project.yml").unlink()
    given = "SYNC_DEFINITION_DIGEST="
    assert sum(part.startswith(given) for part in command) == 1
    command = [
        given + definition_digest(project) if part.startswith(given) else part
        for part in command
    ]

    run(command, project)

    image = tag_of(command)
    request.addfinalizer(lambda: run(["docker", "image", "rm", image], project))
    checked = (project / "access/anonymous.yml").read_bytes()
    run_image(
        project,
        image,
        "python",
        "-c",
        "from pathlib import Path; "
        "path = Path('/project/access/anonymous.yml'); "
        f"assert path.read_bytes() == {checked!r}; "
        "found = path.stat(); assert (found.st_uid, found.st_mode & 0o022) == (0, 0)",
    )


def test_outputs_and_raw_configuration_stay_outside_contexts(
    sample_project: Path,
    repo_root: Path,
    tmp_path: Path,
    images: tuple[list[list[str]], str],
    request: pytest.FixtureRequest,
) -> None:
    _, core_api = images
    outputs = [
        f"{folder}/{name}/sentinel"
        for folder in ("pipelines", "terms", "access/policies", "semantic/apps")
        for name in ("__pycache__", ".DS_Store")
    ]
    outputs += [
        f"transform/{folder}/sentinel" for folder in ("target", "logs", "dbt_packages")
    ]
    for relative in outputs:
        path = sample_project / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
    for kind in ("api", "jobs", "anfra", "cerbos"):
        dockerfile = tmp_path / f"{kind}.Dockerfile"
        dockerfile.write_text(f"FROM {core_api}\nCOPY . /context/\n")
        dockerfile.with_suffix(".Dockerfile.dockerignore").write_bytes(
            (repo_root / f"stack/project/{kind}.Dockerfile.dockerignore").read_bytes()
        )
        image = f"{resource_prefix()}-context:{uuid4().hex}"
        run(
            [
                "docker",
                "build",
                "-f",
                str(dockerfile),
                "-t",
                image,
                str(sample_project),
            ],
            sample_project,
        )
        request.addfinalizer(
            lambda tag=image: run(["docker", "image", "rm", tag], sample_project)
        )
        paths = [
            "/context/access/anonymous.yml",
            *(f"/context/{path}" for path in outputs),
        ]
        script = (
            "const fs=require('node:fs'),assert=require('node:assert/strict'); "
            "assert(fs.readdirSync('/context').length>0); for(const path of "
            + json.dumps(paths)
            + ")assert(!fs.existsSync(path),path);"
        )
        run_image(sample_project, image, "node", "--input-type=commonjs", "-e", script)
